//! Export a new Markdown file and, when needed, its sibling image directory.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use crate::contracts::BacklogExportAsset;
use crate::services::files;

static IMAGE_PLACEHOLDER: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"__VECWAY_ASSET_[a-f0-9-]+_[0-9]+__").unwrap());

fn ensure_md_extension(path: PathBuf) -> PathBuf {
    let is_md = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"));
    if is_md {
        return path;
    }
    let mut os = path.into_os_string();
    os.push(".md");
    PathBuf::from(os)
}

fn occupied(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// Roll back only entries owned by this attempt, never an existing destination.
#[derive(Default)]
struct ExportOutput {
    files: Vec<PathBuf>,
    dirs: Vec<PathBuf>,
    keep: bool,
}

impl ExportOutput {
    fn create_parents(&mut self, path: &Path) -> io::Result<()> {
        match fs::metadata(path) {
            Ok(m) if m.is_dir() => return Ok(()),
            Ok(_) => return Err(io::Error::other(format!("不是目录：{}", path.display()))),
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        if let Some(parent) = path.parent() {
            self.create_parents(parent)?;
        }
        match self.create_dir(path) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists && path.is_dir() => Ok(()),
            result => result,
        }
    }

    fn create_dir(&mut self, path: &Path) -> io::Result<()> {
        fs::create_dir(path)?;
        self.dirs.push(path.to_path_buf());
        Ok(())
    }

    fn create_file(&mut self, path: &Path) -> io::Result<File> {
        let file = OpenOptions::new().write(true).create_new(true).open(path)?;
        self.files.push(path.to_path_buf());
        Ok(file)
    }
}

impl Drop for ExportOutput {
    fn drop(&mut self) {
        if !self.keep {
            for path in self.files.iter().rev() {
                let _ = fs::remove_file(path);
            }
            for path in self.dirs.iter().rev() {
                let _ = fs::remove_dir(path);
            }
        }
    }
}

fn markdown_link_target(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    let raw = raw.replace('\\', "/");
    let wrap = raw
        .chars()
        .any(|c| c.is_whitespace() || c == '(' || c == ')');
    let mut target = String::with_capacity(raw.len() + if wrap { 2 } else { 0 });
    if wrap {
        target.push('<');
    }
    for c in raw.chars() {
        if matches!(c, '%' | '#' | '?' | '<' | '>' | '&' | '\\') || c.is_ascii_control() {
            use std::fmt::Write as _;
            let _ = write!(target, "%{:02X}", c as u32);
        } else {
            target.push(c);
        }
    }
    if wrap {
        target.push('>');
    }
    target
}

fn bundle_images(
    assets: &[BacklogExportAsset],
    content: &str,
    dir: &Path,
    output: &mut ExportOutput,
) -> Result<String, String> {
    let mut links = HashMap::with_capacity(assets.len());
    for (index, asset) in assets.iter().enumerate() {
        let src = files::resolve(&asset.source_path)?;
        files::ensure_not_protected(&src)?;
        if !src.is_file() {
            return Err(format!("找不到源图片：{}", src.display()));
        }
        let mut name = format!("image-{}", index + 1);
        if let Some(ext) = src.extension().and_then(|ext| ext.to_str()) {
            if ext.len() <= 32 && ext.bytes().all(|c| c.is_ascii_alphanumeric()) {
                name.push('.');
                name.push_str(ext);
            }
        }
        let dest = dir.join(name);
        let mut source =
            File::open(&src).map_err(|e| format!("打开源图片失败（{}）：{e}", src.display()))?;
        let mut copy = output
            .create_file(&dest)
            .map_err(|e| format!("创建附件图片失败：{e}"))?;
        io::copy(&mut source, &mut copy).map_err(|e| format!("复制附件图片失败：{e}"))?;
        links.insert(asset.placeholder.as_str(), markdown_link_target(&dest));
    }

    let mut markdown = String::with_capacity(content.len());
    let mut previous_end = 0;
    for matched in IMAGE_PLACEHOLDER.find_iter(content) {
        if let Some(target) = links.get(matched.as_str()) {
            markdown.push_str(&content[previous_end..matched.start()]);
            markdown.push_str(target);
            previous_end = matched.end();
        }
    }
    markdown.push_str(&content[previous_end..]);
    Ok(markdown)
}

/// Always create a new export. Existing Markdown files and asset directories both reserve a stem.
pub fn export_markdown(
    path: &str,
    content: &str,
    assets: &[BacklogExportAsset],
) -> Result<String, String> {
    if content.len() as u64 > files::MAX_BYTES {
        return Err("内容超过 5 MB，拒绝保存".into());
    }
    let resolved = ensure_md_extension(files::resolve(path)?);
    let parent = resolved.parent().ok_or("无效的导出路径")?;
    files::ensure_not_protected(parent)?;
    files::ensure_not_protected(&resolved)?;
    let stem = resolved
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("无效的导出文件名")?;
    let ext = resolved
        .extension()
        .and_then(|s| s.to_str())
        .ok_or("无效的导出文件名")?;

    let mut parents = ExportOutput::default();
    parents
        .create_parents(parent)
        .map_err(|e| format!("创建导出目录失败：{e}"))?;
    for n in 1..1000 {
        let candidate_stem = if n == 1 {
            stem.to_owned()
        } else {
            format!("{stem}-{n}")
        };
        let final_path = parent.join(format!("{candidate_stem}.{ext}"));
        let asset_dir = parent.join(format!("{candidate_stem}.assets"));
        if occupied(&asset_dir).map_err(|e| format!("检查导出路径失败：{e}"))? {
            continue;
        }
        files::ensure_not_protected(&final_path)?;
        let mut output = ExportOutput::default();
        let mut file = match output.create_file(&final_path) {
            Ok(file) => file,
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("创建 Markdown 文件失败：{e}")),
        };
        let bundled;
        let markdown = if assets.is_empty() {
            content
        } else {
            files::ensure_not_protected(&asset_dir)?;
            match output.create_dir(&asset_dir) {
                Ok(()) => {}
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(format!("创建附件目录失败：{e}")),
            }
            bundled = bundle_images(assets, content, &asset_dir, &mut output)?;
            if bundled.len() as u64 > files::MAX_BYTES {
                return Err("内容超过 5 MB，拒绝保存".into());
            }
            bundled.as_str()
        };
        file.write_all(markdown.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|e| format!("写入 Markdown 文件失败：{e}"))?;
        output.keep = true;
        parents.keep = true;
        return Ok(final_path.to_string_lossy().into_owned());
    }
    Err("导出目录下同名文件过多，请手动指定文件名".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("vecway-export-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn asset(path: &Path, index: usize) -> BacklogExportAsset {
        BacklogExportAsset {
            source_path: path.to_str().unwrap().into(),
            placeholder: format!("__VECWAY_ASSET_a_{index}__"),
        }
    }

    #[test]
    fn direct_export_creates_missing_dir_and_avoids_overwrite() {
        let root = TempDir::new();
        let nested = root.0.join("nested").join("ideas.md");
        let first = export_markdown(nested.to_str().unwrap(), "# First", &[]).unwrap();
        let second = export_markdown(nested.to_str().unwrap(), "# Second", &[]).unwrap();
        assert_eq!(Path::new(&first), nested.as_path());
        assert!(second.ends_with("ideas-2.md"));
        assert_eq!(fs::read_to_string(&first).unwrap(), "# First");
        assert_eq!(fs::read_to_string(&second).unwrap(), "# Second");
        assert_eq!(fs::read_dir(nested.parent().unwrap()).unwrap().count(), 2);
    }

    #[test]
    fn bundles_original_bytes_with_distinct_absolute_links_under_the_actual_export_stem() {
        let root = TempDir::new();
        let a = root.0.join("source A");
        let b = root.0.join("source B");
        let out = root.0.join("out with space");
        for dir in [&a, &b, &out] {
            fs::create_dir(dir).unwrap();
        }
        let a = a.join("shot.png");
        let b = b.join("shot.png");
        fs::write(&a, b"original A").unwrap();
        fs::write(&b, b"original B").unwrap();
        let occupied = out.join("ideas (#1).md");
        fs::write(&occupied, "existing").unwrap();
        let existing_assets = out.join("ideas (#1)-2.assets");
        fs::create_dir(&existing_assets).unwrap();
        fs::write(existing_assets.join("image-1.png"), b"existing image").unwrap();

        let content = "before ![A](__VECWAY_ASSET_a_1__) between ![B](__VECWAY_ASSET_a_2__) after ![A](__VECWAY_ASSET_a_1__)";
        let saved = export_markdown(
            occupied.to_str().unwrap(),
            content,
            &[asset(&a, 1), asset(&b, 2)],
        )
        .unwrap();
        assert_eq!(PathBuf::from(&saved), out.join("ideas (#1)-3.md"));
        let dir = out.join("ideas (#1)-3.assets");
        assert_eq!(fs::read(dir.join("image-1.png")).unwrap(), b"original A");
        assert_eq!(fs::read(dir.join("image-2.png")).unwrap(), b"original B");
        assert_eq!(fs::read_to_string(&occupied).unwrap(), "existing");
        assert_eq!(
            fs::read(existing_assets.join("image-1.png")).unwrap(),
            b"existing image"
        );
        let path = out.join("ideas (%231)-3.assets");
        assert_eq!(fs::read_to_string(&saved).unwrap(), format!(
            "before ![A](<{}/image-1.png>) between ![B](<{}/image-2.png>) after ![A](<{}/image-1.png>)",
            path.display(), path.display(), path.display(),
        ));
    }

    #[test]
    fn missing_image_rolls_back_copied_images_and_new_directories() {
        let root = TempDir::new();
        let src = root.0.join("original.png");
        let out = root.0.join("new").join("nested").join("ideas.md");
        fs::write(&src, b"keep original").unwrap();
        let error = export_markdown(
            out.to_str().unwrap(),
            "![A](__VECWAY_ASSET_a_1__) ![B](__VECWAY_ASSET_a_2__)",
            &[asset(&src, 1), asset(&root.0.join("missing.png"), 2)],
        )
        .unwrap_err();
        assert!(error.contains("missing.png"));
        assert!(!root.0.join("new").exists());
        assert_eq!(fs::read(&src).unwrap(), b"keep original");
    }

    #[test]
    fn rejects_relative_export_path() {
        let err = export_markdown("relative/ideas.md", "hi", &[]).unwrap_err();
        assert!(err.contains("绝对路径"));
    }
}
