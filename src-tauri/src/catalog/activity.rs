//! Historical activity from persisted OMP requests, not context-window size.
//! The disposable SQLite index stores accounting metadata only (never message text).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::LazyLock;
use std::time::{Duration, Instant, UNIX_EPOCH};

use chrono::{DateTime, Local, NaiveDate, Utc};
use parking_lot::Mutex;
use ring::digest;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::Value;

use crate::contracts::{ActivityDayUsage, ActivityUsage};
use crate::diagnostics::record_slow_phase;

// Watch the same recursive session tree as the catalog, including subagents.
// Without a working watcher, callers revalidate against the on-disk index.
static WATCHING: AtomicBool = AtomicBool::new(false);
static REVISION: AtomicU64 = AtomicU64::new(0);

pub(super) fn set_watching(watching: bool) {
    invalidate();
    WATCHING.store(watching, Ordering::Release);
}

pub(super) fn invalidate() {
    REVISION.fetch_add(1, Ordering::AcqRel);
}

struct CachedScan {
    root: PathBuf,
    cache: PathBuf,
    local_day: String,
    revision: Option<u64>,
    usage: ActivityUsage,
}

pub(crate) fn load() -> Result<ActivityUsage, String> {
    static SCAN: LazyLock<Mutex<Option<CachedScan>>> = LazyLock::new(|| Mutex::new(None));
    let mut guard = SCAN.lock();
    let dir = crate::paths::data_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let root = crate::paths::omp_sessions_dir();
    let cache = dir.join("activity-cache.sqlite");
    let local_day = Local::now().format("%Y-%m-%d %z").to_string();
    // Capture before reading: an event during the scan dirties the next read.
    let revision = WATCHING
        .load(Ordering::Acquire)
        .then(|| REVISION.load(Ordering::Acquire));
    load_cached(&mut guard, root, cache, local_day, revision)
}

fn load_cached(
    previous: &mut Option<CachedScan>,
    root: PathBuf,
    cache: PathBuf,
    local_day: String,
    revision: Option<u64>,
) -> Result<ActivityUsage, String> {
    if let Some(prev) = previous.as_ref() {
        if revision.is_some()
            && prev.revision == revision
            && prev.root == root
            && prev.cache == cache
            && prev.local_day == local_day
            && cache.is_file()
        {
            return Ok(prev.usage.clone());
        }
    }

    let usage = load_from(&root, &cache).map_err(|e| format!("read activity usage: {e}"))?;
    *previous = Some(CachedScan {
        root,
        cache,
        local_day,
        revision,
        usage: usage.clone(),
    });
    Ok(usage)
}

/// File signatures persist across launches. Only added/changed files are parsed;
/// deleted files are removed. A rewrite replaces its rows rather than adding them.
pub(crate) fn load_from(root: &Path, cache: &Path) -> anyhow::Result<ActivityUsage> {
    let started = Instant::now();
    let mut db = Connection::open(cache)?;
    db.busy_timeout(Duration::from_secs(5))?;
    let version: u32 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version != 2 {
        db.execute_batch(
            "DROP TABLE IF EXISTS events;
             DROP TABLE IF EXISTS activity_rollup;
             DROP TABLE IF EXISTS activity_cursors;
             DROP TABLE IF EXISTS files;
             DROP TABLE IF EXISTS models;
             PRAGMA auto_vacuum = INCREMENTAL;
             VACUUM;
             PRAGMA user_version = 2;",
        )?;
    }
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS files (
           id INTEGER PRIMARY KEY,
           path TEXT NOT NULL UNIQUE,
           size INTEGER NOT NULL,
           modified TEXT NOT NULL,
           session TEXT NOT NULL,
           session_created TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS models (
           id INTEGER PRIMARY KEY,
           name TEXT NOT NULL UNIQUE
         );
         CREATE TABLE IF NOT EXISTS events (
           file_id INTEGER NOT NULL,
           event_key TEXT NOT NULL,
           timestamp INTEGER NOT NULL,
           model_id INTEGER,
           tokens INTEGER,
           is_turn INTEGER NOT NULL,
           PRIMARY KEY(file_id, event_key)
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS idx_events_key ON events(event_key, file_id);
         CREATE INDEX IF NOT EXISTS idx_events_time ON events(timestamp);
         CREATE TABLE IF NOT EXISTS activity_cursors (
           file_id INTEGER PRIMARY KEY, lines INTEGER NOT NULL, digest BLOB NOT NULL
         );
         CREATE TABLE IF NOT EXISTS activity_rollup (
           id INTEGER PRIMARY KEY, local_day TEXT NOT NULL, usage BLOB NOT NULL
         );
         CREATE TRIGGER IF NOT EXISTS activity_insert AFTER INSERT ON files BEGIN
           DELETE FROM activity_rollup;
         END;
         CREATE TRIGGER IF NOT EXISTS activity_update AFTER UPDATE ON files BEGIN
           DELETE FROM activity_rollup;
           DELETE FROM activity_cursors WHERE file_id = OLD.id;
         END;
         CREATE TRIGGER IF NOT EXISTS activity_delete AFTER DELETE ON files BEGIN
           DELETE FROM activity_rollup;
           DELETE FROM activity_cursors WHERE file_id = OLD.id;
         END;",
    )?;
    record_slow_phase("activity_usage", "database", started.elapsed());
    let started = Instant::now();
    let paths = session_files(root)?;
    record_slow_phase("activity_usage", "read", started.elapsed());
    let started = Instant::now();
    // Installed and development windows can share this v2 index. Read the
    // rollup and signatures in one transaction. Even an older v2 writer
    // invalidates derived data via the file triggers above.
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let local_day = Local::now().format("%Y-%m-%d %z").to_string();
    let cached = tx
        .query_row(
            "SELECT usage FROM activity_rollup WHERE id = 1 AND local_day = ?1",
            [&local_day],
            |row| row.get::<_, Vec<u8>>(0),
        )
        .optional()?
        .and_then(|bytes| serde_json::from_slice::<ActivityUsage>(&bytes).ok());
    let mut previous: HashMap<String, (i64, u64, String)> = {
        let mut stmt = tx.prepare("SELECT id, path, size, modified FROM files")?;
        let rows = stmt.query_map([], |r| Ok((r.get(1)?, (r.get(0)?, r.get(2)?, r.get(3)?))))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let mut models: HashMap<String, i64> = {
        let mut stmt = tx.prepare("SELECT id, name FROM models")?;
        let rows = stmt.query_map([], |r| Ok((r.get(1)?, r.get(0)?)))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    record_slow_phase("activity_usage", "database", started.elapsed());
    let started = Instant::now();
    let mut earliest = i64::MAX;
    let mut changed = false;
    for path in paths {
        let metadata = std::fs::metadata(&path)?;
        let size = metadata.len();
        let modified = metadata
            .modified()?
            .duration_since(UNIX_EPOCH)?
            .as_nanos()
            .to_string();
        let name = path.to_string_lossy();
        let existing = match previous.remove(name.as_ref()) {
            Some((_, s, m)) if s == size && m == modified => continue,
            Some((id, old_size, _)) => Some((id, old_size)),
            None => None,
        };
        changed = true;
        let (session, session_created, nested) = read_owner_header(&path, root)?;
        let mut input = ScanInput::open(&path)?;
        let file_id = if let Some((file_id, old_size)) = existing {
            let append = size > old_size
                && input.resume(&tx, file_id, old_size, &session, &session_created)?;
            if !append {
                remove_events(&tx, file_id, &mut earliest)?;
            }
            tx.execute(
                "UPDATE files SET size = ?2, modified = ?3, session = ?4, session_created = ?5 WHERE id = ?1",
                params![file_id, size, &modified, &session, &session_created],
            )?;
            file_id
        } else {
            tx.execute(
                "INSERT INTO files (path, size, modified, session, session_created) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![name.as_ref(), size, &modified, &session, &session_created],
            )?;
            tx.last_insert_rowid()
        };
        {
            let mut insert = tx.prepare_cached(
                "INSERT OR REPLACE INTO events
                 (file_id, event_key, timestamp, model_id, tokens, is_turn)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            let mut insert_model =
                tx.prepare_cached("INSERT OR IGNORE INTO models (name) VALUES (?1)")?;
            let mut select_model = tx.prepare_cached("SELECT id FROM models WHERE name = ?1")?;
            let cursor = scan_file(&path, input, size, nested, |event| {
                earliest = earliest.min(event.timestamp);
                let model_id = match event.model {
                    Some(model_name) => {
                        if let Some(&id) = models.get(&model_name) {
                            Some(id)
                        } else {
                            insert_model.execute([&model_name])?;
                            let id: i64 = select_model.query_row([&model_name], |r| r.get(0))?;
                            models.insert(model_name, id);
                            Some(id)
                        }
                    }
                    None => None,
                };
                insert.execute(params![
                    file_id,
                    event.key,
                    event.timestamp,
                    model_id,
                    event.tokens,
                    event.is_turn
                ])?;
                Ok(())
            })?;
            if let Some((lines, hash)) = cursor {
                tx.prepare_cached(
                    "INSERT INTO activity_cursors(file_id, lines, digest) VALUES (?1, ?2, ?3)",
                )?
                .execute(params![file_id, lines, hash.as_ref()])?;
            }
        }
    }
    for (file_id, _, _) in previous.into_values() {
        changed = true;
        remove_events(&tx, file_id, &mut earliest)?;
        tx.execute("DELETE FROM files WHERE id = ?1", [file_id])?;
    }
    record_slow_phase("activity_usage", "scan", started.elapsed());
    let started = Instant::now();
    let rebuild = changed || cached.is_none();
    let usage = match cached {
        None => aggregate(&tx, ActivityUsage::default(), None)?,
        Some(usage) if earliest == i64::MAX => usage,
        Some(usage) => {
            // A UTC timestamp can land on the previous local date. Include
            // that whole date even across DST transitions or a backdated edit.
            let from = DateTime::<Utc>::from_timestamp_millis(earliest)
                .and_then(|date| date.date_naive().pred_opt());
            aggregate(&tx, usage, from)?
        }
    };
    record_slow_phase("activity_usage", "aggregate", started.elapsed());
    let started = Instant::now();
    if rebuild {
        tx.execute(
            "INSERT OR REPLACE INTO activity_rollup(id, local_day, usage) VALUES (1, ?1, ?2)",
            params![local_day, serde_json::to_vec(&usage)?],
        )?;
    }
    tx.commit()?;
    if changed {
        let _ = db.execute_batch("PRAGMA incremental_vacuum(256);");
    }
    record_slow_phase("activity_usage", "database", started.elapsed());
    Ok(usage)
}

fn remove_events(db: &Connection, file_id: i64, earliest: &mut i64) -> anyhow::Result<()> {
    let first: Option<i64> = db
        .prepare_cached("SELECT MIN(timestamp) FROM events WHERE file_id = ?1")?
        .query_row([file_id], |row| row.get(0))?;
    if let Some(first) = first {
        *earliest = (*earliest).min(first);
    }
    db.execute("DELETE FROM events WHERE file_id = ?1", [file_id])?;
    Ok(())
}

fn aggregate(
    db: &Connection,
    mut usage: ActivityUsage,
    from: Option<NaiveDate>,
) -> anyhow::Result<ActivityUsage> {
    let since = if let Some(date) = from {
        let key = date.to_string();
        usage.days.retain(|day| day.date < key);
        // A local midnight may precede UTC midnight by up to a day.
        date.and_time(chrono::NaiveTime::MIN)
            .and_utc()
            .timestamp_millis()
            - 86_400_000
    } else {
        usage.days.clear();
        i64::MIN
    };

    // Fork copies have the same event key (including timestamp). Probe only
    // that key's owners, rather than sorting every historical event by owner.
    let mut stmt = db.prepare(
        "SELECT f.session, e.timestamp, m.name, e.tokens, e.is_turn
         FROM events e
         JOIN files f ON f.id = e.file_id
         LEFT JOIN models m ON m.id = e.model_id
         WHERE e.timestamp >= ?1 AND NOT EXISTS (
           SELECT 1 FROM events other JOIN files owner ON owner.id = other.file_id
           WHERE other.event_key = e.event_key AND other.file_id != e.file_id
             AND (owner.session_created, owner.path) < (f.session_created, f.path)
         )",
    )?;
    let mut rows = stmt.query([since])?;
    let mut days: BTreeMap<NaiveDate, Day> = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let timestamp: i64 = row.get(1)?;
        let Some(date) = DateTime::<Utc>::from_timestamp_millis(timestamp) else {
            continue;
        };
        let date = date.with_timezone(&Local).date_naive();
        if from.is_some_and(|start| date < start) {
            continue;
        }
        let day = days.entry(date).or_default();
        let session = row.get_ref(0)?.as_str()?;
        if !day.sessions.contains(session) {
            day.sessions.insert(session.to_owned());
        }
        if row.get::<_, bool>(4)? {
            day.turns += 1;
            continue;
        }
        let tokens: Option<u64> = row.get(3)?;
        if let Some(tokens) = tokens {
            day.tokens = day
                .tokens
                .checked_add(tokens)
                .ok_or_else(|| anyhow::anyhow!("activity token total overflow"))?;
            day.known_requests += 1;
        } else {
            day.missing_requests += 1;
        }
        if let Some(model) = row.get_ref(2)?.as_str_or_null()? {
            if let Some(entry) = day.models.get_mut(model) {
                *entry += tokens.unwrap_or(0);
            } else {
                day.models.insert(model.to_owned(), tokens.unwrap_or(0));
            }
        }
    }
    usage.days.extend(days.into_iter().map(|(date, day)| {
        ActivityDayUsage {
            date: date.to_string(),
            tokens: (day.known_requests > 0 || day.missing_requests == 0).then_some(day.tokens),
            missing_requests: day.missing_requests,
            sessions: day.sessions.len() as u64,
            turns: day.turns,
            top_model: day
                .models
                .into_iter()
                .max_by(|(ma, a), (mb, b)| a.cmp(b).then_with(|| mb.cmp(ma)))
                .map(|(m, _)| m),
        }
    }));
    Ok(usage)
}

#[derive(Default)]
struct Day {
    tokens: u64,
    known_requests: u64,
    missing_requests: u64,
    sessions: HashSet<String>,
    turns: u64,
    models: BTreeMap<String, u64>,
}

fn session_files(root: &Path) -> std::io::Result<Vec<PathBuf>> {
    let buckets = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut files = Vec::new();
    for bucket in buckets {
        let bucket = bucket?;
        if !bucket.file_type()?.is_dir() {
            continue;
        }
        for entry in std::fs::read_dir(bucket.path())? {
            let entry = entry?;
            let kind = entry.file_type()?;
            let path = entry.path();
            if kind.is_file() && path.extension().is_some_and(|e| e == "jsonl") {
                files.push(path);
            } else if kind.is_dir() {
                // Probe only actual child directories, not a missing sibling
                // directory for every single transcript in the bucket.
                let mut owner = path.as_os_str().to_owned();
                owner.push(".jsonl");
                if Path::new(&owner).is_file() {
                    collect_children(&path, &mut files)?;
                }
            }
        }
    }
    Ok(files)
}

fn collect_children(dir: &Path, files: &mut Vec<PathBuf>) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() {
            collect_children(&entry.path(), files)?;
        } else if kind.is_file() && entry.path().extension().is_some_and(|e| e == "jsonl") {
            files.push(entry.path());
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct Entry {
    #[serde(rename = "type")]
    kind: String,
    id: Option<String>,
    timestamp: Option<Value>,
    message: Option<Message>,
    #[serde(rename = "customType")]
    custom_type: Option<String>,
    usage: Option<Value>,
    model: Option<String>,
    provider: Option<String>,
}
#[derive(Deserialize)]
struct Message {
    role: String,
    timestamp: Option<Value>,
    provider: Option<String>,
    model: Option<String>,
    usage: Option<Value>,
    #[serde(rename = "toolCallId")]
    tool_call_id: Option<String>,
    #[serde(rename = "toolName")]
    tool_name: Option<String>,
}
struct Event {
    key: String,
    timestamp: i64,
    model: Option<String>,
    tokens: Option<u64>,
    is_turn: bool,
}

fn read_owner_header(path: &Path, root: &Path) -> anyhow::Result<(String, String, bool)> {
    let mut owner = path.to_path_buf();
    while owner.parent().and_then(Path::parent) != Some(root) {
        let Some(parent) = owner.parent() else {
            anyhow::bail!("session outside root");
        };
        let mut name = parent.as_os_str().to_os_string();
        name.push(".jsonl");
        owner = PathBuf::from(name);
    }
    let nested = owner != path;
    let header = super::parse::read_head(&owner)?;
    let session = header
        .as_ref()
        .map(|h| h.id.clone())
        .unwrap_or_else(|| owner.to_string_lossy().into_owned());
    let created = header.map(|h| h.created_at).unwrap_or_default();
    Ok((session, created, nested))
}

struct ScanInput {
    file: File,
    hash: digest::Context,
    lines: u64,
    offset: u64,
}

impl ScanInput {
    fn open(path: &Path) -> std::io::Result<Self> {
        Ok(Self {
            file: File::open(path)?,
            hash: digest::Context::new(&digest::SHA256),
            lines: 0,
            offset: 0,
        })
    }

    fn resume(
        &mut self,
        db: &Connection,
        id: i64,
        size: u64,
        session: &str,
        created: &str,
    ) -> anyhow::Result<bool> {
        let cursor = db
            .prepare_cached(
                "SELECT c.lines, c.digest FROM activity_cursors c JOIN files f ON c.file_id = f.id
                 WHERE f.id = ?1 AND f.session = ?2 AND f.session_created = ?3",
            )?
            .query_row(params![id, session, created], |row| {
                Ok((row.get::<_, u64>(0)?, row.get::<_, Vec<u8>>(1)?))
            })
            .optional()?;
        let Some((lines, expected)) = cursor else {
            return Ok(false);
        };
        // A growing file can still be a rewrite. Validate all previous bytes
        // without JSON parsing, even for an edit in the middle of a large line.
        let mut prefix = BufReader::with_capacity(256 * 1024, (&mut self.file).take(size));
        loop {
            let bytes = prefix.fill_buf()?;
            if bytes.is_empty() {
                break;
            }
            self.hash.update(bytes);
            let n = bytes.len();
            prefix.consume(n);
        }
        if self.hash.clone().finish().as_ref() == expected.as_slice() {
            self.lines = lines;
            self.offset = size;
            return Ok(true);
        }
        self.file.rewind()?;
        self.hash = digest::Context::new(&digest::SHA256);
        Ok(false)
    }
}

fn scan_file(
    path: &Path,
    mut input: ScanInput,
    size: u64,
    nested: bool,
    mut emit: impl FnMut(Event) -> anyhow::Result<()>,
) -> anyhow::Result<Option<(u64, digest::Digest)>> {
    // Bound to the signature's snapshot; an appended partial record is retried
    // after its size/mtime changes. Reuse the line buffer, including for images.
    let mut reader = BufReader::with_capacity(256 * 1024, input.file.take(size - input.offset));
    let mut line = Vec::new();
    let mut line_number = input.lines;
    let mut terminated = false;
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            break;
        }
        terminated = line.last() == Some(&b'\n');
        input.hash.update(&line);
        line_number += 1;
        // A final complete JSON record is valid even without a newline.
        // Deserialize accounting fields only; serde skips message text/images.
        let Ok(entry) = serde_json::from_slice::<Entry>(&line) else {
            continue;
        };
        if entry.kind == "session" {
            continue;
        }
        let is_skill =
            entry.kind == "custom_message" && entry.custom_type.as_deref() == Some("skill-prompt");
        let message = entry.message.as_ref();
        let metering = entry.kind == "model_usage";
        let role = if metering {
            "model_usage"
        } else if is_skill {
            "user"
        } else {
            if entry.kind != "message" {
                continue;
            }
            match message.map(|m| m.role.as_str()) {
                Some("assistant") => "assistant",
                Some("user") => "user",
                _ => continue,
            }
        };
        // A subagent's prompt is not a new user interaction. Legacy user-role
        // tool results likewise must not inflate the turn count.
        if role == "user"
            && (nested
                || message.is_some_and(|m| m.tool_call_id.is_some() || m.tool_name.is_some()))
        {
            continue;
        }
        let Some(timestamp) = message
            .and_then(|m| m.timestamp.as_ref())
            .and_then(parse_timestamp)
            .or_else(|| entry.timestamp.as_ref().and_then(parse_timestamp))
        else {
            continue;
        };
        if timestamp < 1_577_836_800_000 {
            continue;
        }
        let provider = message
            .and_then(|m| m.provider.as_deref())
            .or(entry.provider.as_deref())
            .unwrap_or("");
        let model = message
            .and_then(|m| m.model.as_deref())
            .or(entry.model.as_deref());
        let key = match entry.id {
            Some(id) => serde_json::to_string(&(role, id, timestamp, provider, model))?,
            None => format!("{}:{line_number}", path.display()),
        };
        let tokens = message
            .and_then(|m| m.usage.as_ref())
            .or(entry.usage.as_ref())
            .and_then(usage_tokens);
        let model = model.map(|m| {
            if provider.is_empty() || m.contains('/') {
                m.to_string()
            } else {
                format!("{provider}/{m}")
            }
        });
        emit(Event {
            key,
            timestamp,
            model,
            tokens,
            is_turn: role == "user",
        })?;
    }
    // A valid unterminated final record still counts, but any further write
    // must reparse it (and likewise an unfinished JSON record).
    Ok(terminated.then(|| (line_number, input.hash.finish())))
}

fn parse_timestamp(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        DateTime::parse_from_rfc3339(value.as_str()?)
            .ok()
            .map(|d| d.timestamp_millis())
    })
}

/// Upstream normalizeAssistantUsage: reported total wins; otherwise input +
/// output + cache read/write + orchestration. A wholly absent usage stays unknown.
fn usage_tokens(usage: &Value) -> Option<u64> {
    if let Some(total) = usage.get("totalTokens").and_then(Value::as_u64) {
        return (total <= i64::MAX as u64).then_some(total);
    }
    let keys = ["input", "output", "cacheRead", "cacheWrite"];
    if !keys.iter().any(|key| usage.get(*key).is_some()) {
        return None;
    }
    let mut total = 0u64;
    for key in keys {
        total = total.checked_add(match usage.get(key) {
            Some(v) => v.as_u64()?,
            None => 0,
        })?;
    }
    if let Some(orchestration) = usage.get("orchestration") {
        for key in ["input", "output", "cacheRead"] {
            total = total.checked_add(match orchestration.get(key) {
                Some(v) => v.as_u64()?,
                None => 0,
            })?;
        }
    }
    // SQLite stores signed integers; reject impossible values instead of wrapping.
    (total <= i64::MAX as u64).then_some(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn append_preserves_idless_rows_and_larger_rewrites_replace_the_prefix() {
        use std::io::Write;
        let (dir, root, cache) = fixture();
        let path = root.join("repo/main.jsonl");
        let old = "2026-04-01T12:00:00Z";
        let recent = "2026-10-01T12:00:00Z";
        let idless = |ts: &str, tokens: u64| json!({"type":"model_usage","timestamp":ts,"usage":{"totalTokens":tokens}});
        write(&path, "s", old, &[idless(old, 20), idless(recent, 30)]);
        let read = || {
            load_from(&root, &cache)
                .unwrap()
                .days
                .into_iter()
                .map(|day| day.tokens.unwrap())
                .collect::<Vec<_>>()
        };
        assert_eq!(read(), [20, 30]);
        let mut out = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        writeln!(out, "{}", idless(recent, 40)).unwrap();
        assert_eq!(read(), [20, 70]);
        writeln!(out, "{}", idless(old, 50)).unwrap();
        assert_eq!(read(), [70, 70]);
        drop(out);
        write(
            &path,
            "s",
            old,
            &[
                idless(old, 80),
                idless(recent, 30),
                idless(recent, 40),
                idless(old, 50),
                idless(recent, 10),
            ],
        );
        assert_eq!(read(), [130, 80]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn deleting_the_first_fork_owner_reveals_the_next_owners_usage() {
        let (dir, root, cache) = fixture();
        let main = root.join("repo/a.jsonl");
        let fork = root.join("repo/b.jsonl");
        let ts = "2026-10-01T12:00:00Z";
        write(
            &main,
            "s",
            ts,
            &[request("a", ts, json!({"totalTokens":5}))],
        );
        write(
            &fork,
            "f",
            ts,
            &[request("a", ts, json!({"totalTokens":8}))],
        );
        assert_eq!(load_from(&root, &cache).unwrap().days[0].tokens, Some(5));
        std::fs::remove_file(main).unwrap();
        assert_eq!(load_from(&root, &cache).unwrap().days[0].tokens, Some(8));
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn fixture() -> (PathBuf, PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("ompws-activity-{}", uuid::Uuid::new_v4()));
        let root = dir.join("sessions");
        let bucket = root.join("repo");
        std::fs::create_dir_all(&bucket).unwrap();
        (dir.clone(), root, dir.join("cache.sqlite"))
    }
    fn write(path: &Path, id: &str, created: &str, entries: &[Value]) {
        let mut body = format!(
            "{}\n",
            json!({"type":"session","id":id,"timestamp":created})
        );
        for entry in entries {
            body.push_str(&format!("{entry}\n"));
        }
        std::fs::write(path, body).unwrap();
    }
    fn request(id: &str, ts: &str, usage: Value) -> Value {
        json!({"type":"message","id":id,"timestamp":ts,"message":{"role":"assistant","provider":"test","model":"model","usage":usage}})
    }
    #[test]
    fn unchanged_watch_revision_skips_disk_and_invalidations_see_external_writes() {
        let (dir, root, cache) = fixture();
        let path = root.join("repo/external.jsonl");
        let ts = "2026-10-01T12:00:00Z";
        let mut previous = None;
        let mut read = |revision| {
            load_cached(
                &mut previous,
                root.clone(),
                cache.clone(),
                "today".into(),
                revision,
            )
            .unwrap()
        };
        write(
            &path,
            "s",
            ts,
            &[request("one", ts, json!({"totalTokens":10}))],
        );
        assert_eq!(read(Some(1)).days[0].tokens, Some(10));
        std::fs::remove_file(&path).unwrap();
        // Without a new watcher revision, even removal isn't probed.
        assert_eq!(read(Some(1)).days[0].tokens, Some(10));
        assert!(read(Some(2)).days.is_empty());
        write(
            &path,
            "s",
            ts,
            &[request("two", ts, json!({"totalTokens":25}))],
        );
        assert_eq!(read(None).days[0].tokens, Some(25));
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn normalizes_totals_cache_and_unknown_usage() {
        assert_eq!(
            usage_tokens(&json!({"totalTokens":10,"input":5,"cacheRead":100})),
            Some(10)
        );
        assert_eq!(
            usage_tokens(
                &json!({"input":2,"output":3,"cacheRead":4,"cacheWrite":5,"orchestration":{"input":6,"output":7,"cacheRead":8}})
            ),
            Some(35)
        );
        assert_eq!(usage_tokens(&json!({"input":0,"output":0})), Some(0));
        assert_eq!(usage_tokens(&json!({})), None);
        assert_eq!(usage_tokens(&json!({"input":-1})), None);
    }
    #[test]
    fn indexes_request_dates_deduplicates_forks_and_replaces_changes() {
        let (dir, root, cache) = fixture();
        let first = root.join("repo/a.jsonl");
        let second = root.join("repo/b.jsonl");
        let ts = "2026-10-01T12:00:00Z";
        let local_day = DateTime::parse_from_rfc3339(ts)
            .unwrap()
            .with_timezone(&Local)
            .format("%Y-%m-%d")
            .to_string();
        let user = json!({"type":"message","id":"u1","timestamp":ts,"message":{"role":"user"}});
        let one = request("a1", ts, json!({"input":100,"output":20,"cacheRead":80}));
        write(
            &first,
            "original",
            "2026-10-01T00:00:00Z",
            &[user.clone(), one.clone()],
        );
        write(
            &second,
            "fork",
            "2026-10-02T00:00:00Z",
            &[
                user,
                one,
                request("a2", "2026-10-03T12:00:00Z", json!({"totalTokens":50})),
            ],
        );
        let usage = load_from(&root, &cache).unwrap();
        let day = usage.days.iter().find(|d| d.date == local_day).unwrap();
        assert_eq!((day.tokens, day.sessions, day.turns), (Some(200), 1, 1));
        assert_eq!(day.top_model.as_deref(), Some("test/model"));
        assert_eq!(
            usage.days.iter().map(|d| d.tokens.unwrap()).sum::<u64>(),
            250
        );
        // Opening a fresh connection must reuse the same persisted accounting.
        assert_eq!(
            load_from(&root, &cache)
                .unwrap()
                .days
                .iter()
                .map(|d| d.tokens.unwrap())
                .sum::<u64>(),
            250
        );
        write(
            &second,
            "fork",
            "2026-10-02T00:00:00Z",
            &[request(
                "a2",
                "2026-10-03T12:00:00Z",
                json!({"totalTokens":75}),
            )],
        );
        assert_eq!(
            load_from(&root, &cache)
                .unwrap()
                .days
                .iter()
                .map(|d| d.tokens.unwrap())
                .sum::<u64>(),
            275
        );
        std::fs::remove_file(first).unwrap();
        let usage = load_from(&root, &cache).unwrap();
        assert_eq!(usage.days.len(), 1);
        assert_eq!(usage.days[0].tokens, Some(75));
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn missing_usage_does_not_become_zero_and_partial_append_is_retried() {
        use std::io::Write;
        let (dir, root, cache) = fixture();
        let file = root.join("repo/a.jsonl");
        write(
            &file,
            "s",
            "2026-10-01T00:00:00Z",
            &[request("a", "2026-10-01T12:00:00Z", Value::Null)],
        );
        assert_eq!(load_from(&root, &cache).unwrap().days[0].tokens, None);
        let entry = format!(
            "{}\n",
            request("b", "2026-10-02T12:00:00Z", json!({"totalTokens":42}))
        );
        let mut out = std::fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap();
        out.write_all(&entry.as_bytes()[..20]).unwrap();
        assert_eq!(load_from(&root, &cache).unwrap().days.len(), 1);
        out.write_all(&entry.as_bytes()[20..]).unwrap();
        let usage = load_from(&root, &cache).unwrap();
        assert_eq!(usage.days.len(), 2);
        assert_eq!(usage.days[1].tokens, Some(42));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn includes_child_and_metered_usage_without_inflating_user_turns() {
        let (dir, root, cache) = fixture();
        let main = root.join("repo/a.test.jsonl");
        let child_dir = main.with_extension("");
        std::fs::create_dir_all(&child_dir).unwrap();
        let ts = "2026-10-01T12:00:00Z";
        let user = json!({"type":"message","id":"user","timestamp":ts,"message":{"role":"user"}});
        let tool = json!({"type":"message","id":"tool","timestamp":ts,"message":{"role":"user","toolCallId":"call"}});
        let metered = json!({"type":"model_usage","id":"meter","timestamp":ts,"provider":"test","model":"meter","usage":{"totalTokens":400}});
        write(
            &main,
            "main",
            ts,
            &[
                user.clone(),
                tool,
                metered,
                request("known", ts, json!({"totalTokens":100})),
                request("missing", ts, Value::Null),
            ],
        );
        write(
            &child_dir.join("agent.jsonl"),
            "child",
            ts,
            &[
                user,
                request("child-answer", ts, json!({"totalTokens":200})),
            ],
        );
        let usage = load_from(&root, &cache).unwrap();
        assert_eq!(usage.days.len(), 1);
        let day = &usage.days[0];
        assert_eq!(
            (day.tokens, day.missing_requests, day.sessions, day.turns),
            (Some(700), 1, 1, 1)
        );
        assert_eq!(day.top_model.as_deref(), Some("test/meter"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn uses_request_time_and_accepts_complete_final_record() {
        let (dir, root, cache) = fixture();
        let file = root.join("repo/a.jsonl");
        let actual = 1_792_000_000_000i64;
        let mut event = request("request", "2026-01-01T12:00:00Z", json!({"totalTokens":42}));
        event["message"]["timestamp"] = json!(actual);
        write(&file, "main", "2026-01-01T00:00:00Z", &[]);
        use std::io::Write;
        std::fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap()
            .write_all(event.to_string().as_bytes())
            .unwrap();
        let usage = load_from(&root, &cache).unwrap();
        let expected = DateTime::<Utc>::from_timestamp_millis(actual)
            .unwrap()
            .with_timezone(&Local)
            .format("%Y-%m-%d")
            .to_string();
        assert_eq!(usage.days[0].date, expected);
        assert_eq!(usage.days[0].tokens, Some(42));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn migrates_v1_schema_to_v2_with_incremental_vacuum() {
        let (dir, root, cache) = fixture();
        let file = root.join("repo/a.jsonl");
        let ts = "2026-10-01T12:00:00Z";
        let local_day = DateTime::parse_from_rfc3339(ts)
            .unwrap()
            .with_timezone(&Local)
            .format("%Y-%m-%d")
            .to_string();
        write(
            &file,
            "main",
            "2026-10-01T00:00:00Z",
            &[
                json!({"type":"message","id":"u1","timestamp":ts,"message":{"role":"user"}}),
                request("a1", ts, json!({"totalTokens":123})),
            ],
        );
        {
            let legacy = Connection::open(&cache).unwrap();
            legacy
                .execute_batch(
                    "PRAGMA journal_mode=WAL;
                     CREATE TABLE files (
                       path TEXT PRIMARY KEY, size INTEGER NOT NULL, modified TEXT NOT NULL
                     );
                     CREATE TABLE events (
                       file TEXT NOT NULL, event_key TEXT NOT NULL, session TEXT NOT NULL,
                       session_created TEXT NOT NULL, timestamp INTEGER NOT NULL,
                       model TEXT, tokens INTEGER, is_turn INTEGER NOT NULL,
                       PRIMARY KEY(file, event_key)
                     );
                     INSERT INTO files (path, size, modified) VALUES ('stale.jsonl', 1, '0');
                     INSERT INTO events (file, event_key, session, session_created, timestamp, model, tokens, is_turn)
                       VALUES ('stale.jsonl', 'k1', 'stale', '2026-01-01T00:00:00Z', 1767225600000, 'old/model', 999, 0);
                     PRAGMA user_version=1;",
                )
                .unwrap();
        }
        let usage = load_from(&root, &cache).unwrap();
        assert_eq!(usage.days.len(), 1);
        let day = &usage.days[0];
        assert_eq!(day.date, local_day);
        assert_eq!((day.tokens, day.sessions, day.turns), (Some(123), 1, 1));
        assert_eq!(day.top_model.as_deref(), Some("test/model"));

        let migrated = Connection::open(&cache).unwrap();
        let version: u32 = migrated
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        let auto_vacuum: u32 = migrated
            .query_row("PRAGMA auto_vacuum", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, 2);
        assert_eq!(auto_vacuum, 2);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
