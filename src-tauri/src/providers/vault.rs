//! Encrypted secret vault: `~/.omp-workspace/env/keys.env`.
//!
//! Holds non-provider secrets (e.g. Cloudflare DDNS token, slug
//! `cloudflare-ddns`) and protected provider environment variables
//! (`ENVVAR__<NAME>`). Plain provider API keys live in OMP's models.yml; keys
//! older versions kept via command shims are moved out by `providers::legacy_keys`.
//! The file is `.env`-format (`# comments`, `SLUG_API_KEY=<value>` lines) but
//! VALUES ARE ENCRYPTED, not plaintext: AES-256-GCM with a random nonce per
//! entry, stored as `v1:<nonce_b64>:<ct_b64>`. The 32-byte master key lives in
//! the file `env/.master.key` next to it (mode 0600). The macOS Keychain is
//! never touched (it prompted for a password on every unsigned dev rebuild).
//! Plaintext key material exists ONLY in memory (injection / connection test /
//! explicit .env export) — never logged, never returned to the frontend after
//! save, never written anywhere but this file. There is NO plaintext fallback:
//! when the master key cannot be read or created the vault fails with a clear error.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine as _;

use crate::paths;

/// Ciphertext format version prefix.
const VERSION: &str = "v1";

/// Vault line prefix for protected environment variables (`ENVVAR__<NAME>`).
const ENVVAR_PREFIX: &str = "ENVVAR__";

/// `~/.omp-workspace/env/keys.env`
pub fn vault_path() -> PathBuf {
    paths::data_dir().join("env").join("keys.env")
}

fn env_dir() -> PathBuf {
    paths::data_dir().join("env")
}

/// Create the vault directory with `chmod 700` (idempotent).
pub fn ensure_dir() -> Result<(), String> {
    let dir = env_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建密钥目录失败: {e}"))?;
    set_mode(&dir, 0o700)
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
        .map_err(|e| format!("设置文件权限失败: {e}"))
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) -> Result<(), String> {
    Ok(())
}

// ---- master key (cross-platform protected keyfile) ----

/// Path to local protected master key: `~/.omp-workspace/env/.master.key`
pub fn master_key_path() -> PathBuf {
    env_dir().join(".master.key")
}

fn decode_hex_key(hex: &str) -> Option<[u8; 32]> {
    let hex = hex.trim();
    if hex.len() != 64 {
        return None;
    }
    let mut key = [0u8; 32];
    for (i, byte) in key.iter_mut().enumerate() {
        *byte = u8::from_str_radix(hex.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(key)
}

fn keyfile_read() -> Result<Option<[u8; 32]>, String> {
    let path = master_key_path();
    if !path.exists() {
        return Ok(None);
    }
    let content = std::fs::read_to_string(&path).map_err(|e| format!("读取主密钥文件失败: {e}"))?;
    decode_hex_key(&content)
        .map(Some)
        .ok_or_else(|| "主密钥文件格式无效".to_string())
}

fn keyfile_write(key: &[u8; 32]) -> Result<(), String> {
    ensure_dir()?;
    let path = master_key_path();
    let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
    std::fs::write(&path, hex.as_bytes()).map_err(|e| format!("写入主密钥文件失败: {e}"))?;
    set_mode(&path, 0o600)?;
    Ok(())
}

fn random_key() -> Result<[u8; 32], String> {
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|e| format!("生成随机主密钥失败: {e}"))?;
    Ok(key)
}

/// Load the master key from the local protected keyfile (`<data_dir>/env/.master.key`),
/// creating it on a fresh vault. Never touches the macOS Keychain.
/// A successful load is cached for the process lifetime.
pub fn master_key() -> Result<[u8; 32], String> {
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    static INIT: Mutex<()> = Mutex::new(());
    let _guard = INIT.lock().map_err(|_| "获取主密钥锁失败".to_string())?;
    if let Some(key) = KEY.get() {
        return Ok(*key);
    }

    // 1. Try reading the local protected keyfile (0600 permission, zero prompts, cross-platform)
    if let Some(key) = keyfile_read()? {
        let _ = KEY.set(key);
        return Ok(key);
    }

    // 2. No keyfile: refuse if ciphertext already exists (never overwrite a key we can't recover)
    let has_content = std::fs::read(vault_path())
        .map(|bytes| !bytes.is_empty())
        .unwrap_or(false);
    if has_content {
        return Err(
            "密钥库已有密文但无法读取主密钥。请检查 ~/.omp-workspace/env/.master.key 权限。"
                .to_string(),
        );
    }

    // 3. Fresh vault: generate a fresh random key and write to protected keyfile
    let key = random_key()?;
    keyfile_write(&key)?;

    let _ = KEY.set(key);
    Ok(key)
}

// ---- crypto (key passed explicitly so tests need no key file) ----

/// Encrypt to `v1:<nonce_b64>:<ct_b64>` (random nonce per entry).
pub fn encrypt(key: &[u8; 32], plaintext: &[u8]) -> Result<String, String> {
    let cipher = Aes256Gcm::new(key.into());
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|e| format!("生成随机 nonce 失败: {e}"))?;
    let ct = cipher
        .encrypt(Nonce::from_slice(&nonce), plaintext)
        .map_err(|_| "加密失败".to_string())?;
    Ok(format!(
        "{VERSION}:{}:{}",
        base64::engine::general_purpose::STANDARD.encode(nonce),
        base64::engine::general_purpose::STANDARD.encode(ct)
    ))
}

/// Decrypt a token produced by [`encrypt`].
pub fn decrypt(key: &[u8; 32], token: &str) -> Result<String, String> {
    let mut parts = token.splitn(3, ':');
    let version = parts.next().unwrap_or_default();
    if version != VERSION {
        return Err(format!("不支持的密文版本: {version}"));
    }
    let nonce_b64 = parts.next().ok_or("密文格式错误")?;
    let ct_b64 = parts.next().ok_or("密文格式错误")?;
    let nonce = base64::engine::general_purpose::STANDARD
        .decode(nonce_b64)
        .map_err(|_| "密文格式错误".to_string())?;
    if nonce.len() != 12 {
        return Err("密文 nonce 长度错误".to_string());
    }
    let ct = base64::engine::general_purpose::STANDARD
        .decode(ct_b64)
        .map_err(|_| "密文格式错误".to_string())?;
    let cipher = Aes256Gcm::new(key.into());
    let pt = cipher
        .decrypt(Nonce::from_slice(&nonce), ct.as_ref())
        .map_err(|_| "解密失败：密钥与密文不匹配".to_string())?;
    String::from_utf8(pt).map_err(|_| "解密结果不是有效的 UTF-8".to_string())
}

// ---- `.env` file format ----

/// Parse `.env`-format text into `(key, value)` pairs, skipping comments,
/// blank and malformed lines. Surrounding quotes are stripped.
/// The live paste-preview runs in the frontend (same rules); this canonical
/// parser is exercised by the unit tests below.
#[allow(dead_code)]
pub fn parse_env_text(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim();
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            continue;
        }
        let mut value = v.trim().to_string();
        if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value = value[1..value.len() - 1].to_string();
        }
        if value.is_empty() {
            continue;
        }
        out.push((key.to_string(), value));
    }
    out
}

/// Vault line key for a provider slug (`my-slug` → `MY-SLUG_API_KEY`).
pub fn line_key(slug: &str) -> String {
    format!("{}_API_KEY", slug.to_ascii_uppercase())
}

/// Vault line key for a protected environment variable (`SUBQ_API_KEY` → `ENVVAR__SUBQ_API_KEY`).
pub fn env_line_key(var_name: &str) -> String {
    format!("{ENVVAR_PREFIX}{}", var_name.trim())
}

fn read_lines_at(path: &Path) -> Result<Vec<String>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(path).map_err(|e| format!("读取密钥文件失败: {e}"))?;
    Ok(text.lines().map(str::to_string).collect())
}

fn read_lines() -> Result<Vec<String>, String> {
    read_lines_at(&vault_path())
}

/// Atomic write (tmp + rename), `chmod 600` after every write.
fn write_lines_at(path: &Path, lines: &[String]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建密钥目录失败: {e}"))?;
        set_mode(dir, 0o700)?;
    }
    let tmp = path.with_extension("env.tmp");
    let body = if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    };
    std::fs::write(&tmp, body).map_err(|e| format!("写入密钥文件失败: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("替换密钥文件失败: {e}"))?;
    set_mode(path, 0o600)
}

fn find_raw_value(lines: &[String], needle: &str) -> Option<String> {
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim() == needle {
                let value = v.trim();
                return (!value.is_empty()).then(|| value.to_string());
            }
        }
    }
    None
}

fn upsert_raw_entry_at(
    path: &Path,
    key: &[u8; 32],
    needle: &str,
    plaintext: &str,
) -> Result<(), String> {
    if plaintext.is_empty() {
        return Err("密钥不能为空".to_string());
    }
    if plaintext.contains('\0') || plaintext.contains('\n') || plaintext.contains('\r') {
        return Err("密钥包含非法字符".to_string());
    }
    let token = encrypt(key, plaintext.as_bytes())?;
    let mut lines = read_lines_at(path)?;
    let mut replaced = false;
    for line in lines.iter_mut() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, _)) = trimmed.split_once('=') {
            if k.trim() == needle {
                *line = format!("{needle}={token}");
                replaced = true;
                break;
            }
        }
    }
    if !replaced {
        lines.push(format!("{needle}={token}"));
    }
    write_lines_at(path, &lines)
}

fn remove_raw_entry_at(path: &Path, needle: &str) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let mut lines = read_lines_at(path)?;
    let before = lines.len();
    lines.retain(|line| {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            return true;
        }
        trimmed
            .split_once('=')
            .map(|(k, _)| k.trim() != needle)
            .unwrap_or(true)
    });
    if lines.len() == before {
        return Ok(());
    }
    write_lines_at(path, &lines)
}

/// Whether a non-empty vault entry exists for the slug (no decryption).
pub fn contains(slug: &str) -> bool {
    let needle = line_key(slug);
    read_lines().is_ok_and(|lines| find_raw_value(&lines, &needle).is_some())
}

/// Decrypt and return the stored secret for a slug (in-memory only).
pub fn read_entry(slug: &str) -> Result<Option<String>, String> {
    read_entry_with(&master_key()?, slug)
}

/// [`read_entry`] with a caller-supplied master key (avoids repeat key-file
/// reads when processing many providers).
pub fn read_entry_with(key: &[u8; 32], slug: &str) -> Result<Option<String>, String> {
    let needle = line_key(slug);
    let lines = read_lines()?;
    match find_raw_value(&lines, &needle) {
        Some(value) => Ok(Some(decrypt(key, &value)?)),
        None => Ok(None),
    }
}

/// Encrypt and upsert the secret for a slug, replacing the existing line
/// in place (comments and unrelated entries are preserved).
pub fn write_entry(slug: &str, plaintext: &str) -> Result<(), String> {
    let key = master_key()?;
    ensure_dir()?;
    upsert_raw_entry_at(&vault_path(), &key, &line_key(slug), plaintext)
}

/// Remove the vault entry for a slug. A missing entry is not an error.
pub fn remove_entry(slug: &str) -> Result<(), String> {
    remove_raw_entry_at(&vault_path(), &line_key(slug))
}

// ---- Protected provider environment variables (`ENVVAR__<NAME>`) ----

fn contains_env_var_at(path: &Path, var_name: &str) -> bool {
    let name = var_name.trim();
    if !super::rows::is_env_name(name) || !path.exists() {
        return false;
    }
    let needle = env_line_key(name);
    read_lines_at(path).is_ok_and(|lines| find_raw_value(&lines, &needle).is_some())
}

fn read_env_var_at(
    path: &Path,
    var_name: &str,
    get_key: impl FnOnce() -> Result<[u8; 32], String>,
) -> Result<Option<String>, String> {
    let name = var_name.trim();
    if !super::rows::is_env_name(name) || !path.exists() {
        return Ok(None);
    }
    let needle = env_line_key(name);
    let lines = read_lines_at(path)?;
    let Some(token) = find_raw_value(&lines, &needle) else {
        return Ok(None);
    };
    let key = get_key()?;
    Ok(Some(decrypt(&key, &token)?))
}

fn write_env_var_at(
    path: &Path,
    var_name: &str,
    plaintext: &str,
    get_key: impl FnOnce() -> Result<[u8; 32], String>,
) -> Result<(), String> {
    let name = var_name.trim();
    if !super::rows::is_env_name(name) {
        return Err("环境变量名无效".to_string());
    }
    let key = get_key()?;
    upsert_raw_entry_at(path, &key, &env_line_key(name), plaintext)
}

fn remove_env_var_at(path: &Path, var_name: &str) -> Result<(), String> {
    let name = var_name.trim();
    if !super::rows::is_env_name(name) {
        return Ok(());
    }
    remove_raw_entry_at(path, &env_line_key(name))
}

fn list_env_vars_at(
    path: &Path,
    get_key: impl FnOnce() -> Result<[u8; 32], String>,
) -> Vec<(String, String)> {
    if !path.exists() {
        return Vec::new();
    }
    let lines = match read_lines_at(path) {
        Ok(l) => l,
        Err(e) => {
            tracing::warn!("vault: failed to read keys.env for env vars: {e}");
            return Vec::new();
        }
    };
    let mut pending: Vec<(String, String)> = Vec::new();
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, v)) = trimmed.split_once('=') else {
            continue;
        };
        let Some(var_name) = k.trim().strip_prefix(ENVVAR_PREFIX) else {
            continue;
        };
        if !super::rows::is_env_name(var_name) {
            continue;
        }
        let token = v.trim();
        if token.is_empty() {
            continue;
        }
        pending.push((var_name.to_string(), token.to_string()));
    }
    if pending.is_empty() {
        return Vec::new();
    }
    let key = match get_key() {
        Ok(k) => k,
        Err(e) => {
            tracing::warn!("vault: failed to load master key for env vars: {e}");
            return Vec::new();
        }
    };
    let mut out = Vec::with_capacity(pending.len());
    for (var_name, token) in pending {
        match decrypt(&key, &token) {
            Ok(plain) if !plain.trim().is_empty() => out.push((var_name, plain)),
            Ok(_) => {}
            Err(e) => tracing::warn!("vault: failed to decrypt env var {var_name}: {e}"),
        }
    }
    out
}

/// Whether a non-empty encrypted env var entry exists in the vault (never creates master key).
pub fn contains_env_var(var_name: &str) -> bool {
    contains_env_var_at(&vault_path(), var_name)
}

/// Decrypt and return the stored secret for an env var (never creates master key if absent).
pub fn read_env_var(var_name: &str) -> Result<Option<String>, String> {
    read_env_var_at(&vault_path(), var_name, master_key)
}

/// Encrypt and upsert the secret for a protected env var (`ENVVAR__<NAME>`).
pub fn write_env_var(var_name: &str, plaintext: &str) -> Result<(), String> {
    ensure_dir()?;
    write_env_var_at(&vault_path(), var_name, plaintext, master_key)
}

/// Remove a protected env var from the vault. Missing entry is not an error.
pub fn remove_env_var(var_name: &str) -> Result<(), String> {
    remove_env_var_at(&vault_path(), var_name)
}

/// Decrypt all protected env vars (`ENVVAR__<NAME>`) for OMP child process injection.
/// Returns empty vec without touching master key if `keys.env` is absent or has no `ENVVAR__` entries.
pub fn list_env_vars() -> Vec<(String, String)> {
    list_env_vars_at(&vault_path(), master_key)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_key() -> [u8; 32] {
        let mut key = [0u8; 32];
        getrandom::fill(&mut key).unwrap();
        key
    }

    #[test]
    fn encrypt_decrypt_roundtrip() {
        let key = test_key();
        let secret = "sk-abc123-密钥-with unicode ✓";
        let token = encrypt(&key, secret.as_bytes()).unwrap();
        assert!(token.starts_with("v1:"));
        assert!(!token.contains("sk-abc123"));
        assert_eq!(decrypt(&key, &token).unwrap(), secret);
    }

    #[test]
    fn nonce_differs_per_entry_and_wrong_key_fails() {
        let key = test_key();
        let t1 = encrypt(&key, b"same").unwrap();
        let t2 = encrypt(&key, b"same").unwrap();
        assert_ne!(t1, t2, "random nonce per entry");

        let other = test_key();
        assert!(decrypt(&other, &t1).is_err());
        assert!(decrypt(&key, "v0:xx:yy").is_err());
        assert!(decrypt(&key, "v1:notb64:alsonot").is_err());
        assert!(decrypt(&key, "v1:YQ==:Yg==").is_err());
    }

    #[test]
    fn parse_env_text_skips_comments_and_malformed_lines() {
        let text = "# comment\nANTHROPIC_API_KEY=sk-aaa\n\nBROKEN\n\
                    QUOTED=\"with spaces\"\nEMPTY=\nBAD KEY=x\nOPENAI_API_KEY = sk-bbb \n";
        let entries = parse_env_text(text);
        assert_eq!(
            entries,
            vec![
                ("ANTHROPIC_API_KEY".to_string(), "sk-aaa".to_string()),
                ("QUOTED".to_string(), "with spaces".to_string()),
                ("OPENAI_API_KEY".to_string(), "sk-bbb".to_string()),
            ]
        );
    }

    #[test]
    fn line_key_uppercases_slug() {
        assert_eq!(line_key("openai"), "OPENAI_API_KEY");
        assert_eq!(line_key("my-gateway"), "MY-GATEWAY_API_KEY");
    }

    #[test]
    fn decode_hex_key_validates_length_and_hex() {
        assert!(decode_hex_key(&"ab".repeat(32)).is_some());
        assert!(decode_hex_key("abcd").is_none());
        assert!(decode_hex_key(&"zz".repeat(32)).is_none());
    }

    #[test]
    fn master_key_hex_encoding_roundtrip() {
        let key = test_key();
        let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
        let decoded = decode_hex_key(&hex).unwrap();
        assert_eq!(decoded, key);
    }

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("ompws-vault-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn env_var_roundtrip_update_and_remove() {
        let dir = TempDir::new();
        let path = dir.path().join("keys.env");
        let key = test_key();

        assert_eq!(env_line_key("SUBQ_API_KEY"), "ENVVAR__SUBQ_API_KEY");
        assert!(!contains_env_var_at(&path, "SUBQ_API_KEY"));
        assert_eq!(
            read_env_var_at(&path, "SUBQ_API_KEY", || Ok(key)).unwrap(),
            None
        );

        write_env_var_at(&path, "SUBQ_API_KEY", "sk-first", || Ok(key)).unwrap();
        assert!(contains_env_var_at(&path, "SUBQ_API_KEY"));
        assert_eq!(
            read_env_var_at(&path, "SUBQ_API_KEY", || Ok(key)).unwrap(),
            Some("sk-first".to_string())
        );
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("ENVVAR__SUBQ_API_KEY=v1:"));
        assert!(!raw.contains("sk-first"));

        // Overwrite in place
        write_env_var_at(&path, "SUBQ_API_KEY", "sk-second", || Ok(key)).unwrap();
        assert_eq!(
            read_env_var_at(&path, "SUBQ_API_KEY", || Ok(key)).unwrap(),
            Some("sk-second".to_string())
        );
        assert_eq!(
            list_env_vars_at(&path, || Ok(key)),
            vec![("SUBQ_API_KEY".to_string(), "sk-second".to_string())]
        );

        // Remove
        remove_env_var_at(&path, "SUBQ_API_KEY").unwrap();
        assert!(!contains_env_var_at(&path, "SUBQ_API_KEY"));
        assert_eq!(
            list_env_vars_at(&path, || Ok(key)),
            Vec::<(String, String)>::new()
        );
    }

    #[test]
    fn env_var_is_isolated_from_ddns_and_legacy_slugs() {
        let dir = TempDir::new();
        let path = dir.path().join("keys.env");
        let key = test_key();

        upsert_raw_entry_at(&path, &key, &line_key("cloudflare-ddns"), "cf-secret").unwrap();
        write_env_var_at(&path, "CLOUDFLARE_DDNS_API_KEY", "provider-secret", || {
            Ok(key)
        })
        .unwrap();

        // list_env_vars only returns ENVVAR__ entries, never cloudflare-ddns
        assert_eq!(
            list_env_vars_at(&path, || Ok(key)),
            vec![(
                "CLOUDFLARE_DDNS_API_KEY".to_string(),
                "provider-secret".to_string()
            )]
        );

        // Removing the env var leaves cloudflare-ddns intact
        remove_env_var_at(&path, "CLOUDFLARE_DDNS_API_KEY").unwrap();
        let lines = read_lines_at(&path).unwrap();
        let ddns_token = find_raw_value(&lines, &line_key("cloudflare-ddns")).unwrap();
        assert_eq!(decrypt(&key, &ddns_token).unwrap(), "cf-secret");
    }

    #[test]
    fn absent_or_non_envvar_vault_never_loads_master_key() {
        let dir = TempDir::new();
        let path = dir.path().join("keys.env");
        let panic_key =
            || -> Result<[u8; 32], String> { panic!("master_key should not be called") };

        assert!(!contains_env_var_at(&path, "FOO_API_KEY"));
        assert_eq!(
            read_env_var_at(&path, "FOO_API_KEY", panic_key).unwrap(),
            None
        );
        assert!(list_env_vars_at(&path, panic_key).is_empty());
        assert!(!path.exists());

        // Even when keys.env exists with only non-ENVVAR entries (e.g. cloudflare-ddns)
        let key = test_key();
        upsert_raw_entry_at(&path, &key, &line_key("cloudflare-ddns"), "cf-secret").unwrap();
        assert!(!contains_env_var_at(&path, "FOO_API_KEY"));
        assert_eq!(
            read_env_var_at(&path, "FOO_API_KEY", panic_key).unwrap(),
            None
        );
        assert!(list_env_vars_at(&path, panic_key).is_empty());
    }
}
