//! Safe Markdown export for backlog items, with optional sibling image asset bundling.

use std::path::{Path, PathBuf};

use crate::contracts::{BacklogExportAsset, BacklogExportResult};
use crate::services::files;

fn sanitize_asset_name(raw: &str, fallback_index: usize) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control() && *c != '\0')
        .take(120)
        .collect::<String>();
    let trimmed = base.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        format!("image-{fallback_index}.png")
    } else {
        trimmed.to_string()
    }
}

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

/// Choose a non-colliding sibling path when `overwrite` is false (`foo.md` -> `foo-2.md` -> ...).
fn pick_target_path(desired: &Path, overwrite: bool) -> Result<PathBuf, String> {
    if overwrite || !desired.exists() {
        return Ok(desired.to_path_buf());
    }
    let parent = desired
        .parent()
        .ok_or_else(|| "无效的导出路径".to_string())?;
    let stem = desired
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("ideas");
    let ext = desired
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty())
        .unwrap_or("md");
    for n in 2..1000 {
        let candidate = parent.join(format!("{stem}-{n}.{ext}"));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err("导出目录下同名文件过多，请手动指定文件名".to_string())
}

fn markdown_link_target(raw: &str) -> String {
    if raw.contains(' ') || raw.contains('(') || raw.contains(')') {
        format!("<{raw}>")
    } else {
        raw.to_string()
    }
}

/// Export Markdown content (and optional bundled image assets) to `path`.
pub fn export_markdown(
    path: &str,
    content: &str,
    overwrite: bool,
    assets: &[BacklogExportAsset],
) -> Result<BacklogExportResult, String> {
    let resolved = ensure_md_extension(files::resolve(path.trim())?);
    files::ensure_not_protected(&resolved)?;

    let parent = resolved
        .parent()
        .ok_or_else(|| "无效的导出路径".to_string())?;
    files::ensure_not_protected(parent)?;
    std::fs::create_dir_all(parent).map_err(|e| format!("创建导出目录失败：{e}"))?;

    let final_path = pick_target_path(&resolved, overwrite)?;
    files::ensure_not_protected(&final_path)?;

    let mut final_content = content.to_string();
    let mut copied_images = 0usize;
    let mut missing_images = 0usize;

    if !assets.is_empty() {
        let stem = final_path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("ideas");
        let asset_dir_name = format!("{stem}-assets");
        let asset_dir = parent.join(&asset_dir_name);
        files::ensure_not_protected(&asset_dir)?;

        let mut dir_created = false;
        for (idx, asset) in assets.iter().enumerate() {
            let src = match files::resolve(asset.source_path.trim()) {
                Ok(p) => p,
                Err(_) => {
                    missing_images += 1;
                    final_content = final_content.replace(
                        &asset.placeholder,
                        &markdown_link_target(&asset.source_path),
                    );
                    continue;
                }
            };
            if files::ensure_not_protected(&src).is_err() || !src.is_file() {
                missing_images += 1;
                final_content = final_content.replace(
                    &asset.placeholder,
                    &markdown_link_target(&asset.source_path),
                );
                continue;
            }
            if !dir_created {
                std::fs::create_dir_all(&asset_dir)
                    .map_err(|e| format!("创建附件目录失败：{e}"))?;
                dir_created = true;
            }
            let safe_name = sanitize_asset_name(&asset.file_name, idx + 1);
            let dest = asset_dir.join(&safe_name);
            files::ensure_not_protected(&dest)?;
            std::fs::copy(&src, &dest).map_err(|e| format!("复制附件图片失败：{e}"))?;
            copied_images += 1;
            let rel = format!("./{asset_dir_name}/{safe_name}");
            final_content = final_content.replace(&asset.placeholder, &markdown_link_target(&rel));
        }
    }

    files::write_text(&final_path, &final_content)?;

    Ok(BacklogExportResult {
        path: final_path.to_string_lossy().into_owned(),
        copied_images,
        missing_images,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ompws-export-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn direct_export_creates_missing_dir_and_avoids_overwrite() {
        let root = temp_dir();
        let nested = root.join("nested").join("vecway-ideas-2026-12-03.md");
        let first = export_markdown(nested.to_str().unwrap(), "# First", false, &[]).unwrap();
        assert_eq!(PathBuf::from(&first.path), nested);
        assert_eq!(std::fs::read_to_string(&first.path).unwrap(), "# First");

        let second = export_markdown(nested.to_str().unwrap(), "# Second", false, &[]).unwrap();
        assert!(second.path.ends_with("vecway-ideas-2026-12-03-2.md"));
        assert_eq!(std::fs::read_to_string(&nested).unwrap(), "# First");
        assert_eq!(std::fs::read_to_string(&second.path).unwrap(), "# Second");

        let replaced = export_markdown(nested.to_str().unwrap(), "# Replaced", true, &[]).unwrap();
        assert_eq!(PathBuf::from(&replaced.path), nested);
        assert_eq!(std::fs::read_to_string(&nested).unwrap(), "# Replaced");

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bundle_export_copies_assets_under_matching_stem_and_handles_missing() {
        let root = temp_dir();
        let img = root.join("shot.png");
        std::fs::write(&img, b"fake-png-bytes").unwrap();

        let target = root.join("out").join("ideas.md");
        // Occupy ideas.md so overwrite=false picks ideas-2.md and ideas-2-assets/
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, "existing").unwrap();

        let content = "![图片 #1](__ASSET_1__)\n![图片 #2](__ASSET_2__)";
        let assets = vec![
            BacklogExportAsset {
                placeholder: "__ASSET_1__".into(),
                source_path: img.to_string_lossy().into_owned(),
                file_name: "../../1-shot.png".into(),
            },
            BacklogExportAsset {
                placeholder: "__ASSET_2__".into(),
                source_path: root.join("missing.png").to_string_lossy().into_owned(),
                file_name: "2-missing.png".into(),
            },
        ];

        let res = export_markdown(target.to_str().unwrap(), content, false, &assets).unwrap();
        assert!(res.path.ends_with("ideas-2.md"));
        assert_eq!(res.copied_images, 1);
        assert_eq!(res.missing_images, 1);

        let copied = root.join("out").join("ideas-2-assets").join("1-shot.png");
        assert_eq!(std::fs::read(&copied).unwrap(), b"fake-png-bytes");

        let written = std::fs::read_to_string(&res.path).unwrap();
        assert!(written.contains("![图片 #1](./ideas-2-assets/1-shot.png)"));
        assert!(written.contains("missing.png"));

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_relative_export_path() {
        let err = export_markdown("relative/ideas.md", "hi", true, &[]).unwrap_err();
        assert!(err.contains("绝对路径"));
    }
}
