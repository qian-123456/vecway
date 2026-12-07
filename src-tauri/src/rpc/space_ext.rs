//! Space Builder extension: bundled source + install-at-startup.
//!
//! Loaded alongside `vecway-automation.ts` via `omp -e <path>` so interactive chat
//! sessions can inspect existing Vecway spaces and stage interactive Space Draft
//! Cards via the `ompws-space` status key.

/// Bundled extension source (repo `extension/vecway-space.ts`).
pub const EXT_SOURCE: &str = include_str!("../../../extension/vecway-space.ts");

/// Install the bundled extension into `~/.vecway/extension/` (startup).
pub fn install() {
    if let Err(e) =
        super::privacy_ext::write_if_changed(&crate::paths::space_extension_path(), EXT_SOURCE)
    {
        tracing::warn!("install space extension: {e}");
    }
}
