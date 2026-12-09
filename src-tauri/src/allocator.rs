//! Pure-Rust global allocator (`mimalloc`) and proactive page purge helper.
//!
//! Uses Rust `#[global_allocator]` only — never C `malloc` override — so macOS
//! Hardened Runtime, Objective-C, CoreFoundation, WebKit, and bundled SQLite
//! continue using the system allocator cleanly.

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

/// Ask mimalloc to eagerly collect freed blocks and return empty OS pages back
/// to the kernel after heavy transient workloads (catalog scans, search index
/// syncs, image GC, and skill usage scans).
pub fn purge_allocator_pages() {
    // SAFETY: `mi_collect(true)` is thread-safe and valid to call at any time
    // to force collection and OS page purging on mimalloc's Rust heap.
    unsafe {
        libmimalloc_sys::mi_collect(true);
    }
}

#[cfg(test)]
mod tests {
    use super::purge_allocator_pages;

    #[test]
    fn purge_allocator_pages_is_safe_after_transient_allocations() {
        let mut blocks: Vec<Vec<u8>> = (0..16).map(|i| vec![i as u8; 256 * 1024]).collect();
        assert_eq!(blocks.len(), 16);
        blocks.clear();
        drop(blocks);
        purge_allocator_pages();
    }

    #[test]
    fn purge_allocator_pages_is_thread_safe() {
        std::thread::scope(|scope| {
            for i in 0..4 {
                scope.spawn(move || {
                    let buf = vec![i as u8; 128 * 1024];
                    assert_eq!(buf[0], i as u8);
                    drop(buf);
                    purge_allocator_pages();
                });
            }
        });
    }
}
