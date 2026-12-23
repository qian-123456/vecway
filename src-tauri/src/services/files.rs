//! Text file IO for the markdown editor (size-capped, atomic writes).

use std::collections::HashMap;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};
use std::time::UNIX_EPOCH;

use image::ImageDecoder;
use sha2::{Digest, Sha256};

pub(crate) fn write_lock(path: &Path) -> Arc<parking_lot::Mutex<()>> {
    // Crate MSRV is 1.77; LazyLock is only available since Rust 1.80.
    static LOCKS: OnceLock<parking_lot::Mutex<HashMap<PathBuf, Weak<parking_lot::Mutex<()>>>>> =
        OnceLock::new();
    let mut locks = LOCKS.get_or_init(Default::default).lock();
    locks.retain(|_, lock| lock.strong_count() > 0);
    let key = canonical_lenient(path);
    if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(parking_lot::Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    lock
}

struct PendingWrite(PathBuf);

impl Drop for PendingWrite {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub const MAX_BYTES: u64 = 5 * 1024 * 1024;

/// Expand a leading `~` and require an absolute path.
pub fn resolve(path: &str) -> Result<PathBuf, String> {
    if path.is_empty() || path.contains('\0') {
        return Err("无效路径".into());
    }
    let p = if path == "~" || path == "~/" || path == "~\\" {
        dirs::home_dir().ok_or("no home dir")?
    } else if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        dirs::home_dir().ok_or("no home dir")?.join(rest)
    } else {
        PathBuf::from(path)
    };
    if !p.is_absolute() {
        return Err(format!("需要绝对路径：{path}"));
    }
    Ok(p)
}

/// Canonicalize the deepest existing ancestor and re-append the missing tail,
/// so not-yet-existing targets (writes) still resolve through symlinks / `..`.
fn canonical_lenient(p: &Path) -> PathBuf {
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = p.to_path_buf();
    loop {
        if let Ok(c) = cur.canonicalize() {
            let mut out = c;
            for t in tail.iter().rev() {
                out.push(t);
            }
            return out;
        }
        match (cur.file_name().map(|n| n.to_os_string()), cur.parent()) {
            (Some(n), Some(parent)) => {
                tail.push(n);
                cur = parent.to_path_buf();
            }
            _ => return p.to_path_buf(),
        }
    }
}

/// Refuse paths inside the app's own secret store (`<data_dir>/env`: vault + master key).
pub fn ensure_not_protected(p: &Path) -> Result<(), String> {
    ensure_not_inside(p, &crate::paths::data_dir().join("env"))
}

fn ensure_not_inside(p: &Path, protected: &Path) -> Result<(), String> {
    if canonical_lenient(p).starts_with(canonical_lenient(protected)) {
        return Err("该路径属于应用密钥库，禁止访问".into());
    }
    Ok(())
}

pub fn read_text(path: &Path) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取 {}：{e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("不是文件：{}", path.display()));
    }
    if meta.len() > MAX_BYTES {
        return Err("文件超过 5 MB，拒绝打开".into());
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|_| "不是 UTF-8 文本文件".to_string())
}

/// Write via an independently owned temp file + rename in the same directory.
pub fn write_text(path: &Path, content: &str) -> Result<(), String> {
    write_text_checked(path, content, None)
}

/// Compare and replace under the same per-path lock used by unconditional saves.
/// External writers do not share this lock; recheck immediately before rename.
pub fn write_text_checked(
    path: &Path,
    content: &str,
    expected_content: Option<&str>,
) -> Result<(), String> {
    write_text_impl(path, content, expected_content, || {})
}

fn write_text_impl(
    path: &Path,
    content: &str,
    expected_content: Option<&str>,
    before_replace: impl FnOnce(),
) -> Result<(), String> {
    let lock = write_lock(path);
    let _guard = lock.lock();
    write_text_unlocked_impl(path, content, expected_content, before_replace)
}

/// Caller must hold `write_lock(path)` through any baseline check and this write.
pub(crate) fn write_text_unlocked(path: &Path, content: &str) -> Result<(), String> {
    write_text_unlocked_impl(path, content, None, || {})
}

fn write_text_unlocked_impl(
    path: &Path,
    content: &str,
    expected_content: Option<&str>,
    before_replace: impl FnOnce(),
) -> Result<(), String> {
    if content.len() as u64 > MAX_BYTES {
        return Err("内容超过 5 MB，拒绝保存".into());
    }
    let check = || -> Result<(), String> {
        if let Some(expected) = expected_content {
            if read_text(path).as_deref() != Ok(expected) {
                return Err("CONFLICT: 文件已在外部更改，请重新载入后保存".into());
            }
        }
        Ok(())
    };
    check()?;
    if path.is_dir() {
        return Err(format!("是目录：{}", path.display()));
    }
    let dir = path.parent().ok_or("invalid path")?;
    if !dir.is_dir() {
        return Err(format!("目录不存在：{}", dir.display()));
    }
    let name = path.file_name().ok_or("invalid path")?.to_string_lossy();
    let tmp_path = dir.join(format!(".{name}.ompws-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .map_err(|e| format!("写入失败：{e}"))?;
    let tmp = PendingWrite(tmp_path);
    file.write_all(content.as_bytes())
        .map_err(|e| format!("写入失败：{e}"))?;
    if let Ok(meta) = std::fs::metadata(path) {
        file.set_permissions(meta.permissions())
            .map_err(|e| format!("写入失败：{e}"))?;
    }
    file.sync_all().map_err(|e| format!("写入失败：{e}"))?;
    drop(file);
    before_replace();
    check()?;
    std::fs::rename(&tmp.0, path).map_err(|e| format!("写入失败：{e}"))
}

const DEFAULT_THUMBNAIL_MAX_DIM: u32 = 320;
const MIN_THUMBNAIL_MAX_DIM: u32 = 64;
const MAX_THUMBNAIL_MAX_DIM: u32 = 1024;
const MAX_THUMBNAIL_CACHE_FILES: usize = 200;

#[derive(Debug)]
pub(crate) struct ImageReadError {
    code: Option<&'static str>,
    pub(crate) detail: String,
}

impl ImageReadError {
    fn invalid(detail: String) -> Self {
        Self { code: None, detail }
    }

    fn io(stage: &str, error: std::io::Error) -> Self {
        use std::io::ErrorKind;
        let code = match error.kind() {
            ErrorKind::NotFound => "IO_NOT_FOUND",
            ErrorKind::PermissionDenied => "IO_PERMISSION_DENIED",
            _ => "IO_OTHER",
        };
        Self {
            code: Some(code),
            detail: format!("{stage}：{error}"),
        }
    }

    fn codec(code: &'static str, stage: &str, error: image::ImageError) -> Self {
        match error {
            image::ImageError::IoError(error)
                if error.kind() != std::io::ErrorKind::UnexpectedEof =>
            {
                Self::io(stage, error)
            }
            error => Self {
                code: Some(code),
                detail: format!("{stage}：{error}"),
            },
        }
    }

    pub(crate) fn diagnostic_message(self) -> String {
        match self.code {
            Some(code) => format!("{code}: {}", self.detail),
            None => self.detail,
        }
    }
}

fn open_local_image(
    path: &Path,
) -> Result<image::ImageReader<std::io::BufReader<std::fs::File>>, ImageReadError> {
    let file = std::fs::File::open(path).map_err(|e| ImageReadError::io("打开图片失败", e))?;
    image::ImageReader::new(std::io::BufReader::new(file))
        .with_guessed_format()
        .map_err(|e| ImageReadError::io("识别图片格式失败", e))
}

/// Validate the original before exposing it through the asset protocol.
pub(crate) fn validate_local_image(path: &str) -> Result<PathBuf, ImageReadError> {
    let resolved = resolve(path).map_err(ImageReadError::invalid)?;
    ensure_not_protected(&resolved).map_err(ImageReadError::invalid)?;
    let canonical = resolved
        .canonicalize()
        .map_err(|e| ImageReadError::io("无法解析图片路径", e))?;
    ensure_not_protected(&canonical).map_err(ImageReadError::invalid)?;
    let meta = std::fs::metadata(&canonical).map_err(|e| ImageReadError::io("无法读取图片", e))?;
    if !meta.is_file() {
        return Err(ImageReadError::invalid(format!(
            "不是文件：{}",
            canonical.display()
        )));
    }

    let decode_error = match open_local_image(&canonical)?.into_dimensions() {
        Ok(_) => return Ok(canonical),
        Err(image::ImageError::Unsupported(_)) => None,
        Err(e) => Some(ImageReadError::codec(
            "IMAGE_DECODE_FAILED",
            "读取图片尺寸失败",
            e,
        )),
    };

    if meta.len() <= MAX_BYTES
        && canonical
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("svg"))
        && std::fs::read_to_string(&canonical).is_ok_and(|text| {
            text.as_bytes()
                .windows(4)
                .any(|tag| tag.eq_ignore_ascii_case(b"<svg"))
        })
    {
        return Ok(canonical);
    }
    if has_browser_image_header(&canonical, meta.len()) {
        return Ok(canonical);
    }
    Err(decode_error.unwrap_or_else(|| {
        ImageReadError::invalid(format!("不支持的图片格式：{}", canonical.display()))
    }))
}

/// Check container headers for browser-native formats without a linked decoder.
fn has_browser_image_header(path: &Path, len: u64) -> bool {
    use std::io::Read as _;

    let mut header = [0; 26];
    let header = &mut header[..len.min(26) as usize];
    if header.len() < 14
        || std::fs::File::open(path)
            .and_then(|mut f| f.read_exact(header))
            .is_err()
    {
        return false;
    }

    if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        return header[6..8] != [0, 0] && header[8..10] != [0, 0];
    }
    if header.len() >= 20 && header.starts_with(b"RIFF") && &header[8..12] == b"WEBP" {
        let size = u64::from(u32::from_le_bytes(header[4..8].try_into().unwrap())) + 8;
        return (20..=len).contains(&size)
            && matches!(&header[12..16], b"VP8 " | b"VP8L" | b"VP8X");
    }
    if header.len() >= 26 && header.starts_with(b"BM") {
        let offset = u64::from(u32::from_le_bytes(header[10..14].try_into().unwrap()));
        let dib_len = u64::from(u32::from_le_bytes(header[14..18].try_into().unwrap()));
        return dib_len >= 12 && (14 + dib_len..len).contains(&offset);
    }
    if header.len() >= 22 && header.starts_with(b"\0\0\x01\0") {
        let entries = u64::from(u16::from_le_bytes(header[4..6].try_into().unwrap()));
        let size = u64::from(u32::from_le_bytes(header[14..18].try_into().unwrap()));
        let offset = u64::from(u32::from_le_bytes(header[18..22].try_into().unwrap()));
        return entries > 0 && size > 0 && offset >= 6 + 16 * entries && offset + size <= len;
    }
    if header.len() >= 16 && matches!(&header[4..12], b"ftypavif" | b"ftypavis") {
        let size = u64::from(u32::from_be_bytes(header[..4].try_into().unwrap()));
        return (16..len).contains(&size);
    }
    false
}

/// Exercise validation and thumbnail generation together in service tests.
#[cfg(test)]
pub fn get_image_thumbnail_for_path(
    path: &str,
    thumbs_dir: &Path,
    max_dim: Option<u32>,
) -> Result<String, String> {
    let canonical = validate_local_image(path).map_err(ImageReadError::diagnostic_message)?;
    get_image_thumbnail_in(&canonical, thumbs_dir, max_dim)
        .map_err(ImageReadError::diagnostic_message)
}

/// Downsample `src_path` into `thumbs_dir` when either dimension exceeds
/// `max_dim` (clamped to `64..=1024`, default `320`). Returns `src_path`
/// verbatim for small images and formats preserved in their original form.
pub(crate) fn get_image_thumbnail_in(
    src_path: &Path,
    thumbs_dir: &Path,
    max_dim: Option<u32>,
) -> Result<String, ImageReadError> {
    let meta = std::fs::metadata(src_path).map_err(|e| ImageReadError::io("无法读取图片", e))?;
    if !meta.is_file() {
        return Err(ImageReadError::invalid(format!(
            "不是文件：{}",
            src_path.display()
        )));
    }
    let max_dim = max_dim
        .unwrap_or(DEFAULT_THUMBNAIL_MAX_DIM)
        .clamp(MIN_THUMBNAIL_MAX_DIM, MAX_THUMBNAIL_MAX_DIM);

    let reader = open_local_image(src_path)?;
    if matches!(
        reader.format(),
        Some(image::ImageFormat::Gif | image::ImageFormat::WebP)
    ) {
        return Ok(src_path.to_string_lossy().into_owned());
    }
    let (width, height) = match reader.into_dimensions() {
        Ok(dimensions) => dimensions,
        // Browser-native images without a thumbnail decoder use the original.
        Err(image::ImageError::Unsupported(_)) => {
            return Ok(src_path.to_string_lossy().into_owned())
        }
        Err(e) => {
            return Err(ImageReadError::codec(
                "IMAGE_DECODE_FAILED",
                "读取图片尺寸失败",
                e,
            ))
        }
    };
    if width <= max_dim && height <= max_dim {
        return Ok(src_path.to_string_lossy().into_owned());
    }

    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0u128, |d| d.as_nanos());
    let mut hasher = Sha256::new();
    hasher.update(src_path.to_string_lossy().as_bytes());
    hasher.update(b"|");
    hasher.update(mtime_nanos.to_le_bytes());
    hasher.update(meta.len().to_le_bytes());
    hasher.update(max_dim.to_le_bytes());
    hasher.update(b"|v2");
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }

    let cached_jpg = thumbs_dir.join(format!("{hex}.jpg"));
    // Distinct path aliases can share the same thumbnail key after validation.
    // Serialize generation for that key, not unrelated decodes.
    let lock = write_lock(&cached_jpg);
    let _guard = lock.lock();
    if cached_jpg.is_file() {
        return Ok(cached_jpg.to_string_lossy().into_owned());
    }
    let cached_png = thumbs_dir.join(format!("{hex}.png"));
    if cached_png.is_file() {
        return Ok(cached_png.to_string_lossy().into_owned());
    }

    std::fs::create_dir_all(thumbs_dir).map_err(|e| ImageReadError::io("创建缩略图目录失败", e))?;
    let mut decoder = open_local_image(src_path)?
        .into_decoder()
        .map_err(|e| ImageReadError::codec("IMAGE_DECODE_FAILED", "解码图片失败", e))?;
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = image::DynamicImage::from_decoder(decoder)
        .map_err(|e| ImageReadError::codec("IMAGE_DECODE_FAILED", "解码图片失败", e))?;
    img.apply_orientation(orientation);
    let thumb = img.thumbnail(max_dim, max_dim);
    let has_alpha = img.color().has_alpha();
    let dest = if has_alpha { cached_png } else { cached_jpg };
    let tmp_path = thumbs_dir.join(format!(".thumb-{}.tmp", uuid::Uuid::new_v4()));
    let tmp = PendingWrite(tmp_path.clone());
    {
        let f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| ImageReadError::io("写入缩略图失败", e))?;
        let mut writer = BufWriter::new(f);
        if has_alpha {
            thumb
                .write_to(&mut writer, image::ImageFormat::Png)
                .map_err(|e| {
                    ImageReadError::codec("IMAGE_ENCODE_FAILED", "编码 PNG 缩略图失败", e)
                })?;
        } else {
            let rgb = image::DynamicImage::ImageRgb8(thumb.to_rgb8());
            let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut writer, 82);
            rgb.write_with_encoder(encoder).map_err(|e| {
                ImageReadError::codec("IMAGE_ENCODE_FAILED", "编码 JPEG 缩略图失败", e)
            })?;
        }
        writer
            .flush()
            .map_err(|e| ImageReadError::io("刷新缩略图失败", e))?;
    }
    std::fs::rename(&tmp.0, &dest).map_err(|e| ImageReadError::io("保存缩略图失败", e))?;
    prune_thumbnail_cache(thumbs_dir, MAX_THUMBNAIL_CACHE_FILES);
    Ok(dest.to_string_lossy().into_owned())
}

fn prune_thumbnail_cache(thumbs_dir: &Path, max_files: usize) {
    let Ok(entries) = std::fs::read_dir(thumbs_dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter_map(|e| {
            let path = e.path();
            let name = e.file_name();
            if name.to_string_lossy().starts_with('.') {
                return None;
            }
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            Some((meta.modified().unwrap_or(UNIX_EPOCH), path))
        })
        .collect();
    if files.len() <= max_files {
        return;
    }
    files.sort_by_key(|(mtime, _)| *mtime);
    let excess = files.len() - max_files;
    for (_, path) in files.into_iter().take(excess) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {

    #[cfg(unix)]
    #[test]
    fn atomic_save_preserves_existing_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir();
        let path = dir.join("private");
        std::fs::write(&path, "base").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        write_text_checked(&path, "saved", Some("base")).unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(read_text(&path).unwrap(), "saved");
        std::fs::remove_dir_all(dir).unwrap();
    }
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ompws-files-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn concurrent_saves_own_their_bytes_and_leave_no_temps() {
        let dir = temp_dir();
        let path = dir.join("doc");
        let barrier = Arc::new(std::sync::Barrier::new(12));
        let threads: Vec<_> = (0..12)
            .map(|n| {
                let path = path.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    let body = n.to_string().repeat(64 * 1024);
                    write_text(&path, &body).unwrap();
                    body
                })
            })
            .collect();
        let bodies: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert!(bodies.contains(&read_text(&path).unwrap()));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_replace_does_not_land_or_leave_temp() {
        let dir = temp_dir();
        let path = dir.join("doc");
        write_text(&path, "original").unwrap();
        let result = write_text_impl(&path, "failed", None, || {
            std::fs::remove_file(&path).unwrap();
            std::fs::create_dir(&path).unwrap();
        });
        assert!(result.is_err());
        assert!(path.is_dir());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_saves_reject_stale_baselines_and_write_time_changes() {
        let dir = temp_dir();
        let path = dir.join("doc");
        write_text(&path, "base").unwrap();
        write_text_checked(&path, "first", Some("base")).unwrap();
        assert!(write_text_checked(&path, "stale", Some("base"))
            .unwrap_err()
            .starts_with("CONFLICT:"));
        assert!(write_text_impl(&path, "late", Some("first"), || {
            std::fs::write(&path, "external").unwrap();
        })
        .unwrap_err()
        .starts_with("CONFLICT:"));
        assert_eq!(read_text(&path).unwrap(), "external");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn concurrent_checked_saves_have_only_one_winner() {
        let dir = temp_dir();
        let path = dir.join("doc");
        write_text(&path, "base").unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let threads: Vec<_> = ["one", "two"]
            .into_iter()
            .map(|body| {
                let path = path.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    (body, write_text_checked(&path, body, Some("base")))
                })
            })
            .collect();
        let results: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(results.iter().filter(|(_, r)| r.is_ok()).count(), 1);
        let winner = results.iter().find(|(_, r)| r.is_ok()).unwrap().0;
        assert_eq!(read_text(&path).unwrap(), winner);
        assert!(results
            .iter()
            .filter_map(|(_, r)| r.as_ref().err())
            .all(|e| e.starts_with("CONFLICT:")));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn read_write_roundtrip_and_limits() {
        let dir = PathBuf::from(format!("/tmp/ompws-test-c/files-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("doc.md");
        write_text(&f, "# 标题\n").unwrap();
        assert_eq!(read_text(&f).unwrap(), "# 标题\n");
        write_text(&f, "v2").unwrap();
        assert_eq!(read_text(&f).unwrap(), "v2");
        assert!(
            std::fs::read_dir(&dir).unwrap().count() == 1,
            "no temp leftovers"
        );

        let big = dir.join("big.md");
        std::fs::File::create(&big)
            .unwrap()
            .set_len(MAX_BYTES + 1)
            .unwrap();
        assert!(read_text(&big).unwrap_err().contains("5 MB"));
        assert!(write_text(&f, &"x".repeat(MAX_BYTES as usize + 1)).is_err());
        std::fs::write(dir.join("bin"), [0xff, 0xfe, 0x00]).unwrap();
        assert!(read_text(&dir.join("bin")).is_err());
        assert!(resolve("relative/path.md").is_err());
        assert!(resolve("~/x.md").unwrap().is_absolute());
        assert!(write_text(&dir.join("missing/x.md"), "x").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn protected_dir_denied_but_normal_path_allowed() {
        let base = PathBuf::from(format!("/tmp/ompws-test-c/prot-{}", std::process::id()));
        let env = base.join("env");
        let other = base.join("other");
        std::fs::create_dir_all(&env).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(env.join(".master.key"), "k").unwrap();
        assert!(ensure_not_inside(&env.join(".master.key"), &env).is_err());
        assert!(ensure_not_inside(&env, &env).is_err());
        assert!(ensure_not_inside(&env.join("new.txt"), &env).is_err());
        assert!(ensure_not_inside(&other.join("../env/.master.key"), &env).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&env, other.join("link")).unwrap();
            assert!(ensure_not_inside(&other.join("link/.master.key"), &env).is_err());
        }
        assert!(ensure_not_inside(&other.join("doc.md"), &env).is_ok());
        assert!(ensure_not_inside(&base.join("env2/x"), &env).is_ok());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn validate_local_image_accepts_png_and_svg() {
        let dir = temp_dir();
        let png = dir.join("pixel.png");
        image::RgbImage::from_pixel(1, 1, image::Rgb([10, 20, 30]))
            .save(&png)
            .unwrap();
        let svg = dir.join("pixel.SVG");
        std::fs::write(
            &svg,
            r#"<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"#,
        )
        .unwrap();
        for path in [&png, &svg] {
            assert_eq!(
                validate_local_image(path.to_str().unwrap()).unwrap(),
                path.canonicalize().unwrap()
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn validate_local_image_rejects_non_images_and_protected_paths() {
        let dir = temp_dir();
        let text = dir.join("notes.png");
        std::fs::write(&text, "not an image").unwrap();
        assert!(validate_local_image(text.to_str().unwrap())
            .unwrap_err()
            .detail
            .starts_with("不支持的图片格式："));
        let protected = crate::paths::data_dir()
            .join("env")
            .join(format!("{}.png", uuid::Uuid::new_v4()));
        assert_eq!(
            validate_local_image(protected.to_str().unwrap())
                .unwrap_err()
                .detail,
            "该路径属于应用密钥库，禁止访问"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn image_thumbnail_keeps_gif_original_without_a_linked_decoder() {
        let dir = temp_dir();
        let gif = dir.join("pixel.gif");
        std::fs::write(
            &gif,
            b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02\x44\x01\x00\x3b",
        )
        .unwrap();
        let canonical = gif.canonicalize().unwrap();
        assert_eq!(
            validate_local_image(gif.to_str().unwrap()).unwrap(),
            canonical
        );
        let thumbs = dir.join("thumbnails");
        let output = get_image_thumbnail_for_path(gif.to_str().unwrap(), &thumbs, None).unwrap();
        assert_eq!(Path::new(&output), canonical.as_path());
        assert!(!thumbs.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn image_thumbnail_downsamples_large_png_and_keeps_small_png_verbatim() {
        let base = std::env::temp_dir().join(format!("ompws-thumb-{}", uuid::Uuid::new_v4()));
        let thumbs = base.join("thumbnails");
        std::fs::create_dir_all(&base).unwrap();

        let small_path = base.join("small.png");
        let small_img = image::RgbImage::from_pixel(120, 90, image::Rgb([10, 20, 30]));
        small_img.save(&small_path).unwrap();
        let small_out = get_image_thumbnail_in(&small_path, &thumbs, Some(320)).unwrap();
        assert_eq!(small_out, small_path.to_string_lossy());
        assert!(
            !thumbs.exists(),
            "small image should not allocate a cache dir"
        );

        let large_path = base.join("large.png");
        let large_img = image::RgbImage::from_pixel(1280, 640, image::Rgb([40, 120, 200]));
        large_img.save(&large_path).unwrap();
        let thumb_out = get_image_thumbnail_in(&large_path, &thumbs, Some(320)).unwrap();
        assert_ne!(thumb_out, large_path.to_string_lossy());
        assert!(Path::new(&thumb_out).is_file());
        let (tw, th) = image::image_dimensions(&thumb_out).unwrap();
        assert!(tw <= 320 && th <= 320, "expected <= 320, got {tw}x{th}");
        assert_eq!((tw, th), (320, 160));

        // Second call hits cache and returns the same path.
        let cached = get_image_thumbnail_in(&large_path, &thumbs, Some(320)).unwrap();
        assert_eq!(cached, thumb_out);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn image_thumbnail_does_not_serve_cached_copies_of_missing_sources() {
        let dir = temp_dir();
        let source = dir.join("source.png");
        let thumbs = dir.join("thumbnails");
        let path = source.to_str().unwrap();
        image::RgbImage::from_pixel(160, 80, image::Rgb([40, 120, 200]))
            .save(&source)
            .unwrap();
        let old = get_image_thumbnail_for_path(path, &thumbs, Some(64)).unwrap();
        std::fs::remove_file(&source).unwrap();
        assert!(Path::new(&old).is_file());
        // A historical reference must not silently render the cached copy.
        assert!(get_image_thumbnail_for_path(path, &thumbs, Some(64))
            .unwrap_err()
            .starts_with("IO_NOT_FOUND:"));

        std::fs::write(&source, b"\x89PNG\r\n\x1a\n").unwrap();
        assert!(get_image_thumbnail_for_path(path, &thumbs, Some(64))
            .unwrap_err()
            .starts_with("IMAGE_DECODE_FAILED:"));

        image::RgbImage::from_pixel(80, 160, image::Rgb([200, 120, 40]))
            .save(&source)
            .unwrap();
        let current = get_image_thumbnail_for_path(path, &thumbs, Some(64)).unwrap();
        assert_eq!(image::image_dimensions(current).unwrap(), (32, 64));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn image_thumbnail_parallel_requests_return_readable_variants() {
        let dir = temp_dir();
        let source = dir.join("source.png");
        let thumbs = dir.join("thumbnails");
        image::RgbaImage::from_pixel(240, 120, image::Rgba([40, 120, 200, 100]))
            .save(&source)
            .unwrap();
        let barrier = std::sync::Barrier::new(3);
        let outputs = std::thread::scope(|scope| {
            let jobs = [64, 64, 96].map(|size| {
                let (source, thumbs, barrier) = (&source, &thumbs, &barrier);
                scope.spawn(move || {
                    barrier.wait();
                    get_image_thumbnail_for_path(source.to_str().unwrap(), thumbs, Some(size))
                        .unwrap()
                })
            });
            jobs.map(|job| job.join().unwrap())
        });
        assert_eq!(outputs[0], outputs[1]);
        assert_eq!(image::image_dimensions(&outputs[0]).unwrap(), (64, 32));
        assert_eq!(image::image_dimensions(&outputs[2]).unwrap(), (96, 48));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn image_thumbnail_applies_exif_orientation() {
        let base = std::env::temp_dir().join(format!("ompws-thumb-{}", uuid::Uuid::new_v4()));
        let thumbs = base.join("thumbnails");
        std::fs::create_dir_all(&base).unwrap();
        let source = base.join("rotated.jpg");
        image::RgbImage::from_pixel(400, 200, image::Rgb([10, 20, 30]))
            .save(&source)
            .unwrap();
        let jpeg = std::fs::read(&source).unwrap();
        // APP1 contains a little-endian TIFF IFD with Orientation = 6 (90° clockwise).
        let exif = [
            0xff, 0xe1, 0x00, 0x22, b'E', b'x', b'i', b'f', 0, 0, b'I', b'I', 0x2a, 0, 8, 0, 0, 0,
            1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0,
        ];
        let mut oriented = Vec::with_capacity(jpeg.len() + exif.len());
        oriented.extend_from_slice(&jpeg[..2]);
        oriented.extend_from_slice(&exif);
        oriented.extend_from_slice(&jpeg[2..]);
        std::fs::write(&source, oriented).unwrap();

        let output = get_image_thumbnail_in(&source, &thumbs, Some(100)).unwrap();
        assert_ne!(output, source.to_string_lossy());
        let thumbnail = image::open(output).unwrap();
        assert_eq!((thumbnail.width(), thumbnail.height()), (50, 100));
        std::fs::remove_dir_all(base).unwrap();
    }
}
