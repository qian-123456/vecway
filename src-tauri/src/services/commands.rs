//! [C] Tauri commands: services + text file IO (docs/ARCHITECTURE.md §7).

use base64::Engine as _;
use tauri::Manager as _;

use super::files;
use crate::contracts::{DirEntry, PathCheck, ServiceInfo};
pub use crate::contracts::{PerfBreakdown, ProcessMemoryInfo};
use crate::state::AppState;
#[tauri::command]
pub async fn services_list(
    _state: tauri::State<'_, AppState>,
    all: bool,
) -> Result<Vec<ServiceInfo>, String> {
    Ok(crate::services::list(all).await)
}

#[tauri::command]
pub async fn services_stop(_state: tauri::State<'_, AppState>, pid: u32) -> Result<(), String> {
    crate::services::stop(pid).await
}

/// For the md editor; must reject paths > 5 MB.
#[tauri::command]
pub async fn read_text_file(
    _state: tauri::State<'_, AppState>,
    path: String,
) -> Result<String, String> {
    let p = files::resolve(&path)?;
    files::ensure_not_protected(&p)?;
    tokio::task::spawn_blocking(move || files::read_text(&p))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn write_text_file(
    _state: tauri::State<'_, AppState>,
    path: String,
    content: String,
    expected_content: Option<String>,
) -> Result<(), String> {
    let p = files::resolve(&path)?;
    files::ensure_not_protected(&p)?;
    tokio::task::spawn_blocking(move || match expected_content.as_deref() {
        Some(expected) => files::write_text_checked(&p, &content, Some(expected)),
        None => files::write_text(&p, &content),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fs_read_dir(
    _state: tauri::State<'_, AppState>,
    path: String,
) -> Result<Vec<DirEntry>, String> {
    let p = files::resolve(&path)?;
    files::ensure_not_protected(&p)?;
    tokio::task::spawn_blocking(move || {
        let entries = match std::fs::read_dir(&p) {
            Ok(e) => e,
            Err(e) => return Err(format!("读取目录失败: {e}")),
        };
        let mut list: Vec<DirEntry> = Vec::new();
        for entry in entries.flatten() {
            let file_name = entry.file_name().to_string_lossy().into_owned();
            // Skip noisy macOS metadata
            if file_name == ".DS_Store" || file_name == "Thumbs.db" {
                continue;
            }
            let child_path = entry.path();
            let is_symlink = entry.file_type().map(|ft| ft.is_symlink()).unwrap_or(false);
            let md = entry
                .metadata()
                .or_else(|_| std::fs::symlink_metadata(&child_path));
            let (is_dir, size, readonly) = match md {
                Ok(m) => (m.is_dir(), m.len(), m.permissions().readonly()),
                Err(_) => (false, 0, false),
            };
            list.push(DirEntry {
                name: file_name,
                path: child_path.to_string_lossy().into_owned(),
                is_dir,
                is_symlink,
                size,
                readonly,
            });
        }
        // Sort: directories first, then case-insensitive alphabetical
        list.sort_by(|a, b| match (a.is_dir, b.is_dir) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
        });
        Ok(list)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn is_known_image_ext(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "avif" | "ico" | "svg"
    )
}

/// Detect image format from magic bytes for extensionless cache files (e.g. OMP
/// blob cache). Reads at most 12 bytes.
fn sniff_image_ext(path: &std::path::Path) -> Option<&'static str> {
    use std::io::Read;
    let mut f = std::fs::File::open(path).ok()?;
    let mut buf = [0u8; 12];
    let n = f.read(&mut buf).ok()?;
    let b = &buf[..n];
    if b.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("png")
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if b.starts_with(b"GIF8") {
        Some("gif")
    } else if b.len() >= 12 && b.starts_with(b"RIFF") && &b[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

pub fn validate_path_internal(path: &str) -> PathCheck {
    let p = if let Some(rest) = path.strip_prefix("~/") {
        dirs::home_dir()
            .map(|h| h.join(rest))
            .unwrap_or_else(|| std::path::PathBuf::from(path))
    } else if path == "~" {
        dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from(path))
    } else {
        std::path::PathBuf::from(path)
    };
    match std::fs::metadata(&p) {
        Ok(m) => {
            let is_image = if m.is_file() {
                match p.extension().and_then(|e| e.to_str()) {
                    Some(ext) if !ext.is_empty() => is_known_image_ext(ext),
                    _ => sniff_image_ext(&p).is_some(),
                }
            } else {
                false
            };
            PathCheck {
                exists: true,
                is_dir: m.is_dir(),
                size: if m.is_file() { m.len() } else { 0 },
                is_image,
            }
        }
        Err(_) => PathCheck {
            exists: false,
            is_dir: false,
            size: 0,
            is_image: false,
        },
    }
}

/// Decode a raw or `data:`-prefixed base64 image payload.
/// Fast-paths clean ASCII payloads with zero intermediate allocation.
fn decode_base64_image(raw: &str) -> Result<Vec<u8>, String> {
    let payload = match raw.find(',') {
        Some(idx) => &raw[idx + 1..],
        None => raw,
    };
    let decoded = if payload.is_ascii() {
        if !payload.as_bytes().iter().any(u8::is_ascii_whitespace) {
            base64::engine::general_purpose::STANDARD.decode(payload.as_bytes())
        } else {
            let mut stripped = Vec::with_capacity(payload.len());
            stripped.extend(
                payload
                    .as_bytes()
                    .iter()
                    .copied()
                    .filter(|b| !b.is_ascii_whitespace()),
            );
            base64::engine::general_purpose::STANDARD.decode(&stripped)
        }
    } else {
        let mut stripped = String::with_capacity(payload.len());
        stripped.extend(payload.chars().filter(|c| !c.is_whitespace()));
        base64::engine::general_purpose::STANDARD.decode(stripped.as_bytes())
    };
    decoded.map_err(|e| format!("Base64 解码失败：{e}"))
}

/// Write a pasted image into `images_dir` (`paths::images_dir()`, durable).
pub fn save_clipboard_image_internal(
    images_dir: &std::path::Path,
    base64_png: &str,
) -> Result<String, String> {
    std::fs::create_dir_all(images_dir).map_err(|e| format!("创建图片目录失败：{e}"))?;

    let bytes = decode_base64_image(base64_png)?;

    let file_path = images_dir.join(format!("{}.png", uuid::Uuid::new_v4()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file_path)
        .map_err(|e| format!("保存图片失败：{e}"))?;
    if let Err(e) = std::io::Write::write_all(&mut file, &bytes) {
        drop(file);
        let _ = std::fs::remove_file(&file_path);
        return Err(format!("保存图片失败：{e}"));
    }

    Ok(file_path.to_string_lossy().into_owned())
}

/// Copy an existing image file into the durable images dir so its thumbnail
/// loads and the file outlives the source (Finder temp screenshots, files
/// outside the asset scope). Returns the copy's path; an image already inside
/// `images_dir` or the legacy `<cache>/ompws-clip` dir is returned as is.
pub fn import_image_file_internal(
    cache_dir: &std::path::Path,
    images_dir: &std::path::Path,
    src: &str,
) -> Result<String, String> {
    let src_path = std::path::Path::new(src);
    let meta = match std::fs::metadata(src_path) {
        Ok(m) => m,
        Err(e) => {
            if let Some(migrated) = crate::paths::resolve_migrated_image_in(src, images_dir) {
                return Ok(migrated.to_string_lossy().into_owned());
            }
            return Err(format!("读取图片失败：{e}"));
        }
    };
    if !meta.is_file() {
        return Err(format!("不是文件：{src}"));
    }
    let legacy_dir = cache_dir.join("ompws-clip");
    if src_path.parent() == Some(images_dir) || src_path.parent() == Some(legacy_dir.as_path()) {
        return Ok(src.to_string());
    }
    let clip_dir = images_dir;
    std::fs::create_dir_all(clip_dir).map_err(|e| format!("创建图片目录失败：{e}"))?;
    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| sniff_image_ext(src_path).unwrap_or("png").to_string());
    let dest = clip_dir.join(format!("{}.{ext}", uuid::Uuid::new_v4()));
    let mut source = std::fs::File::open(src_path).map_err(|e| format!("读取图片失败：{e}"))?;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&dest)
        .map_err(|e| format!("复制图片失败：{e}"))?;
    if let Err(e) = std::io::copy(&mut source, &mut file) {
        drop(file);
        let _ = std::fs::remove_file(&dest);
        return Err(format!("复制图片失败：{e}"));
    }
    Ok(dest.to_string_lossy().into_owned())
}

/// Decode a base64 (optionally `data:`-prefixed) PNG and write it to a
/// caller-chosen absolute `.png` path. Parent dirs are never created.
pub fn save_share_image_internal(base64_png: &str, path: &str) -> Result<(), String> {
    let file_path = std::path::Path::new(path);
    if !file_path.is_absolute() {
        return Err(format!("需要绝对路径：{path}"));
    }
    let is_png = file_path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("png"));
    if !is_png {
        return Err(format!("仅支持 .png 文件：{path}"));
    }

    let bytes = decode_base64_image(base64_png)?;
    std::fs::write(file_path, bytes).map_err(|e| format!("保存图片失败：{e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn validate_path(path: String) -> Result<PathCheck, String> {
    Ok(validate_path_internal(&path))
}

#[tauri::command]
pub async fn save_clipboard_image(base64_png: String) -> Result<String, String> {
    let images_dir = crate::paths::images_dir();
    tokio::task::spawn_blocking(move || save_clipboard_image_internal(&images_dir, &base64_png))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn import_image_file(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let cache_dir = app.path().app_cache_dir().unwrap_or_else(|_| {
        dirs::cache_dir()
            .map(|d| d.join("omp-workspace"))
            .unwrap_or_else(std::env::temp_dir)
    });
    let images_dir = crate::paths::images_dir();
    tokio::task::spawn_blocking(move || import_image_file_internal(&cache_dir, &images_dir, &path))
        .await
        .map_err(|e| e.to_string())?
}

/// Chat share-as-image export: write the rendered PNG to the path the user
/// picked via the save dialog (which must already be absolute + `.png`).
#[tauri::command]
pub async fn save_share_image(base64_png: String, path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || save_share_image_internal(&base64_png, &path))
        .await
        .map_err(|e| e.to_string())?
}

/// Validate and grant asset access to a single original local image.
#[tauri::command]
pub async fn resolve_local_image(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let canonical = tokio::task::spawn_blocking(move || files::validate_local_image(&path))
        .await
        .map_err(|e| e.to_string())??;
    let _ = app.asset_protocol_scope().allow_file(&canonical);
    Ok(canonical.to_string_lossy().into_owned())
}

/// Return a cached downsampled thumbnail path, or authorize and return the
/// canonical original when thumbnailing is unnecessary or unavailable.
#[tauri::command]
pub async fn get_image_thumbnail(
    app: tauri::AppHandle,
    path: String,
    max_dim: Option<u32>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let canonical = files::validate_local_image(&path)?;
        let thumbs_dir = crate::paths::data_dir().join("thumbnails");
        let out = files::get_image_thumbnail_in(&canonical, &thumbs_dir, max_dim)?;
        let scope = app.asset_protocol_scope();
        if std::path::Path::new(&out) == canonical.as_path() {
            let _ = scope.allow_file(&canonical);
        } else {
            let _ = scope.allow_directory(&thumbs_dir, true);
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(target_os = "macos")]
mod macos_mem {
    use super::{MemSnapshot, PerfMember};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    // RUSAGE_INFO_V5 is flavor 5 for proc_pid_rusage (sys/resource.h).
    // Not exposed as a constant in libc crate 0.2.
    const RUSAGE_INFO_V5: libc::c_int = 5;

    #[repr(C)]
    #[derive(Default, Copy, Clone)]
    pub struct rusage_info_v5 {
        pub ri_uuid: [u8; 16],
        pub ri_user_time: u64,
        pub ri_system_time: u64,
        pub ri_pkg_idle_wkups: u64,
        pub ri_interrupt_wkups: u64,
        pub ri_pageins: u64,
        pub ri_wired_size: u64,
        pub ri_resident_size: u64,
        pub ri_phys_footprint: u64,
        pub ri_proc_start_abstime: u64,
        pub ri_proc_exit_abstime: u64,
        pub ri_child_user_time: u64,
        pub ri_child_system_time: u64,
        pub ri_child_pkg_idle_wkups: u64,
        pub ri_child_interrupt_wkups: u64,
        pub ri_child_pageins: u64,
        pub ri_child_elapsed_abstime: u64,
        pub ri_diskio_bytesread: u64,
        pub ri_diskio_byteswritten: u64,
        pub ri_cpu_time_qos_default: u64,
        pub ri_cpu_time_qos_maintenance: u64,
        pub ri_cpu_time_qos_background: u64,
        pub ri_cpu_time_qos_utility: u64,
        pub ri_cpu_time_qos_legacy: u64,
        pub ri_cpu_time_qos_user_initiated: u64,
        pub ri_cpu_time_qos_user_interactive: u64,
        pub ri_billed_system_time: u64,
        pub ri_serviced_system_time: u64,
        pub ri_logical_writes: u64,
        pub ri_lifetime_max_phys_footprint: u64,
        pub ri_instructions: u64,
        pub ri_cycles: u64,
        pub ri_billed_energy: u64,
        pub ri_serviced_energy: u64,
        pub ri_interval_max_phys_footprint: u64,
        pub ri_runnable_time: u64,
        pub ri_flags: u64,
    }

    extern "C" {
        // macOS libproc APIs (provided by libSystem.B.dylib)
        fn proc_pid_rusage(
            pid: libc::c_int,
            flavor: libc::c_int,
            buffer: *mut libc::c_void,
        ) -> libc::c_int;
        fn proc_listallpids(buffer: *mut libc::c_void, buffersize: libc::c_int) -> libc::c_int;
        // Private but long-stable: the pid Activity Monitor charges `pid` to.
        fn responsibility_get_pid_responsible_for_pid(pid: libc::c_int) -> libc::c_int;
    }

    /// pid → responsible pid for every live process. Empty when enumeration
    /// fails. Responsibility is inherited by launch chains (a dev instance
    /// started from another app shares that app's responsible pid), so callers
    /// must treat it as a candidate filter, never as proof of ownership.
    pub fn responsible_map() -> std::collections::HashMap<u32, u32> {
        let needed = unsafe { proc_listallpids(std::ptr::null_mut(), 0) };
        let capacity = if needed > 0 {
            needed as usize + 64
        } else {
            1024
        };
        let mut pids = vec![0i32; capacity];
        let n = unsafe {
            proc_listallpids(
                pids.as_mut_ptr() as *mut libc::c_void,
                (pids.len() * std::mem::size_of::<libc::c_int>()) as libc::c_int,
            )
        };
        let mut map = std::collections::HashMap::new();
        if n > 0 {
            for &pid in &pids[..(n as usize).min(pids.len())] {
                if pid <= 0 {
                    continue;
                }
                let resp = unsafe { responsibility_get_pid_responsible_for_pid(pid) };
                if resp > 0 {
                    map.insert(pid as u32, resp as u32);
                }
            }
        }
        map
    }

    /// Cached snapshot of this process's physical footprint.
    static CACHE: Mutex<Option<(Instant, MemSnapshot)>> = Mutex::new(None);
    const CACHE_TTL: Duration = Duration::from_millis(2500);

    pub fn get_primary_snapshot() -> MemSnapshot {
        if let Ok(guard) = CACHE.lock() {
            if let Some((cached_at, snap)) = &*guard {
                if cached_at.elapsed() < CACHE_TTL {
                    return snap.clone();
                }
            }
        }

        let snap = compute_snapshot();

        if let Ok(mut guard) = CACHE.lock() {
            *guard = Some((Instant::now(), snap.clone()));
        }

        snap
    }

    fn compute_snapshot() -> MemSnapshot {
        compute_snapshot_from(std::process::id())
    }

    fn compute_snapshot_from(self_pid: u32) -> MemSnapshot {
        // Never fold processes macOS attributes to us into our memory merely
        // because responsibility was inherited by a development instance.
        // Ownership is pruned and completed with the process graph in `perf`.
        // Never substitute RSS for physical footprint: failure means unknown.
        MemSnapshot::from_members(footprint(self_pid as libc::c_int).into_iter().collect())
    }

    pub fn footprint(pid: libc::c_int) -> Option<PerfMember> {
        let mut ri = rusage_info_v5::default();
        let ret =
            unsafe { proc_pid_rusage(pid, RUSAGE_INFO_V5, &mut ri as *mut _ as *mut libc::c_void) };
        (ret == 0 && ri.ri_phys_footprint > 0).then_some(PerfMember {
            pid: pid as u32,
            footprint_bytes: ri.ri_phys_footprint,
        })
    }

    /// Physical RAM (total, used) via `sysctl hw.memsize` + `host_statistics64`.
    /// `used` approximates Activity Monitor's used memory:
    /// (internal - purgeable + wired + compressor) pages.
    #[allow(deprecated)]
    pub fn system_memory() -> (Option<u64>, Option<u64>) {
        let total = {
            let mut size: u64 = 0;
            let mut len = std::mem::size_of::<u64>();
            let ok = unsafe {
                libc::sysctlbyname(
                    c"hw.memsize".as_ptr(),
                    &mut size as *mut u64 as *mut libc::c_void,
                    &mut len,
                    std::ptr::null_mut(),
                    0,
                )
            };
            (ok == 0 && size > 0).then_some(size)
        };

        let used = {
            let mut info = std::mem::MaybeUninit::<libc::vm_statistics64>::zeroed();
            let mut count = libc::HOST_VM_INFO64_COUNT;
            let host = unsafe { libc::mach_host_self() };
            let kr = unsafe {
                libc::host_statistics64(
                    host,
                    libc::HOST_VM_INFO64,
                    info.as_mut_ptr() as libc::host_info64_t,
                    &mut count,
                )
            };
            if kr == libc::KERN_SUCCESS {
                let info = unsafe { info.assume_init() };
                let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as u64;
                if page_size == 0 {
                    None
                } else {
                    let used_pages = (info.internal_page_count as u64)
                        .saturating_sub(info.purgeable_count as u64)
                        .saturating_add(info.wire_count as u64)
                        .saturating_add(info.compressor_page_count as u64);
                    Some(used_pages.saturating_mul(page_size))
                }
            } else {
                None
            }
        };

        (total, used)
    }
}

/// Shared snapshot of this app's primary process memory.
#[derive(Clone, Default)]
pub(crate) struct MemSnapshot {
    /// Per-pid footprint in bytes; empty on non-macOS platforms.
    pub members: Vec<PerfMember>,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct PerfMember {
    pub pid: u32,
    pub footprint_bytes: u64,
}

impl MemSnapshot {
    fn from_members(members: Vec<PerfMember>) -> Self {
        Self { members }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn app_memory_snapshot() -> MemSnapshot {
    macos_mem::get_primary_snapshot()
}

/// pid → macOS responsible pid (empty off macOS).
#[cfg(target_os = "macos")]
pub(crate) fn responsible_map() -> std::collections::HashMap<u32, u32> {
    macos_mem::responsible_map()
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn responsible_map() -> std::collections::HashMap<u32, u32> {
    std::collections::HashMap::new()
}

#[cfg(target_os = "macos")]
pub(crate) fn system_memory() -> (Option<u64>, Option<u64>) {
    macos_mem::system_memory()
}

#[cfg(target_os = "macos")]
pub(crate) fn process_footprint(pid: u32) -> Option<u64> {
    macos_mem::footprint(pid as libc::c_int).map(|m| m.footprint_bytes)
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn process_footprint(_pid: u32) -> Option<u64> {
    // No equally reliable per-process physical-footprint source is available.
    // In particular, do not substitute RSS and call it physical footprint.
    None
}

#[cfg(target_os = "linux")]
pub(crate) fn app_memory_snapshot() -> MemSnapshot {
    if let Ok(status) = std::fs::read_to_string("/proc/self/statm") {
        if let Some(pages) = status
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u64>().ok())
        {
            let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
            if page_size > 0 {
                return MemSnapshot::from_members(vec![PerfMember {
                    pid: std::process::id(),
                    footprint_bytes: pages * page_size as u64,
                }]);
            }
        }
    }
    MemSnapshot::default()
}

/// `/proc/meminfo` MemTotal / (MemTotal - MemAvailable).
#[cfg(target_os = "linux")]
pub(crate) fn system_memory() -> (Option<u64>, Option<u64>) {
    let Ok(text) = std::fs::read_to_string("/proc/meminfo") else {
        return (None, None);
    };
    let mut total_kb = None;
    let mut avail_kb = None;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            total_kb = rest.split_whitespace().next().and_then(|s| s.parse().ok());
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            avail_kb = rest.split_whitespace().next().and_then(|s| s.parse().ok());
        }
    }
    let total = total_kb.map(|kb| kb * 1024);
    let used = match (total_kb, avail_kb) {
        (Some(t), Some(a)) => Some(t.saturating_sub(a) * 1024),
        _ => None,
    };
    (total, used)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn app_memory_snapshot() -> MemSnapshot {
    MemSnapshot::default()
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn system_memory() -> (Option<u64>, Option<u64>) {
    (None, None)
}

#[tauri::command]
pub async fn app_memory_usage() -> Result<ProcessMemoryInfo, String> {
    // Same instance-isolated physical-footprint bucket as `perf_breakdown.app`,
    // so the bottom bar and the popover can never disagree.
    let bucket = super::perf::app_bucket().await;
    let Some(bytes) = bucket.bytes else {
        return Ok(ProcessMemoryInfo {
            resident_mb: 0.0,
            formatted: "—".to_string(),
            processes: 0,
        });
    };
    let mb = (bytes as f64) / (1024.0 * 1024.0);
    let formatted = if mb >= 1024.0 {
        format!("{:.1} GB", mb / 1024.0)
    } else {
        format!("{:.0} MB", mb)
    };
    Ok(ProcessMemoryInfo {
        resident_mb: mb,
        formatted,
        processes: bucket.processes,
    })
}

/// `perf_breakdown` — system memory split (this app tree / omp spawned by app /
/// external omp / other / free) + running omp-workspace instances. Shells out
/// to `ps`/`lsof`/`git`; runs off the async runtime and is cached ~3 s.
#[tauri::command]
pub async fn perf_breakdown() -> Result<PerfBreakdown, String> {
    Ok(super::perf::breakdown().await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_image_attachments_keep_their_bytes() {
        let base = std::env::temp_dir().join(format!("ompws-images-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(12));
        let threads: Vec<_> = (0..12)
            .map(|n| {
                let base = base.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let bytes = format!("image-{n}").into_bytes();
                    let source = base.join(format!("source-{n}.png"));
                    std::fs::write(&source, &bytes).unwrap();
                    barrier.wait();
                    let path = if n % 2 == 0 {
                        save_clipboard_image_internal(
                            &base.join("images"),
                            &base64::engine::general_purpose::STANDARD.encode(&bytes),
                        )
                        .unwrap()
                    } else {
                        import_image_file_internal(
                            &base.join("cache"),
                            &base.join("images"),
                            source.to_str().unwrap(),
                        )
                        .unwrap()
                    };
                    (path, bytes)
                })
            })
            .collect();
        let results: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(
            results
                .iter()
                .map(|(p, _)| p)
                .collect::<std::collections::HashSet<_>>()
                .len(),
            results.len()
        );
        for (path, bytes) in results {
            assert_eq!(std::fs::read(path).unwrap(), bytes);
        }
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn import_image_file_copies_into_images_dir() {
        let base = std::env::temp_dir().join(format!("ompws-import-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let src = base.join("Shot.PNG");
        std::fs::write(&src, b"img").unwrap();
        let cache = base.join("cache");
        let images = base.join("images");
        let copied = import_image_file_internal(&cache, &images, src.to_str().unwrap()).unwrap();
        assert!(copied.starts_with(images.to_str().unwrap()));
        assert!(copied.ends_with(".png"));
        assert_eq!(std::fs::read(&copied).unwrap(), b"img");
        // Already inside the images dir: returned unchanged.
        assert_eq!(
            import_image_file_internal(&cache, &images, &copied).unwrap(),
            copied
        );
        // A legacy clip-dir file stays where it is.
        let legacy = cache.join("ompws-clip");
        std::fs::create_dir_all(&legacy).unwrap();
        let legacy_file = legacy.join("1.png");
        std::fs::write(&legacy_file, b"old").unwrap();
        let legacy_s = legacy_file.to_str().unwrap();
        assert_eq!(
            import_image_file_internal(&cache, &images, legacy_s).unwrap(),
            legacy_s
        );
        // A legacy ~/.omp-workspace/images/ path resolves to its migrated target inside images_dir.
        let migrated_legacy = base.join(".omp-workspace").join("images").join("Shot.PNG");
        let moved_target = images.join("Shot.PNG");
        std::fs::write(&moved_target, b"moved").unwrap();
        assert_eq!(
            import_image_file_internal(&cache, &images, migrated_legacy.to_str().unwrap()).unwrap(),
            moved_target.to_string_lossy().as_ref()
        );
        assert!(import_image_file_internal(&cache, &images, base.to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_validate_path() {
        let check_tmp = validate_path_internal("/tmp");
        assert!(check_tmp.exists);
        assert!(check_tmp.is_dir);

        let check_home = validate_path_internal("~");
        assert!(check_home.exists);
        assert!(check_home.is_dir);

        let check_nonexistent = validate_path_internal("/nonexistent_path_xyz_12345");
        assert!(!check_nonexistent.exists);
        assert!(!check_nonexistent.is_dir);
    }

    #[test]
    fn extensionless_webp_detected_by_validate_and_import() {
        let base = std::env::temp_dir().join(format!("ompws-sniff-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let webp_blob = base.join("362de34b6d6060e375bdab3063dde0c6");
        std::fs::write(&webp_blob, b"RIFF\x24\x00\x00\x00WEBPVP8 ").unwrap();
        let text_blob = base.join("plainhashfile");
        std::fs::write(&text_blob, b"hello world").unwrap();

        let webp_check = validate_path_internal(webp_blob.to_str().unwrap());
        assert!(webp_check.exists);
        assert!(!webp_check.is_dir);
        assert!(webp_check.is_image);

        let text_check = validate_path_internal(text_blob.to_str().unwrap());
        assert!(text_check.exists);
        assert!(!text_check.is_image);

        let cache = base.join("cache");
        let images = base.join("images");
        let copied =
            import_image_file_internal(&cache, &images, webp_blob.to_str().unwrap()).unwrap();
        assert!(copied.ends_with(".webp"), "expected .webp, got {copied}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_save_clipboard_image() {
        let temp_dir = std::env::temp_dir().join(format!(
            "ompws-test-clip-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);

        // Minimal 1x1 PNG base64 data URL (clean ASCII fast path)
        let raw_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let expected_bytes = base64::engine::general_purpose::STANDARD
            .decode(raw_b64)
            .unwrap();
        let data_url = format!("data:image/png;base64,{raw_b64}");

        let path_str = save_clipboard_image_internal(&temp_dir, &data_url).unwrap();
        assert!(path_str.starts_with(temp_dir.to_str().unwrap()));
        let path = std::path::Path::new(&path_str);
        assert!(path.exists());
        assert!(path.is_file());
        assert!(path_str.ends_with(".png"));
        assert_eq!(std::fs::read(path).unwrap(), expected_bytes);

        // Whitespace-wrapped base64 (byte-filtering path)
        let wrapped = format!(
            "data:image/png;base64,\n  {}\r\n\t{} ",
            &raw_b64[..32],
            &raw_b64[32..]
        );
        let wrapped_path = save_clipboard_image_internal(&temp_dir, &wrapped).unwrap();
        assert_eq!(std::fs::read(&wrapped_path).unwrap(), expected_bytes);

        // Raw base64 without data URL prefix
        let raw_path = save_clipboard_image_internal(&temp_dir, raw_b64).unwrap();
        assert_eq!(std::fs::read(&raw_path).unwrap(), expected_bytes);

        // Invalid base64 fails cleanly
        assert!(save_clipboard_image_internal(&temp_dir, "!!!not-base64!!!").is_err());

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn test_save_clipboard_image_blocking_offload() {
        let temp_dir = std::env::temp_dir().join(format!(
            "ompws-test-clip-async-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let raw_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==".to_string();
        let dir_for_task = temp_dir.clone();
        let path = tokio::task::spawn_blocking(move || {
            save_clipboard_image_internal(&dir_for_task, &raw_b64)
        })
        .await
        .unwrap()
        .unwrap();
        assert!(std::path::Path::new(&path).is_file());
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_save_share_image() {
        let temp_dir =
            std::env::temp_dir().join(format!("ompws-test-share-{}", std::process::id()));
        std::fs::create_dir_all(&temp_dir).unwrap();

        // Minimal base64 data URL
        let raw_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let data_url = format!("data:image/png;base64,{raw_b64}");

        // Valid write into an existing dir; uppercase extension counts as .png.
        let target = temp_dir.join("share.PNG");
        save_share_image_internal(&data_url, target.to_str().unwrap()).unwrap();
        assert!(target.is_file());

        // Rejects a relative path.
        assert!(save_share_image_internal(&data_url, "share.png").is_err());

        // Rejects a non-png extension.
        let jpg = temp_dir.join("share.jpg");
        assert!(save_share_image_internal(&data_url, jpg.to_str().unwrap()).is_err());

        // Rejects bad base64.
        let bad = temp_dir.join("bad.png");
        assert!(save_share_image_internal("!!!", bad.to_str().unwrap()).is_err());

        // Does not create missing parent dirs.
        let nested = temp_dir.join("missing/share.png");
        assert!(save_share_image_internal(&data_url, nested.to_str().unwrap()).is_err());

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn test_app_memory_usage() {
        let mem = app_memory_usage().await.unwrap();
        assert!(mem.formatted.contains("MB") || mem.formatted.contains("GB"));
        assert!(mem.processes >= 1);
        #[cfg(target_os = "macos")]
        assert!(mem.resident_mb > 0.0);
    }
}
