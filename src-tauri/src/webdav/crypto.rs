//! Client-side authenticated encryption for WebDAV sync payloads & blobs.
//!
//! Uses `ring` (already audited & compiled for Windows x64 + aarch64-linux-android):
//! - Key derivation: PBKDF2-HMAC-SHA256 -> HKDF-SHA256 (domain-separated) -> 256-bit AEAD key
//! - Cipher: AES-256-GCM with random 16-byte salt & random 12-byte nonce per envelope
//! - Associated Data (AAD): binds `spaceId`, `objectId`/`blobId`, and `revision` to ciphertext
//! - Sensitive key buffers are zeroized after use via `zeroize`.

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::hkdf::{KeyType, Salt, HKDF_SHA256};
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::num::NonZeroU32;
use zeroize::Zeroize;

pub const ENVELOPE_VERSION: u32 = 1;
pub const KDF_NAME: &str = "pbkdf2-hmac-sha256+hkdf-sha256";
pub const CIPHER_NAME: &str = "aes-256-gcm";
pub const SALT_LEN: usize = 16;
pub const DEFAULT_PBKDF2_ITERATIONS: u32 = 120_000;
const MIN_PBKDF2_ITERATIONS: u32 = 10_000;
const MAX_PBKDF2_ITERATIONS: u32 = 2_000_000;
const HKDF_INFO_CONTEXT: &[u8] = b"fgaa-webdav-v1-aes-256-gcm";
const BLOB_MAGIC: &[u8; 8] = b"FGAAENC1";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedEnvelope {
    pub envelope_version: u32,
    pub kdf: String,
    pub iterations: u32,
    pub cipher: String,
    pub salt_b64: String,
    pub nonce_b64: String,
    pub aad: String,
    pub ciphertext_b64: String,
}

struct Aes256KeyLen;

impl KeyType for Aes256KeyLen {
    fn len(&self) -> usize {
        32
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn derive_aead_key(passphrase: &str, salt: &[u8], iterations: u32) -> Result<LessSafeKey, String> {
    if passphrase.trim().is_empty() {
        return Err("WEBDAV_UNLOCK_REQUIRED: Encryption passphrase is empty".into());
    }
    if !(MIN_PBKDF2_ITERATIONS..=MAX_PBKDF2_ITERATIONS).contains(&iterations) {
        return Err(format!(
            "WEBDAV_CRYPTO_ERROR: Unsupported PBKDF2 iterations {iterations}"
        ));
    }
    let iter = NonZeroU32::new(iterations)
        .ok_or_else(|| "WEBDAV_CRYPTO_ERROR: Invalid iteration count".to_string())?;

    let mut master_key = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        iter,
        salt,
        passphrase.as_bytes(),
        &mut master_key,
    );

    let hkdf_salt = Salt::new(HKDF_SHA256, salt);
    let prk = hkdf_salt.extract(&master_key);
    master_key.zeroize();

    let mut aes_key_bytes = [0u8; 32];
    let okm = prk
        .expand(&[HKDF_INFO_CONTEXT], Aes256KeyLen)
        .map_err(|_| "WEBDAV_CRYPTO_ERROR: HKDF expand failed".to_string())?;
    okm.fill(&mut aes_key_bytes)
        .map_err(|_| "WEBDAV_CRYPTO_ERROR: HKDF fill failed".to_string())?;

    let unbound = UnboundKey::new(&AES_256_GCM, &aes_key_bytes)
        .map_err(|_| "WEBDAV_CRYPTO_ERROR: Failed to initialize AES-256-GCM key".to_string())?;
    aes_key_bytes.zeroize();
    Ok(LessSafeKey::new(unbound))
}

fn random_salt_and_nonce() -> Result<([u8; SALT_LEN], [u8; NONCE_LEN]), String> {
    let rng = SystemRandom::new();
    let mut salt = [0u8; SALT_LEN];
    let mut nonce = [0u8; NONCE_LEN];
    rng.fill(&mut salt)
        .map_err(|_| "WEBDAV_CRYPTO_ERROR: Failed to generate random salt".to_string())?;
    rng.fill(&mut nonce)
        .map_err(|_| "WEBDAV_CRYPTO_ERROR: Failed to generate random nonce".to_string())?;
    Ok((salt, nonce))
}

pub fn encrypt_bytes_to_envelope(
    plaintext: &[u8],
    passphrase: &str,
    aad: &str,
) -> Result<EncryptedEnvelope, String> {
    encrypt_bytes_to_envelope_with_iterations(plaintext, passphrase, aad, DEFAULT_PBKDF2_ITERATIONS)
}

pub(crate) fn encrypt_bytes_to_envelope_with_iterations(
    plaintext: &[u8],
    passphrase: &str,
    aad: &str,
    iterations: u32,
) -> Result<EncryptedEnvelope, String> {
    let (salt, nonce_bytes) = random_salt_and_nonce()?;
    let key = derive_aead_key(passphrase, &salt, iterations)?;
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);

    let mut in_out = plaintext.to_vec();
    key.seal_in_place_append_tag(nonce, Aad::from(aad.as_bytes()), &mut in_out)
        .map_err(|_| "WEBDAV_CRYPTO_ERROR: AES-256-GCM encryption failed".to_string())?;

    Ok(EncryptedEnvelope {
        envelope_version: ENVELOPE_VERSION,
        kdf: KDF_NAME.to_string(),
        iterations,
        cipher: CIPHER_NAME.to_string(),
        salt_b64: B64.encode(salt),
        nonce_b64: B64.encode(nonce_bytes),
        aad: aad.to_string(),
        ciphertext_b64: B64.encode(in_out),
    })
}

pub fn decrypt_envelope_to_bytes(
    envelope: &EncryptedEnvelope,
    passphrase: &str,
    expected_aad: &str,
) -> Result<Vec<u8>, String> {
    if envelope.envelope_version != ENVELOPE_VERSION {
        return Err(format!(
            "WEBDAV_UNSUPPORTED_ENVELOPE_VERSION: Unsupported envelope version {}",
            envelope.envelope_version
        ));
    }
    if envelope.cipher != CIPHER_NAME {
        return Err(format!(
            "WEBDAV_CRYPTO_ERROR: Unsupported cipher {}",
            envelope.cipher
        ));
    }
    if envelope.aad != expected_aad {
        return Err(
            "WEBDAV_DECRYPT_FAILED: Associated data mismatch (possible cross-object tampering)"
                .into(),
        );
    }

    let salt = B64
        .decode(envelope.salt_b64.trim())
        .map_err(|_| "WEBDAV_DECRYPT_FAILED: Malformed salt encoding".to_string())?;
    if salt.len() != SALT_LEN {
        return Err("WEBDAV_DECRYPT_FAILED: Invalid salt length".into());
    }

    let nonce_vec = B64
        .decode(envelope.nonce_b64.trim())
        .map_err(|_| "WEBDAV_DECRYPT_FAILED: Malformed nonce encoding".to_string())?;
    let nonce_arr: [u8; NONCE_LEN] = nonce_vec
        .try_into()
        .map_err(|_| "WEBDAV_DECRYPT_FAILED: Invalid nonce length".to_string())?;

    let mut ciphertext = B64
        .decode(envelope.ciphertext_b64.trim())
        .map_err(|_| "WEBDAV_DECRYPT_FAILED: Malformed ciphertext encoding".to_string())?;

    let key = derive_aead_key(passphrase, &salt, envelope.iterations)?;
    let nonce = Nonce::assume_unique_for_key(nonce_arr);
    let plaintext = key
        .open_in_place(nonce, Aad::from(expected_aad.as_bytes()), &mut ciphertext)
        .map_err(|_| {
            "WEBDAV_DECRYPT_FAILED: Incorrect unlock passphrase or corrupted ciphertext".to_string()
        })?;
    Ok(plaintext.to_vec())
}

pub fn encrypt_json_envelope(
    value: &Value,
    passphrase: &str,
    aad: &str,
) -> Result<EncryptedEnvelope, String> {
    let mut plaintext =
        serde_json::to_vec(value).map_err(|e| format!("WEBDAV_SERIALIZE_ERROR: {e}"))?;
    let res = encrypt_bytes_to_envelope(&plaintext, passphrase, aad);
    plaintext.zeroize();
    res
}

pub fn decrypt_json_envelope(
    envelope: &EncryptedEnvelope,
    passphrase: &str,
    expected_aad: &str,
) -> Result<Value, String> {
    let mut plaintext = decrypt_envelope_to_bytes(envelope, passphrase, expected_aad)?;
    let parsed = serde_json::from_slice::<Value>(&plaintext)
        .map_err(|e| format!("WEBDAV_DECRYPT_FAILED: Decrypted payload is invalid JSON: {e}"));
    plaintext.zeroize();
    parsed
}

/// Binary encrypted blob format:
/// `FGAAENC1` (8B) | version (1B) | iterations (4B BE) | salt (16B) | nonce (12B) | aad_len (2B BE) | aad | ciphertext+tag
pub fn encrypt_blob_binary(
    plaintext: &[u8],
    passphrase: &str,
    aad: &str,
) -> Result<Vec<u8>, String> {
    let aad_bytes = aad.as_bytes();
    if aad_bytes.len() > u16::MAX as usize {
        return Err("WEBDAV_CRYPTO_ERROR: AAD too long".into());
    }
    let (salt, nonce_bytes) = random_salt_and_nonce()?;
    let iterations = DEFAULT_PBKDF2_ITERATIONS;
    let key = derive_aead_key(passphrase, &salt, iterations)?;
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);

    let mut ciphertext = plaintext.to_vec();
    key.seal_in_place_append_tag(nonce, Aad::from(aad_bytes), &mut ciphertext)
        .map_err(|_| "WEBDAV_CRYPTO_ERROR: AES-256-GCM blob encryption failed".to_string())?;

    let mut out = Vec::with_capacity(
        BLOB_MAGIC.len() + 1 + 4 + SALT_LEN + NONCE_LEN + 2 + aad_bytes.len() + ciphertext.len(),
    );
    out.extend_from_slice(BLOB_MAGIC);
    out.push(ENVELOPE_VERSION as u8);
    out.extend_from_slice(&iterations.to_be_bytes());
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&(aad_bytes.len() as u16).to_be_bytes());
    out.extend_from_slice(aad_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

pub fn decrypt_blob_binary(
    encoded: &[u8],
    passphrase: &str,
    expected_aad: &str,
) -> Result<Vec<u8>, String> {
    let header_min = BLOB_MAGIC.len() + 1 + 4 + SALT_LEN + NONCE_LEN + 2;
    if encoded.len() < header_min {
        return Err("WEBDAV_DECRYPT_FAILED: Truncated encrypted blob".into());
    }
    if &encoded[..8] != BLOB_MAGIC {
        return Err("WEBDAV_DECRYPT_FAILED: Invalid encrypted blob magic header".into());
    }
    let version = encoded[8] as u32;
    if version != ENVELOPE_VERSION {
        return Err(format!(
            "WEBDAV_UNSUPPORTED_ENVELOPE_VERSION: Unsupported blob version {version}"
        ));
    }
    let iterations = u32::from_be_bytes(encoded[9..13].try_into().unwrap());
    let salt = &encoded[13..29];
    let nonce_arr: [u8; NONCE_LEN] = encoded[29..41].try_into().unwrap();
    let aad_len = u16::from_be_bytes(encoded[41..43].try_into().unwrap()) as usize;
    let aad_end = 43 + aad_len;
    if encoded.len() < aad_end + AES_256_GCM.tag_len() {
        return Err("WEBDAV_DECRYPT_FAILED: Truncated encrypted blob payload".into());
    }
    let aad_bytes = &encoded[43..aad_end];
    if aad_bytes != expected_aad.as_bytes() {
        return Err(
            "WEBDAV_DECRYPT_FAILED: Blob associated data mismatch (possible tampering)".into(),
        );
    }

    let mut ciphertext = encoded[aad_end..].to_vec();
    let key = derive_aead_key(passphrase, salt, iterations)?;
    let nonce = Nonce::assume_unique_for_key(nonce_arr);
    let plaintext = key
        .open_in_place(nonce, Aad::from(expected_aad.as_bytes()), &mut ciphertext)
        .map_err(|_| {
            "WEBDAV_DECRYPT_FAILED: Incorrect unlock passphrase or corrupted blob".to_string()
        })?;
    Ok(plaintext.to_vec())
}
