use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use tauri::utils::mime_type::MimeType;
use tauri::Manager as _;

use super::files;

#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkFileKind {
    Video,
    Document,
    Editor,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FileKind {
    Mp4,
    Mov,
    Webm,
    Pdf,
    Zip,
    Text,
}

/// Grant Tauri's asset protocol access to the original file, not its directory.
#[tauri::command]
pub async fn prepare_video_preview(app: tauri::AppHandle, path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let (path, _) = validate(&path, LinkFileKind::Video)?;
        let path = path
            .into_os_string()
            .into_string()
            .map_err(|_| "The video path is not UTF-8")?;
        app.asset_protocol_scope()
            .allow_file(&path)
            .map_err(|e| e.to_string())?;
        Ok(path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_link_file(path: String, kind: LinkFileKind) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let (path, kind) = validate(&path, kind)?;
        open_external(&path, kind)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn open_regular_file(raw: &str) -> Result<(PathBuf, File, u64), String> {
    let path = fs::canonicalize(files::resolve(raw)?).map_err(|e| e.to_string())?;
    files::ensure_not_protected(&path)?;
    if !fs::symlink_metadata(&path)
        .map_err(|e| e.to_string())?
        .is_file()
    {
        return Err("The path does not name a regular file".into());
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        // Don't follow a replacement symlink or block on a replacement FIFO.
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(&path).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("The path does not name a regular file".into());
    }
    Ok((path, file, metadata.len()))
}

fn validate(raw: &str, kind: LinkFileKind) -> Result<(PathBuf, FileKind), String> {
    let (path, mut file, len) = open_regular_file(raw)?;
    let ext = path.extension().and_then(|ext| ext.to_str()).unwrap_or("");
    let expected = match kind {
        LinkFileKind::Video
            if ext.eq_ignore_ascii_case("mp4") || ext.eq_ignore_ascii_case("m4v") =>
        {
            FileKind::Mp4
        }
        LinkFileKind::Video if ext.eq_ignore_ascii_case("mov") => FileKind::Mov,
        LinkFileKind::Video if ext.eq_ignore_ascii_case("webm") => FileKind::Webm,
        LinkFileKind::Document if ext.eq_ignore_ascii_case("pdf") => FileKind::Pdf,
        LinkFileKind::Document if ext.eq_ignore_ascii_case("zip") => FileKind::Zip,
        LinkFileKind::Editor => FileKind::Text,
        _ => return Err("The file type is not supported for this action".into()),
    };
    if !matches_content(&mut file, len, expected).map_err(|e| e.to_string())? {
        return Err("The file contents do not match the requested type".into());
    }
    Ok((path, expected))
}

fn matches_content(file: &mut File, len: u64, kind: FileKind) -> io::Result<bool> {
    Ok(match kind {
        FileKind::Text => return is_text(file),
        FileKind::Mp4 | FileKind::Mov | FileKind::Webm => {
            // Match the prefix length Tauri uses to choose the asset MIME.
            let mut prefix = [0u8; 8192];
            let count = len.min(prefix.len() as u64) as usize;
            let head = &mut prefix[..count];
            file.read_exact(head)?;
            matches_video(head, len, kind)
        }
        FileKind::Pdf => {
            let mut header = [0u8; 9];
            if len < header.len() as u64 {
                return Ok(false);
            }
            file.read_exact(&mut header)?;
            if !matches!(
                &header,
                [
                    b'%',
                    b'P',
                    b'D',
                    b'F',
                    b'-',
                    b'1' | b'2',
                    b'.',
                    b'0'..=b'9',
                    b'\r' | b'\n'
                ]
            ) {
                return Ok(false);
            }
            let mut tail = [0u8; 1024];
            let end = &mut tail[..len.min(1024) as usize];
            file.seek(SeekFrom::End(-(end.len() as i64)))?;
            file.read_exact(end)?;
            end.trim_ascii_end().ends_with(b"%%EOF")
        }
        FileKind::Zip => {
            let mut signature = [0u8; 4];
            if len < signature.len() as u64 {
                return Ok(false);
            }
            file.read_exact(&mut signature)?;
            if !matches!(&signature, b"PK\x03\x04" | b"PK\x05\x06") {
                return Ok(false);
            }
            file.rewind()?;
            // Validate the central directory without extracting any entries.
            zip::ZipArchive::new(file).is_ok()
        }
    })
}

fn matches_video(head: &[u8], len: u64, kind: FileKind) -> bool {
    // Ignore Tauri's extension fallback here: require sniffed video MIME.
    let mime = MimeType::parse_with_fallback(head, "", MimeType::OctetStream);
    match (kind, mime.as_str()) {
        (FileKind::Mp4, "video/mp4" | "video/x-m4v") => {
            head.get(4..8) == Some(b"ftyp")
                && atom_size(head, len).is_some_and(|n| n >= 16 && n % 4 == 0)
        }
        (FileKind::Mov, "video/quicktime") => match head.get(4..8) {
            Some(b"ftyp") => atom_size(head, len).is_some_and(|n| n >= 16 && n % 4 == 0),
            Some(b"moov" | b"mdat") => atom_size(head, len).is_some(),
            Some(b"wide" | b"free" | b"skip") if atom_size(head, len) == Some(8) => {
                atom_size(&head[8..], len - 8).is_some()
            }
            _ => false,
        },
        (FileKind::Webm, "video/webm") => true,
        _ => false,
    }
}

fn atom_size(head: &[u8], len: u64) -> Option<u64> {
    let (size, minimum) = match u32::from_be_bytes(head.get(..4)?.try_into().ok()?) {
        0 => (len, 8),
        1 => (u64::from_be_bytes(head.get(8..16)?.try_into().ok()?), 16),
        n => (u64::from(n), 8),
    };
    (minimum..=len).contains(&size).then_some(size)
}

fn is_text(mut file: impl Read) -> io::Result<bool> {
    let mut buf = [0u8; 8192];
    let mut carry = 0;
    loop {
        let n = file.read(&mut buf[carry..])?;
        if n == 0 {
            return Ok(carry == 0);
        }
        let end = carry + n;
        let valid = match std::str::from_utf8(&buf[..end]) {
            Ok(_) => end,
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            Err(_) => return Ok(false),
        };
        if buf[..valid]
            .iter()
            .any(|&b| b.is_ascii_control() && !matches!(b, b'\t' | b'\r' | b'\n' | 0x0c))
        {
            return Ok(false);
        }
        buf.copy_within(valid..end, 0);
        carry = end - valid;
    }
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn ensure_non_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt as _;

    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.permissions().mode() & 0o111 != 0 {
        return Err("A regular non-executable file is required".into());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn default_document_app(path: &Path) -> Result<PathBuf, String> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSString, NSURL};

    let path = path.to_str().ok_or("The file path is not UTF-8")?;
    let app = objc2::rc::autoreleasepool(|_| {
        let document = NSURL::fileURLWithPath(&NSString::from_str(path));
        let app = NSWorkspace::sharedWorkspace().URLForApplicationToOpenURL(&document)?;
        Some(PathBuf::from(app.path()?.to_string()))
    })
    .ok_or("No default application is registered for this file")?;
    if !app.is_dir()
        || !app
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
    {
        return Err("The default handler is not an application bundle".into());
    }
    Ok(app)
}

#[cfg(target_os = "macos")]
fn open_external(path: &Path, kind: FileKind) -> Result<(), String> {
    // Resolve the user's default viewer, but pass the link as a document to
    // that specific app rather than letting `open` decide whether to execute it.
    let mut command = std::process::Command::new("/usr/bin/open");
    command.arg("-a");
    if kind == FileKind::Text {
        command.arg("/System/Applications/TextEdit.app");
    } else {
        ensure_non_executable(path)?;
        command.arg(default_document_app(path)?);
    }
    let output = command
        .arg("--")
        .arg(path)
        .output()
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        let message = String::from_utf8_lossy(&output.stderr);
        if message.trim().is_empty() {
            Err(format!("The system opener failed: {}", output.status))
        } else {
            Err(message.trim().to_owned())
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn open_external(_path: &Path, _kind: FileKind) -> Result<(), String> {
    Err("Opening chat link files in an external app is only supported on macOS".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let dir =
                std::env::temp_dir().join(format!("vecway-link-files-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }

        fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
            let path = self.0.join(name);
            fs::write(&path, bytes).unwrap();
            path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const MP4: &[u8] = b"\0\0\0\x18ftypisom\0\0\x02\0isommp41";

    #[test]
    fn returns_canonical_path_for_recognized_video_formats() {
        let tmp = TempDir::new();
        let mut webm = [0u8; 512];
        webm[..12].copy_from_slice(b"\x1a\x45\xdf\xa3\x87\x42\x82\x84webm");
        for (name, data, format) in [
            ("-capture.MP4", MP4, FileKind::Mp4),
            (
                "capture.m4v",
                b"\0\0\0\x18ftypM4V \0\0\0\0M4V mp42",
                FileKind::Mp4,
            ),
            (
                "capture.mov",
                b"\0\0\0\x14ftypqt  \0\0\x02\0qt  ",
                FileKind::Mov,
            ),
            ("capture.webm", &webm, FileKind::Webm),
        ] {
            let path = tmp.file(name, data);
            assert_eq!(
                validate(path.to_str().unwrap(), LinkFileKind::Video).unwrap(),
                (path.canonicalize().unwrap(), format)
            );
        }
    }

    #[test]
    fn refuses_disguised_video_and_non_files() {
        let tmp = TempDir::new();
        let fake = tmp.file("capture.mp4", b"#!/bin/sh\necho wrong\n");
        let wrong_ext = tmp.file("capture.mkv", MP4);
        let broken = tmp.file("broken.mp4", b"\0\0\0\x18ftypisom");
        let directory = tmp.0.join("directory.mp4");
        fs::create_dir(&directory).unwrap();
        for path in [
            &fake,
            &wrong_ext,
            &broken,
            &directory,
            &tmp.0.join("missing.mp4"),
        ] {
            assert!(
                validate(path.to_str().unwrap(), LinkFileKind::Video).is_err(),
                "{path:?}"
            );
        }
        for path in ["relative.mp4", "/bad\0path.mp4"] {
            assert!(validate(path, LinkFileKind::Video).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn executable_mode_is_rejected_even_for_a_valid_video() {
        use std::os::unix::fs::PermissionsExt as _;

        let tmp = TempDir::new();
        let path = tmp.file("executable.mp4", MP4);
        let (canonical, _) = validate(path.to_str().unwrap(), LinkFileKind::Video).unwrap();
        ensure_non_executable(&canonical).unwrap();
        fs::set_permissions(&canonical, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(ensure_non_executable(&canonical).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_fifo_even_with_video_extension() {
        use std::os::unix::ffi::OsStrExt as _;

        let tmp = TempDir::new();
        let path = tmp.0.join("pipe.mp4");
        let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
        assert!(validate(path.to_str().unwrap(), LinkFileKind::Video).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_is_authorized_only_as_its_verified_target() {
        use std::os::unix::fs::symlink;

        let tmp = TempDir::new();
        let alias = tmp.0.join("alias.mp4");
        let target = tmp.file("actual.mp4", MP4);
        symlink(&target, &alias).unwrap();
        assert_eq!(
            validate(alias.to_str().unwrap(), LinkFileKind::Video)
                .unwrap()
                .0,
            target.canonicalize().unwrap()
        );

        fs::remove_file(&alias).unwrap();
        symlink(tmp.file("script.sh", b"#!/bin/sh\n"), &alias).unwrap();
        assert!(validate(alias.to_str().unwrap(), LinkFileKind::Video).is_err());
    }

    #[test]
    fn documents_need_matching_pdf_or_zip_containers() {
        use std::io::{Cursor, Write as _};

        let tmp = TempDir::new();
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("contents.txt", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"test").unwrap();
        let bytes = zip.finish().unwrap().into_inner();
        for (path, expected) in [
            (
                tmp.file("ok.PDF", b"%PDF-1.7\n1 0 obj\nnull\nendobj\n%%EOF\r\n"),
                FileKind::Pdf,
            ),
            (tmp.file("ok.zip", &bytes), FileKind::Zip),
        ] {
            assert_eq!(
                validate(path.to_str().unwrap(), LinkFileKind::Document)
                    .unwrap()
                    .1,
                expected
            );
            assert!(validate(path.to_str().unwrap(), LinkFileKind::Video).is_err());
        }
        for path in [
            tmp.file("truncated.pdf", b"%PDF-1.7\nnot a document"),
            tmp.file("bad.zip", b"PK\x03\x04unfinished"),
            tmp.file("wrong.pdf", &bytes),
            tmp.file("plain.txt", b"%PDF-1.7\n%%EOF\n"),
        ] {
            assert!(validate(path.to_str().unwrap(), LinkFileKind::Document).is_err());
        }
        let mut prefixed = b"#!/bin/sh\n".to_vec();
        prefixed.extend_from_slice(&bytes);
        let sfx = tmp.file("self-extracting.zip", &prefixed);
        assert!(validate(sfx.to_str().unwrap(), LinkFileKind::Document).is_err());
    }

    #[test]
    fn editor_accepts_utf8_code_but_refuses_binary_content_after_the_first_read() {
        let tmp = TempDir::new();
        let mut bytes = b"#!/bin/sh\n#".to_vec();
        bytes.resize(8191, b' ');
        bytes.extend_from_slice("示例\n".as_bytes());
        let path = tmp.file("script.sh", &bytes);
        assert_eq!(
            validate(path.to_str().unwrap(), LinkFileKind::Editor)
                .unwrap()
                .1,
            FileKind::Text
        );
        for invalid in [&b"\0"[..], &b"\xff"[..], &b"\xe2\x98"[..]] {
            bytes.extend_from_slice(invalid);
            fs::write(&path, &bytes).unwrap();
            assert!(validate(path.to_str().unwrap(), LinkFileKind::Editor).is_err());
            bytes.truncate(bytes.len() - invalid.len());
        }
    }
}
