//! Cross-platform pure-Rust PNG structural, CRC32, dimension, and decompression-bomb validator.
//!
//! Compiles and runs identically on Windows, macOS, Linux, and Android WITHOUT depending on
//! the Windows-only `image` crate in `Cargo.toml` (§3.5 P0-5).

use std::io::{Cursor, Read};

use flate2::read::ZlibDecoder;
use flate2::Crc;

pub const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
pub const MAX_PNG_FILE_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
pub const MIN_PNG_DIM: u32 = 8;
pub const MAX_PNG_DIM: u32 = 2048;
pub const MAX_PNG_PIXELS: u64 = 2_097_152; // 2M pixels
pub const MAX_PNG_DECOMPRESSED_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
const MAX_CHUNKS: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PngHeaderInfo {
    pub width: u32,
    pub height: u32,
    pub bit_depth: u8,
    pub color_type: u8,
    pub interlace: u8,
    pub expected_scanline_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PngValidationError {
    pub code: &'static str,
    pub message: String,
}

impl PngValidationError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Validates PNG bytes strictly against §3.5 bounds (template/pack PNGs: 8..=2048, <= 2 MiB, <= 2M px).
pub fn validate_template_png(bytes: &[u8]) -> Result<PngHeaderInfo, PngValidationError> {
    validate_png_with_bounds(
        bytes,
        MAX_PNG_FILE_BYTES,
        MIN_PNG_DIM,
        MAX_PNG_DIM,
        MAX_PNG_PIXELS,
        MAX_PNG_DECOMPRESSED_BYTES,
    )
}

/// Validates general screenshot/authoring PNG bytes (allows up to 4096×4096, <= 12 MiB file, <= 64 MiB scanlines).
pub fn validate_frame_png(bytes: &[u8]) -> Result<PngHeaderInfo, PngValidationError> {
    validate_png_with_bounds(
        bytes,
        12 * 1024 * 1024,
        16,
        4096,
        16_777_216,
        64 * 1024 * 1024,
    )
}

pub fn validate_png_with_bounds(
    bytes: &[u8],
    max_file_bytes: usize,
    min_dim: u32,
    max_dim: u32,
    max_pixels: u64,
    max_decompressed_bytes: usize,
) -> Result<PngHeaderInfo, PngValidationError> {
    if bytes.len() < PNG_SIGNATURE.len() + 25 {
        return Err(PngValidationError::new(
            "corrupted_png",
            "PNG payload is too small to contain valid header and trailer",
        ));
    }
    if bytes.len() > max_file_bytes {
        return Err(PngValidationError::new(
            "png_too_large",
            format!(
                "PNG file size {} exceeds limit {} bytes",
                bytes.len(),
                max_file_bytes
            ),
        ));
    }
    if bytes[..8] != PNG_SIGNATURE {
        return Err(PngValidationError::new(
            "corrupted_png",
            "Invalid PNG magic signature",
        ));
    }

    let mut pos = 8usize;
    let mut chunk_count = 0usize;
    let mut ihdr: Option<PngHeaderInfo> = None;
    let mut has_plte = false;
    let mut has_iend = false;
    let mut idat_bytes: Vec<u8> = Vec::new();

    while pos < bytes.len() {
        chunk_count += 1;
        if chunk_count > MAX_CHUNKS {
            return Err(PngValidationError::new(
                "corrupted_png",
                "PNG exceeds maximum allowed chunk count",
            ));
        }
        if has_iend {
            return Err(PngValidationError::new(
                "corrupted_png",
                "Unexpected trailing bytes after PNG IEND chunk",
            ));
        }
        if pos + 12 > bytes.len() {
            return Err(PngValidationError::new(
                "corrupted_png",
                "Truncated PNG chunk header",
            ));
        }
        let length = u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]);
        if length > 0x7FFF_FFFF {
            return Err(PngValidationError::new(
                "corrupted_png",
                "PNG chunk length exceeds 31-bit PNG limit",
            ));
        }
        let chunk_type = &bytes[pos + 4..pos + 8];
        if !chunk_type.iter().all(|b| b.is_ascii_alphabetic()) {
            return Err(PngValidationError::new(
                "corrupted_png",
                "Invalid non-ASCII PNG chunk type",
            ));
        }
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(length as usize)
            .ok_or_else(|| PngValidationError::new("corrupted_png", "PNG chunk length overflow"))?;
        let crc_end = data_end
            .checked_add(4)
            .ok_or_else(|| PngValidationError::new("corrupted_png", "PNG chunk CRC overflow"))?;
        if crc_end > bytes.len() {
            return Err(PngValidationError::new(
                "corrupted_png",
                "Truncated PNG chunk data or CRC",
            ));
        }
        let chunk_data = &bytes[data_start..data_end];
        let expected_crc = u32::from_be_bytes([
            bytes[data_end],
            bytes[data_end + 1],
            bytes[data_end + 2],
            bytes[data_end + 3],
        ]);
        let mut crc = Crc::new();
        crc.update(chunk_type);
        crc.update(chunk_data);
        if crc.sum() != expected_crc {
            return Err(PngValidationError::new(
                "corrupted_png",
                format!(
                    "PNG CRC32 mismatch in chunk '{}'",
                    String::from_utf8_lossy(chunk_type)
                ),
            ));
        }

        if chunk_count == 1 {
            if chunk_type != b"IHDR" {
                return Err(PngValidationError::new(
                    "corrupted_png",
                    "First PNG chunk must be IHDR",
                ));
            }
            ihdr = Some(parse_ihdr(
                chunk_data,
                min_dim,
                max_dim,
                max_pixels,
                max_decompressed_bytes,
            )?);
        } else {
            match chunk_type {
                b"IHDR" => {
                    return Err(PngValidationError::new(
                        "corrupted_png",
                        "Duplicate IHDR chunk in PNG",
                    ));
                }
                b"PLTE" => {
                    if chunk_data.is_empty() || chunk_data.len() % 3 != 0 || chunk_data.len() > 768 {
                        return Err(PngValidationError::new(
                            "corrupted_png",
                            "Invalid PNG PLTE chunk length",
                        ));
                    }
                    has_plte = true;
                }
                b"IDAT" => {
                    if idat_bytes.len().saturating_add(chunk_data.len()) > max_file_bytes {
                        return Err(PngValidationError::new(
                            "png_bomb",
                            "Concatenated PNG IDAT payload exceeds file size cap",
                        ));
                    }
                    idat_bytes.extend_from_slice(chunk_data);
                }
                b"IEND" => {
                    if length != 0 {
                        return Err(PngValidationError::new(
                            "corrupted_png",
                            "PNG IEND chunk must have length 0",
                        ));
                    }
                    has_iend = true;
                }
                _ => {}
            }
        }

        pos = crc_end;
    }

    let info = ihdr.ok_or_else(|| PngValidationError::new("corrupted_png", "Missing PNG IHDR"))?;
    if !has_iend {
        return Err(PngValidationError::new("corrupted_png", "Missing PNG IEND"));
    }
    if info.color_type == 3 && !has_plte {
        return Err(PngValidationError::new(
            "corrupted_png",
            "Indexed-color PNG missing required PLTE chunk",
        ));
    }
    if idat_bytes.is_empty() {
        return Err(PngValidationError::new(
            "corrupted_png",
            "PNG contains no IDAT image data",
        ));
    }

    // Bounded zlib inflate check against exact scanline byte expectation (bomb protection).
    let expected = info.expected_scanline_bytes;
    let hard_cap = expected.min(max_decompressed_bytes);
    let decoder = ZlibDecoder::new(Cursor::new(&idat_bytes));
    let mut limited = decoder.take((hard_cap + 1) as u64);
    let mut inflated = Vec::with_capacity(hard_cap.min(65536));
    limited.read_to_end(&mut inflated).map_err(|e| {
        PngValidationError::new(
            "corrupted_png",
            format!("PNG IDAT zlib decompression failed: {e}"),
        )
    })?;

    if inflated.len() > expected {
        return Err(PngValidationError::new(
            "png_bomb",
            format!(
                "PNG decompressed stream exceeded expected scanline bytes ({} > {})",
                inflated.len(),
                expected
            ),
        ));
    }
    if inflated.len() < expected {
        return Err(PngValidationError::new(
            "corrupted_png",
            format!(
                "Truncated PNG image data ({} < {} expected scanline bytes)",
                inflated.len(),
                expected
            ),
        ));
    }

    Ok(info)
}

fn parse_ihdr(
    data: &[u8],
    min_dim: u32,
    max_dim: u32,
    max_pixels: u64,
    max_decompressed_bytes: usize,
) -> Result<PngHeaderInfo, PngValidationError> {
    if data.len() != 13 {
        return Err(PngValidationError::new(
            "corrupted_png",
            format!("Invalid IHDR length {} (expected 13)", data.len()),
        ));
    }
    let width = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
    let height = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
    let bit_depth = data[8];
    let color_type = data[9];
    let compression = data[10];
    let filter = data[11];
    let interlace = data[12];

    if width == 0 || height == 0 {
        return Err(PngValidationError::new(
            "corrupted_png",
            "PNG width and height must be positive",
        ));
    }
    if width < min_dim || height < min_dim || width > max_dim || height > max_dim {
        return Err(PngValidationError::new(
            "png_bomb",
            format!(
                "PNG dimensions {}x{} outside allowed bounds {}..={}",
                width, height, min_dim, max_dim
            ),
        ));
    }
    let pixels = u64::from(width) * u64::from(height);
    if pixels > max_pixels {
        return Err(PngValidationError::new(
            "png_bomb",
            format!(
                "PNG pixel count {} ({}x{}) exceeds limit {}",
                pixels, width, height, max_pixels
            ),
        ));
    }

    let channels: u64 = match (color_type, bit_depth) {
        (0, 1 | 2 | 4 | 8 | 16) => 1,
        (2, 8 | 16) => 3,
        (3, 1 | 2 | 4 | 8) => 1,
        (4, 8 | 16) => 2,
        (6, 8 | 16) => 4,
        _ => {
            return Err(PngValidationError::new(
                "corrupted_png",
                format!(
                    "Invalid PNG color_type/bit_depth combination: color_type={color_type}, bit_depth={bit_depth}"
                ),
            ));
        }
    };
    if compression != 0 || filter != 0 || interlace > 1 {
        return Err(PngValidationError::new(
            "corrupted_png",
            format!(
                "Unsupported PNG header flags: compression={compression}, filter={filter}, interlace={interlace}"
            ),
        ));
    }

    let bits_per_pixel = channels * u64::from(bit_depth);
    let expected_u64 = if interlace == 0 {
        let row_bytes = (u64::from(width) * bits_per_pixel).div_ceil(8);
        u64::from(height)
            .checked_mul(1 + row_bytes)
            .ok_or_else(|| PngValidationError::new("png_bomb", "PNG scanline byte overflow"))?
    } else {
        // Adam7 interlace passes
        const START_X: [u32; 7] = [0, 4, 0, 2, 0, 1, 0];
        const START_Y: [u32; 7] = [0, 0, 4, 0, 2, 0, 1];
        const STEP_X: [u32; 7] = [8, 8, 4, 4, 2, 2, 1];
        const STEP_Y: [u32; 7] = [8, 8, 8, 4, 4, 2, 2];
        let mut total = 0u64;
        for pass in 0..7 {
            let pw = if width > START_X[pass] {
                (width - START_X[pass] - 1) / STEP_X[pass] + 1
            } else {
                0
            };
            let ph = if height > START_Y[pass] {
                (height - START_Y[pass] - 1) / STEP_Y[pass] + 1
            } else {
                0
            };
            if pw > 0 && ph > 0 {
                let row_bytes = (u64::from(pw) * bits_per_pixel).div_ceil(8);
                let pass_bytes = u64::from(ph)
                    .checked_mul(1 + row_bytes)
                    .ok_or_else(|| PngValidationError::new("png_bomb", "PNG Adam7 overflow"))?;
                total = total
                    .checked_add(pass_bytes)
                    .ok_or_else(|| PngValidationError::new("png_bomb", "PNG Adam7 total overflow"))?;
            }
        }
        total
    };

    if expected_u64 > max_decompressed_bytes as u64 {
        return Err(PngValidationError::new(
            "png_bomb",
            format!(
                "PNG raw scanline buffer {} bytes exceeds limit {} bytes",
                expected_u64, max_decompressed_bytes
            ),
        ));
    }

    Ok(PngHeaderInfo {
        width,
        height,
        bit_depth,
        color_type,
        interlace,
        expected_scanline_bytes: expected_u64 as usize,
    })
}

/// Helper used by tests & synthetic fixtures to build a valid cross-platform RGBA PNG without `image`.
#[cfg(test)]
pub fn encode_solid_rgba_png(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;

    fn push_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(chunk_type);
        out.extend_from_slice(data);
        let mut crc = Crc::new();
        crc.update(chunk_type);
        crc.update(data);
        out.extend_from_slice(&crc.sum().to_be_bytes());
    }

    let mut raw_scanlines = Vec::with_capacity((height as usize) * (1 + (width as usize) * 4));
    for _ in 0..height {
        raw_scanlines.push(0u8); // Filter type None
        for _ in 0..width {
            raw_scanlines.extend_from_slice(&rgba);
        }
    }

    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&raw_scanlines).unwrap();
    let compressed = encoder.finish().unwrap();

    let mut out = Vec::new();
    out.extend_from_slice(&PNG_SIGNATURE);
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(6); // RGBA
    ihdr.push(0); // compression
    ihdr.push(0); // filter
    ihdr.push(0); // interlace
    push_chunk(&mut out, b"IHDR", &ihdr);
    push_chunk(&mut out, b"IDAT", &compressed);
    push_chunk(&mut out, b"IEND", &[]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;

    #[test]
    fn accepts_valid_png_and_rejects_corrupt_crc_trailing_and_truncated() {
        let valid = encode_solid_rgba_png(32, 24, [10, 20, 30, 255]);
        let info = validate_template_png(&valid).expect("valid PNG should pass");
        assert_eq!(info.width, 32);
        assert_eq!(info.height, 24);
        assert_eq!(info.color_type, 6);

        // Corrupt CRC
        let mut bad_crc = valid.clone();
        let last = bad_crc.len() - 1;
        bad_crc[last] ^= 0xFF;
        assert_eq!(validate_template_png(&bad_crc).unwrap_err().code, "corrupted_png");

        // Trailing garbage after IEND
        let mut trailing = valid.clone();
        trailing.extend_from_slice(b"junk");
        assert_eq!(validate_template_png(&trailing).unwrap_err().code, "corrupted_png");

        // Truncated
        let truncated = &valid[..valid.len() - 10];
        assert_eq!(validate_template_png(truncated).unwrap_err().code, "corrupted_png");
    }

    #[test]
    fn rejects_dimension_bomb_and_zlib_inflation_bomb() {
        // 1. Oversized IHDR dimensions (2048x2048 = 4M px > 2M px cap)
        let mut oversized = Vec::new();
        oversized.extend_from_slice(&PNG_SIGNATURE);
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&2048u32.to_be_bytes());
        ihdr.extend_from_slice(&2048u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
        oversized.extend_from_slice(&(ihdr.len() as u32).to_be_bytes());
        oversized.extend_from_slice(b"IHDR");
        oversized.extend_from_slice(&ihdr);
        let mut crc = Crc::new();
        crc.update(b"IHDR");
        crc.update(&ihdr);
        oversized.extend_from_slice(&crc.sum().to_be_bytes());
        oversized.extend_from_slice(&0u32.to_be_bytes());
        oversized.extend_from_slice(b"IEND");
        let mut iend_crc = Crc::new();
        iend_crc.update(b"IEND");
        oversized.extend_from_slice(&iend_crc.sum().to_be_bytes());
        assert_eq!(validate_template_png(&oversized).unwrap_err().code, "png_bomb");

        // 2. Small declared IHDR (16x16) with IDAT inflating to way more bytes than expected!
        let mut bomb = Vec::new();
        bomb.extend_from_slice(&PNG_SIGNATURE);
        let mut ihdr_small = Vec::new();
        ihdr_small.extend_from_slice(&16u32.to_be_bytes());
        ihdr_small.extend_from_slice(&16u32.to_be_bytes());
        ihdr_small.extend_from_slice(&[8, 6, 0, 0, 0]);
        bomb.extend_from_slice(&(ihdr_small.len() as u32).to_be_bytes());
        bomb.extend_from_slice(b"IHDR");
        bomb.extend_from_slice(&ihdr_small);
        let mut c1 = Crc::new();
        c1.update(b"IHDR");
        c1.update(&ihdr_small);
        bomb.extend_from_slice(&c1.sum().to_be_bytes());

        let huge_zeroes = vec![0u8; 200_000];
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::best());
        enc.write_all(&huge_zeroes).unwrap();
        let idat = enc.finish().unwrap();
        bomb.extend_from_slice(&(idat.len() as u32).to_be_bytes());
        bomb.extend_from_slice(b"IDAT");
        bomb.extend_from_slice(&idat);
        let mut c2 = Crc::new();
        c2.update(b"IDAT");
        c2.update(&idat);
        bomb.extend_from_slice(&c2.sum().to_be_bytes());

        bomb.extend_from_slice(&0u32.to_be_bytes());
        bomb.extend_from_slice(b"IEND");
        let mut c3 = Crc::new();
        c3.update(b"IEND");
        bomb.extend_from_slice(&c3.sum().to_be_bytes());

        assert_eq!(validate_template_png(&bomb).unwrap_err().code, "png_bomb");
    }
}
