//! Isolated credential & client-encryption unlock secret storage for WebDAV sync.
//!
//! Security guarantees:
//! - WebDAV app password and client encryption unlock passphrase are stored in SEPARATE
//!   namespaces/vaults:
//!   - Windows: Windows Credential Manager via `advapi32` with independent prefixes
//!     `io.github.heptagon196.fgaa:webdav:` and `io.github.heptagon196.fgaa:webdav-unlock:`.
//!   - Non-Windows / Android / unit tests: two separate host-private files with `0o600`
//!     permissions (`webdav-credentials.vault` and `webdav-unlock.vault`).
//! - Every secret written or read is immediately registered with `commands::log_secrets::register`
//!   so it can never leak into application logs or telemetry.
//! - Plaintext secrets are never returned to the frontend; only boolean flags and masked hints.

use std::path::Path;
use zeroize::Zeroize;

pub const DEFAULT_SECRET_SLOT: &str = "primary";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretKind {
    /// WebDAV server application password.
    WebDavPassword,
    /// Client-side encryption unlock passphrase / master secret.
    UnlockPassphrase,
}

impl SecretKind {
    #[cfg(all(windows, not(test)))]
    fn windows_prefix(self) -> &'static str {
        match self {
            SecretKind::WebDavPassword => "io.github.heptagon196.fgaa:webdav:",
            SecretKind::UnlockPassphrase => "io.github.heptagon196.fgaa:webdav-unlock:",
        }
    }

    #[cfg(all(windows, not(test)))]
    fn windows_username(self) -> &'static str {
        match self {
            SecretKind::WebDavPassword => "fgaa-webdav-password",
            SecretKind::UnlockPassphrase => "fgaa-webdav-unlock-key",
        }
    }

    #[cfg(any(not(windows), test))]
    fn vault_filename(self) -> &'static str {
        match self {
            SecretKind::WebDavPassword => "webdav-credentials.vault",
            SecretKind::UnlockPassphrase => "webdav-unlock.vault",
        }
    }
}

pub fn make_secret_hint(secret: &str) -> Option<String> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return None;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 4 {
        return Some("****".into());
    }
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    Some(format!("****{suffix}"))
}

pub fn register_for_log_redaction(secret: &str) {
    let trimmed = secret.trim();
    if !trimmed.is_empty() {
        crate::commands::log_secrets::register(&[trimmed.to_string()]);
    }
}

pub fn redact_secrets_from_text(text: &str, secrets: &[Option<&str>]) -> String {
    let mut output = crate::commands::log_secrets::redact(text);
    for secret in secrets.iter().flatten() {
        let trimmed = secret.trim();
        if trimmed.len() >= 3 {
            output = output.replace(trimmed, "******");
        }
    }
    output
}

pub fn backend_name() -> &'static str {
    backend::backend_name()
}

pub fn write_secret(root: &Path, kind: SecretKind, slot: &str, secret: &str) -> Result<(), String> {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return delete_secret(root, kind, slot);
    }
    register_for_log_redaction(trimmed);
    backend::write_secret(root, kind, slot, trimmed)
}

pub fn read_secret(root: &Path, kind: SecretKind, slot: &str) -> Result<Option<String>, String> {
    let value = backend::read_secret(root, kind, slot)?;
    if let Some(ref secret) = value {
        register_for_log_redaction(secret);
    }
    Ok(value)
}

pub fn delete_secret(root: &Path, kind: SecretKind, slot: &str) -> Result<(), String> {
    backend::delete_secret(root, kind, slot)
}

pub fn clear_all_secrets(root: &Path, slot: &str) -> Result<(), String> {
    let r1 = delete_secret(root, SecretKind::WebDavPassword, slot);
    let r2 = delete_secret(root, SecretKind::UnlockPassphrase, slot);
    r1.and(r2)
}

#[cfg(all(windows, not(test)))]
mod backend {
    use super::SecretKind;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr;
    use zeroize::Zeroize;

    const CRED_TYPE_GENERIC: u32 = 1;
    const CRED_PERSIST_LOCAL_MACHINE: u32 = 2;

    #[repr(C)]
    struct CredentialW {
        flags: u32,
        cred_type: u32,
        target_name: *mut u16,
        comment: *mut u16,
        last_written_low: u32,
        last_written_high: u32,
        credential_blob_size: u32,
        credential_blob: *mut u8,
        persist: u32,
        attribute_count: u32,
        attributes: *mut std::ffi::c_void,
        target_alias: *mut u16,
        user_name: *mut u16,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn CredWriteW(credential: *const CredentialW, flags: u32) -> i32;
        fn CredReadW(
            target_name: *const u16,
            cred_type: u32,
            flags: u32,
            credential: *mut *mut CredentialW,
        ) -> i32;
        fn CredDeleteW(target_name: *const u16, cred_type: u32, flags: u32) -> i32;
        fn CredFree(buffer: *mut std::ffi::c_void);
    }

    fn to_wide(value: &str) -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn backend_name() -> &'static str {
        "windows_credential_manager"
    }

    pub fn write_secret(
        _root: &Path,
        kind: SecretKind,
        slot: &str,
        secret: &str,
    ) -> Result<(), String> {
        let mut target = to_wide(&format!("{}{}", kind.windows_prefix(), slot));
        let mut user = to_wide(kind.windows_username());
        let mut bytes = secret.as_bytes().to_vec();
        let cred = CredentialW {
            flags: 0,
            cred_type: CRED_TYPE_GENERIC,
            target_name: target.as_mut_ptr(),
            comment: ptr::null_mut(),
            last_written_low: 0,
            last_written_high: 0,
            credential_blob_size: bytes.len() as u32,
            credential_blob: bytes.as_mut_ptr(),
            persist: CRED_PERSIST_LOCAL_MACHINE,
            attribute_count: 0,
            attributes: ptr::null_mut(),
            target_alias: ptr::null_mut(),
            user_name: user.as_mut_ptr(),
        };
        let ok = unsafe { CredWriteW(&cred, 0) };
        bytes.zeroize();
        if ok == 0 {
            return Err("WEBDAV_SECRET_STORE_ERROR: Failed to write credential to Windows Credential Manager".into());
        }
        Ok(())
    }

    pub fn read_secret(
        _root: &Path,
        kind: SecretKind,
        slot: &str,
    ) -> Result<Option<String>, String> {
        let target = to_wide(&format!("{}{}", kind.windows_prefix(), slot));
        let mut out: *mut CredentialW = ptr::null_mut();
        let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut out) };
        if ok == 0 || out.is_null() {
            return Ok(None);
        }
        let result = unsafe {
            let cred = &*out;
            if cred.credential_blob.is_null() || cred.credential_blob_size == 0 {
                Ok(None)
            } else {
                let slice = std::slice::from_raw_parts(
                    cred.credential_blob,
                    cred.credential_blob_size as usize,
                );
                String::from_utf8(slice.to_vec())
                    .map(Some)
                    .map_err(|_| "WEBDAV_SECRET_CORRUPTED: Invalid UTF-8 in credential store".into())
            }
        };
        unsafe { CredFree(out as *mut std::ffi::c_void) };
        result
    }

    pub fn delete_secret(_root: &Path, kind: SecretKind, slot: &str) -> Result<(), String> {
        let target = to_wide(&format!("{}{}", kind.windows_prefix(), slot));
        unsafe {
            let _ = CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0);
        }
        Ok(())
    }
}

#[cfg(any(not(windows), test))]
mod backend {
    use super::SecretKind;
    use crate::fgaa_storage::atomic_write;
    use std::collections::HashMap;
    use std::fs;
    use std::path::{Path, PathBuf};
    use zeroize::Zeroize;

    fn vault_path(root: &Path, kind: SecretKind) -> PathBuf {
        root.join("data").join("fgaa").join(kind.vault_filename())
    }

    pub fn backend_name() -> &'static str {
        #[cfg(target_os = "android")]
        {
            "android_private_host_vault"
        }
        #[cfg(not(target_os = "android"))]
        {
            "host_private_vault"
        }
    }

    fn load_map(root: &Path, kind: SecretKind) -> Result<HashMap<String, String>, String> {
        let path = vault_path(root, kind);
        if !path.exists() {
            return Ok(HashMap::new());
        }
        let mut raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let parsed = serde_json::from_str(&raw)
            .map_err(|_| "WEBDAV_SECRET_CORRUPTED: Corrupted host secret vault".to_string());
        raw.zeroize();
        parsed
    }

    fn save_map(
        root: &Path,
        kind: SecretKind,
        map: &HashMap<String, String>,
    ) -> Result<(), String> {
        let path = vault_path(root, kind);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut payload = serde_json::to_string(map).map_err(|e| e.to_string())?;
        let write_result = atomic_write(&path, &payload);
        payload.zeroize();
        write_result?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    pub fn write_secret(
        root: &Path,
        kind: SecretKind,
        slot: &str,
        secret: &str,
    ) -> Result<(), String> {
        let mut map = load_map(root, kind)?;
        map.insert(slot.to_string(), secret.to_string());
        let res = save_map(root, kind, &map);
        for val in map.values_mut() {
            val.zeroize();
        }
        res
    }

    pub fn read_secret(
        root: &Path,
        kind: SecretKind,
        slot: &str,
    ) -> Result<Option<String>, String> {
        let mut map = load_map(root, kind)?;
        let out = map.remove(slot);
        for val in map.values_mut() {
            val.zeroize();
        }
        Ok(out)
    }

    pub fn delete_secret(root: &Path, kind: SecretKind, slot: &str) -> Result<(), String> {
        let mut map = load_map(root, kind)?;
        if let Some(mut removed) = map.remove(slot) {
            removed.zeroize();
        }
        let res = save_map(root, kind, &map);
        for val in map.values_mut() {
            val.zeroize();
        }
        res
    }
}

/// Wrapper ensuring sensitive strings held in memory during sync operations are zeroized on drop.
#[derive(Clone)]
pub struct ZeroizingSecret(String);

impl ZeroizingSecret {
    pub fn new(value: String) -> Self {
        register_for_log_redaction(&value);
        Self(value)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Drop for ZeroizingSecret {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}
