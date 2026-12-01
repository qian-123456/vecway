//! [C] Pasteboard file paths (macOS) + pasted-bytes cache writes.
//! WKWebView `clipboardData` File objects carry no filesystem path, so a
//! Finder copy needs the real URLs read from NSPasteboard natively.

use base64::Engine as _;
use tauri::Manager as _;

/// JXA that resolves POSIX paths from the pasteboard: the legacy
/// `NSFilenamesPboardType` (what Finder writes on ⌘C) first, then per-item
/// `public.file-url` URLs (ForkLift/other apps). Prints a JSON array.
#[cfg(target_os = "macos")]
const PB_FILE_PATHS_JXA: &str = r#"ObjC.import("AppKit");
var out = [];
var pb = $.NSPasteboard.generalPasteboard;
var names = ObjC.deepUnwrap(pb.propertyListForType($("NSFilenamesPboardType")));
if (Array.isArray(names) && names.length) {
	out = names;
} else {
	var items = pb.pasteboardItems;
	if (items) {
		for (var i = 0; i < items.count; i++) {
			var it = items.objectAtIndex(i);
			var s = it.stringForType($("public.file-url"));
			if (s && s.js) {
				var url = $.NSURL.URLWithString($(s.js));
				if (url && url.isFileURL) {
					var p = url.path;
					if (p && p.js) out.push(p.js);
				}
			}
		}
	}
}
JSON.stringify(out)"#;

/// `clipboard_file_paths` — absolute POSIX paths of files on the macOS
/// pasteboard; `[]` when the clipboard holds none or the read fails.
#[tauri::command]
pub async fn clipboard_file_paths() -> Result<Vec<String>, String> {
    clipboard_file_paths_impl().await
}

#[cfg(target_os = "macos")]
async fn clipboard_file_paths_impl() -> Result<Vec<String>, String> {
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        tokio::process::Command::new("osascript")
            .args(["-l", "JavaScript", "-e", PB_FILE_PATHS_JXA])
            .output(),
    )
    .await
    .map_err(|_| "读取剪贴板文件路径超时".to_string())?
    .map_err(|e| format!("osascript 启动失败: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "osascript 失败 ({}): {}",
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    Ok(parse_clipboard_paths(&stdout))
}

#[cfg(target_os = "linux")]
async fn clipboard_file_paths_impl() -> Result<Vec<String>, String> {
    use std::time::Duration;
    let is_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
    let candidates: &[(&str, &[&str])] = if is_wayland {
        &[
            ("wl-paste", &["--no-newline", "--type", "text/uri-list"]),
            (
                "xclip",
                &["-selection", "clipboard", "-o", "-t", "text/uri-list"],
            ),
        ]
    } else {
        &[
            (
                "xclip",
                &["-selection", "clipboard", "-o", "-t", "text/uri-list"],
            ),
            ("wl-paste", &["--no-newline", "--type", "text/uri-list"]),
        ]
    };

    for (cmd, args) in candidates {
        let Ok(Ok(out)) = tokio::time::timeout(
            Duration::from_secs(5),
            tokio::process::Command::new(cmd).args(*args).output(),
        )
        .await
        else {
            continue;
        };
        if out.status.success() {
            let stdout = String::from_utf8_lossy(&out.stdout);
            return Ok(parse_uri_list(&stdout));
        }
    }
    Ok(Vec::new())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
async fn clipboard_file_paths_impl() -> Result<Vec<String>, String> {
    Ok(Vec::new())
}

/// JXA that replaces the pasteboard contents with a string item followed by
/// one `public.file-url` item per path. argv[0] is `{"text": str, "paths": [str]}`.
#[cfg(target_os = "macos")]
const PB_WRITE_JXA: &str = r#"ObjC.import("AppKit");
function run(argv) {
	var a = JSON.parse(argv[0]);
	var pb = $.NSPasteboard.generalPasteboard;
	pb.clearContents;
	var objs = [];
	if (a.text) objs.push($(a.text));
	a.paths.forEach(function (p) { objs.push($.NSURL.fileURLWithPath($(p))); });
	if (!pb.writeObjects($(objs))) throw new Error("writeObjects failed");
	return "ok";
}"#;

/// `clipboard_write_message` — put a message's text plus its image files on the
/// macOS pasteboard (text item + one file-URL item per image) so a paste
/// target takes whichever it understands.
#[tauri::command]
pub async fn clipboard_write_message(text: String, paths: Vec<String>) -> Result<(), String> {
    clipboard_write_message_impl(text, paths).await
}

#[cfg(target_os = "macos")]
async fn clipboard_write_message_impl(text: String, paths: Vec<String>) -> Result<(), String> {
    let payload = serde_json::json!({ "text": text, "paths": paths }).to_string();
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        tokio::process::Command::new("osascript")
            .args(["-l", "JavaScript", "-e", PB_WRITE_JXA, &payload])
            .output(),
    )
    .await
    .map_err(|_| "写入剪贴板超时".to_string())?
    .map_err(|e| format!("osascript 启动失败: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "写入剪贴板失败: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn guess_image_mime(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        _ => "image/png",
    }
}

#[cfg(target_os = "linux")]
async fn write_linux_clipboard_bytes(mime: &str, bytes: &[u8]) -> Result<(), String> {
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::io::AsyncWriteExt;

    let is_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
    let cmds: Vec<(&str, Vec<String>)> = if is_wayland {
        vec![
            ("wl-copy", vec!["--type".into(), mime.into()]),
            (
                "xclip",
                vec![
                    "-selection".into(),
                    "clipboard".into(),
                    "-t".into(),
                    mime.into(),
                    "-i".into(),
                ],
            ),
        ]
    } else {
        vec![
            (
                "xclip",
                vec![
                    "-selection".into(),
                    "clipboard".into(),
                    "-t".into(),
                    mime.into(),
                    "-i".into(),
                ],
            ),
            ("wl-copy", vec!["--type".into(), mime.into()]),
        ]
    };

    for (cmd, args) in cmds {
        let Ok(mut child) = tokio::process::Command::new(cmd)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
        else {
            continue;
        };
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(bytes).await;
            let _ = stdin.shutdown().await;
        }
        // wl-copy / xclip stay alive in background to serve clipboard requests;
        // wait briefly to catch immediate exit failures.
        match tokio::time::timeout(Duration::from_millis(400), child.wait()).await {
            Ok(Ok(status)) if status.success() => return Ok(()),
            Ok(Ok(_)) => continue,
            Ok(Err(_)) => continue,
            Err(_) => return Ok(()),
        }
    }
    Err(if is_wayland {
        "写入剪贴板失败：请先安装 wl-clipboard（wl-copy）".to_string()
    } else {
        "写入剪贴板失败：请先安装 xclip".to_string()
    })
}

#[cfg(target_os = "linux")]
async fn clipboard_write_message_impl(text: String, paths: Vec<String>) -> Result<(), String> {
    let existing: Vec<std::path::PathBuf> = paths
        .iter()
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_file())
        .collect();
    if let Some(first) = existing.first() {
        let bytes = tokio::fs::read(first)
            .await
            .map_err(|e| format!("读取图片失败: {e}"))?;
        let mime = guess_image_mime(first);
        return write_linux_clipboard_bytes(mime, &bytes).await;
    }
    if !text.is_empty() {
        return write_linux_clipboard_bytes("text/plain;charset=utf-8", text.as_bytes()).await;
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
async fn clipboard_write_message_impl(_text: String, _paths: Vec<String>) -> Result<(), String> {
    Err("当前系统不支持复制图片".to_string())
}

/// JXA that prints the plain text of pasteboard items that carry no
/// `public.file-url` (the text item `clipboard_write_message` writes next to
/// its files). A Finder copy keeps the filename text inside the file item, so
/// it yields nothing here and the filename is never pasted as text.
#[cfg(target_os = "macos")]
const PB_TEXT_BESIDE_FILES_JXA: &str = r#"ObjC.import("AppKit");
var out = "";
var items = $.NSPasteboard.generalPasteboard.pasteboardItems;
if (items) {
	for (var i = 0; i < items.count; i++) {
		var it = items.objectAtIndex(i);
		if (it.stringForType($("public.file-url")).js !== undefined) continue;
		var s = it.stringForType($("public.utf8-plain-text"));
		if (s.js !== undefined) out += s.js;
	}
}
out"#;

/// `clipboard_text_beside_files` — message text that travels with files on the
/// pasteboard; empty when there is none or the read fails.
#[tauri::command]
pub async fn clipboard_text_beside_files() -> Result<String, String> {
    clipboard_text_beside_files_impl().await
}

#[cfg(target_os = "macos")]
async fn clipboard_text_beside_files_impl() -> Result<String, String> {
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        tokio::process::Command::new("osascript")
            .args(["-l", "JavaScript", "-e", PB_TEXT_BESIDE_FILES_JXA])
            .output(),
    )
    .await
    .map_err(|_| "读取剪贴板文字超时".to_string())?
    .map_err(|e| format!("osascript 启动失败: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "读取剪贴板文字失败: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let s = String::from_utf8_lossy(&out.stdout);
    // osascript appends one trailing newline to the printed result.
    Ok(s.strip_suffix('\n').unwrap_or(&s).to_string())
}

#[cfg(not(target_os = "macos"))]
async fn clipboard_text_beside_files_impl() -> Result<String, String> {
    Ok(String::new())
}

/// Percent-decode a `file://` URI path into UTF-8 bytes.
#[cfg(any(target_os = "linux", test))]
fn percent_decode_path(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Parse an RFC 2483 `text/uri-list` payload into existing absolute POSIX paths.
#[cfg(any(target_os = "linux", test))]
fn parse_uri_list(raw: &str) -> Vec<String> {
    raw.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| {
            let rest = line
                .strip_prefix("file://localhost/")
                .map(|r| format!("/{r}"))
                .or_else(|| line.strip_prefix("file:///").map(|r| format!("/{r}")))?;
            let decoded = percent_decode_path(&rest);
            (decoded.starts_with('/') && std::path::Path::new(&decoded).exists()).then_some(decoded)
        })
        .collect()
}

/// Parse the JXA JSON output into absolute, existing paths.
/// Exported for tests; treats non-array/garbage output as "no files".
fn parse_clipboard_paths(stdout: &str) -> Vec<String> {
    let v: serde_json::Value = match serde_json::from_str(stdout.trim()) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let Some(arr) = v.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|s| s.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .filter(|s| s.starts_with('/'))
        .filter(|s| std::path::Path::new(s).exists())
        .map(|s| s.to_string())
        .collect()
}

/// Filename safe for a cache-dir write: basename only, control chars stripped,
/// length capped. Falls back to `pasted-file`.
fn sanitize_file_name(file_name: &str) -> String {
    let base = file_name.rsplit('/').next().unwrap_or(file_name);
    let base = base.rsplit('\\').next().unwrap_or(base);
    let clean: String = base
        .chars()
        .filter(|c| !c.is_control() && *c != '\0')
        .take(100)
        .collect();
    let trimmed = clean.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "pasted-file".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn save_clipboard_file_internal(
    cache_dir: &std::path::Path,
    base64_data: &str,
    file_name: Option<&str>,
) -> Result<String, String> {
    let clip_dir = cache_dir.join("ompws-clip-files");
    std::fs::create_dir_all(&clip_dir).map_err(|e| format!("创建剪贴板文件缓存目录失败：{e}"))?;

    let clean_b64 = if let Some(idx) = base64_data.find(',') {
        &base64_data[idx + 1..]
    } else {
        base64_data
    };
    let clean_b64: String = clean_b64.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&clean_b64)
        .map_err(|e| format!("Base64 解码失败：{e}"))?;

    let name = sanitize_file_name(file_name.unwrap_or("pasted-file"));
    let file_path = clip_dir.join(format!("{}-{name}", uuid::Uuid::new_v4()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file_path)
        .map_err(|e| format!("保存文件失败：{e}"))?;
    if let Err(e) = std::io::Write::write_all(&mut file, &bytes) {
        drop(file);
        let _ = std::fs::remove_file(&file_path);
        return Err(format!("保存文件失败：{e}"));
    }
    Ok(file_path.to_string_lossy().into_owned())
}

/// `save_clipboard_file` — persist pasted/dropped bytes that have no real
/// filesystem path (WKWebView File) under the app cache dir; returns the path
/// used as the 📎 attachment reference.
#[tauri::command]
pub async fn save_clipboard_file(
    app: tauri::AppHandle,
    base64_data: String,
    file_name: Option<String>,
) -> Result<String, String> {
    let cache_dir = app.path().app_cache_dir().unwrap_or_else(|_| {
        dirs::cache_dir()
            .map(|d| d.join("omp-workspace"))
            .unwrap_or_else(std::env::temp_dir)
    });
    tokio::task::spawn_blocking(move || {
        save_clipboard_file_internal(&cache_dir, &base64_data, file_name.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_clipboard_paths_filters_garbage() {
        assert_eq!(parse_clipboard_paths("[]"), Vec::<String>::new());
        assert_eq!(parse_clipboard_paths("not json"), Vec::<String>::new());
        assert_eq!(parse_clipboard_paths("{\"a\":1}"), Vec::<String>::new());
        // Relative/non-existent entries are dropped, absolute real ones kept.
        assert_eq!(
            parse_clipboard_paths("[\"relative/x.txt\", \"/definitely/missing-ompws-xyz\"]"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn sanitize_file_name_strips_path_and_controls() {
        assert_eq!(sanitize_file_name("报告.docx"), "报告.docx");
        assert_eq!(sanitize_file_name("/tmp/a/b.txt"), "b.txt");
        assert_eq!(sanitize_file_name("a\\b.txt"), "b.txt");
        assert_eq!(sanitize_file_name(".."), "pasted-file");
        assert_eq!(sanitize_file_name(""), "pasted-file");
        assert_eq!(sanitize_file_name("a\u{0}b.txt"), "ab.txt");
    }

    #[test]
    fn same_name_concurrent_attachments_retain_independent_bytes() {
        let dir = std::env::temp_dir().join(format!("ompws-clip-{}", uuid::Uuid::new_v4()));
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(16));
        let threads: Vec<_> = (0..16)
            .map(|n| {
                let dir = dir.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let bytes = format!("attachment-{n}").into_bytes();
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                    barrier.wait();
                    let path = save_clipboard_file_internal(&dir, &b64, Some("same.txt")).unwrap();
                    (path, bytes)
                })
            })
            .collect();
        let results: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        let paths: std::collections::HashSet<_> = results.iter().map(|(p, _)| p).collect();
        assert_eq!(paths.len(), results.len());
        for (path, bytes) in results {
            assert_eq!(std::fs::read(path).unwrap(), bytes);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn save_clipboard_file_roundtrip() {
        let dir = std::env::temp_dir().join(format!("ompws-clip-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let b64 = base64::engine::general_purpose::STANDARD.encode(b"hello");
        let p = save_clipboard_file_internal(&dir, &b64, Some("中 文.txt")).unwrap();
        assert!(p.contains("ompws-clip-files"));
        assert!(p.ends_with("-中 文.txt"));
        assert_eq!(std::fs::read(&p).unwrap(), b"hello");
        // data: URL prefix is tolerated like save_clipboard_image.
        let p2 = save_clipboard_file_internal(
            &dir,
            &format!("data:application/octet-stream;base64,{b64}"),
            None,
        )
        .unwrap();
        assert_eq!(std::fs::read(&p2).unwrap(), b"hello");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn parse_uri_list_decodes_utf8_and_filters_missing() {
        let dir = std::env::temp_dir().join(format!("ompws-uri-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("中文 file.txt");
        std::fs::write(&file, b"ok").unwrap();
        let encoded = format!(
            "# comment\nfile://{}/%E4%B8%AD%E6%96%87%20file.txt\nhttps://example.com/a\nfile:///definitely/missing-vecway-xyz\n",
            dir.to_string_lossy()
        );
        let parsed = parse_uri_list(&encoded);
        assert_eq!(parsed, vec![file.to_string_lossy().into_owned()]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
