//! SQLite open + migrations (docs/ARCHITECTURE.md §6).

use rusqlite::Connection;

use crate::contracts::Settings;
use crate::paths;

const SCHEMA_V1: &str = "
CREATE TABLE workspaces(id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE session_meta(
  session_id TEXT PRIMARY KEY, file_path TEXT, custom_name TEXT, label TEXT,
  pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
  parent_session_id TEXT, fork_depth INTEGER NOT NULL DEFAULT 0,
  workspace_id TEXT, unread INTEGER NOT NULL DEFAULT 0, pending_kind TEXT, pending_since TEXT,
  accepted_at TEXT, last_seen_at TEXT, suspended INTEGER NOT NULL DEFAULT 0, created_by_app INTEGER NOT NULL DEFAULT 0,
  seq INTEGER);
CREATE TABLE todos(id TEXT PRIMARY KEY, kind TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, session_id TEXT,
  title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL DEFAULT '{}', priority INTEGER NOT NULL DEFAULT 0,
  dedupe_key TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE backlog(id TEXT PRIMARY KEY, text TEXT NOT NULL, kind TEXT NOT NULL, refs TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL,
  target_session_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE summaries(session_id TEXT PRIMARY KEY, summary TEXT NOT NULL, upto_offset INTEGER NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE mobile_devices(token_hash TEXT PRIMARY KEY, name TEXT, created_at TEXT NOT NULL, last_seen_at TEXT);
CREATE TABLE pairing_codes(code TEXT PRIMARY KEY, expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0);
";

/// Apply standard SQLite connection pragmas (WAL, NORMAL sync, memory temp store,
/// 4 MiB page cache, foreign keys, 5s busy timeout).
pub(crate) fn configure_connection(conn: &Connection) -> rusqlite::Result<()> {
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.pragma_update(None, "cache_size", -4000)?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    Ok(())
}

/// Open (creating if needed) the app database and run pending migrations.
pub fn open() -> rusqlite::Result<Connection> {
    let conn = Connection::open(paths::db_path())?;
    configure_connection(&conn)?;
    migrate(&conn)?;
    Ok(conn)
}

/// Run one migration step atomically: every statement and the `user_version`
/// bump commit together. An interrupted upgrade therefore either leaves the old
/// version fully in place (and is retried next launch) or is fully applied —
/// never a half-applied schema that fails on the retry (`duplicate column`).
fn step(conn: &Connection, version: u32, sql: &str) -> rusqlite::Result<()> {
    step_with(conn, version, |tx| tx.execute_batch(sql))
}

/// [`step`] for a migration whose statements are chosen at runtime.
fn step_with(
    conn: &Connection,
    version: u32,
    apply: impl FnOnce(&rusqlite::Transaction<'_>) -> rusqlite::Result<()>,
) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    apply(&tx)?;
    tx.pragma_update(None, "user_version", version)?;
    tx.commit()
}

pub(crate) fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let version: u32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version < 1 {
        step(conn, 1, SCHEMA_V1)?;
    }
    // v2: sessions whose worktree dir was deleted can be resumed in the repo's
    // main directory; the chosen cwd is persisted here (§6).
    if version < 2 {
        step(
            conn,
            2,
            "ALTER TABLE session_meta ADD COLUMN cwd_override TEXT;",
        )?;
    }
    // v3: scheduled tasks (schedules and schedule_runs tables).
    if version < 3 {
        step(
            conn,
            3,
            "CREATE TABLE schedules(
               id TEXT PRIMARY KEY,
               name TEXT NOT NULL,
               prompt TEXT NOT NULL,
               cwd TEXT NOT NULL,
               run_mode TEXT NOT NULL DEFAULT 'local',
               cadence TEXT NOT NULL,
               model TEXT,
               thinking TEXT,
               approval_mode TEXT,
               enabled INTEGER NOT NULL DEFAULT 1,
               next_run_at TEXT,
               last_run_at TEXT,
               created_at TEXT NOT NULL,
               updated_at TEXT NOT NULL
             );
             CREATE TABLE schedule_runs(
               id TEXT PRIMARY KEY,
               schedule_id TEXT NOT NULL,
               session_id TEXT,
               status TEXT NOT NULL,
               started_at TEXT NOT NULL,
               finished_at TEXT,
               summary TEXT,
               FOREIGN KEY(schedule_id) REFERENCES schedules(id) ON DELETE CASCADE
             );
             CREATE INDEX idx_schedule_runs_schedule_id ON schedule_runs(schedule_id, started_at DESC);",
        )?;
    }
    // v4: backlog items remember their project directory.
    if version < 4 {
        step(conn, 4, "ALTER TABLE backlog ADD COLUMN project_dir TEXT;")?;
    }
    // v5: privacy placeholders (secret entries, alias placeholders, session links).
    if version < 5 {
        step(
            conn,
            5,
            "CREATE TABLE secret_entries(
               id TEXT PRIMARY KEY,
               value TEXT NOT NULL UNIQUE,
               label TEXT,
               placeholder TEXT NOT NULL UNIQUE,
               risk TEXT NOT NULL,
               track INTEGER NOT NULL DEFAULT 1,
               in_library INTEGER NOT NULL DEFAULT 0,
               library_prompted INTEGER NOT NULL DEFAULT 0,
               created_at TEXT NOT NULL
             );
             CREATE TABLE secret_aliases(placeholder TEXT PRIMARY KEY, entry_id TEXT NOT NULL);
             CREATE TABLE session_secrets(session_id TEXT NOT NULL, entry_id TEXT NOT NULL, PRIMARY KEY(session_id, entry_id));",
        )?;
    }
    // v6: per-session "protect only from here" cutoff (epoch ms; NULL = whole history).
    if version < 6 {
        step(
            conn,
            6,
            "ALTER TABLE session_secrets ADD COLUMN since_ms INTEGER;",
        )?;
    }
    // v7: schedules can stop repeating at an absolute instant (`Schedule.endAt`).
    if version < 7 {
        step(conn, 7, "ALTER TABLE schedules ADD COLUMN end_at TEXT;")?;
    }
    // v8: schedules gain an inbox policy (`notify`) and session-reuse flag
    // (`new_chat_each_run`); pre-existing rows keep the "every run notifies +
    // fresh session" behavior.
    if version < 8 {
        step(
            conn,
            8,
            "ALTER TABLE schedules ADD COLUMN notify TEXT NOT NULL DEFAULT 'all';
             ALTER TABLE schedules ADD COLUMN new_chat_each_run INTEGER NOT NULL DEFAULT 1;",
        )?;
    }
    // v9: schedules gain a run cap (`max_runs`, NULL = unlimited) and a counter
    // of runs started so far (`runs_done`); `max_runs` is ignored for `once`.
    if version < 9 {
        step(
            conn,
            9,
            "ALTER TABLE schedules ADD COLUMN max_runs INTEGER;
             ALTER TABLE schedules ADD COLUMN runs_done INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    // v10: spaces (modes). A session/workspace belongs to exactly one mode;
    // pre-existing rows are 'code'. `session_meta.group_id` files a global-
    // workspace session under a `session_groups` entry of the same mode.
    // `workspaces` is rebuilt so uniqueness is (path, mode) — the same disk
    // directory may be a project in several modes.
    if version < 10 {
        step(
            conn,
            10,
            "CREATE TABLE workspaces_new(
               id TEXT PRIMARY KEY, path TEXT NOT NULL, name TEXT NOT NULL,
               kind TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0,
               mode TEXT NOT NULL DEFAULT 'code', created_at TEXT NOT NULL,
               UNIQUE(path, mode));
             INSERT INTO workspaces_new(id, path, name, kind, sort, mode, created_at)
               SELECT id, path, name, kind, sort, 'code', created_at FROM workspaces;
             DROP TABLE workspaces;
             ALTER TABLE workspaces_new RENAME TO workspaces;
             ALTER TABLE session_meta ADD COLUMN mode TEXT NOT NULL DEFAULT 'code';
             ALTER TABLE session_meta ADD COLUMN group_id TEXT;
             CREATE TABLE session_groups(
               id TEXT PRIMARY KEY, mode TEXT NOT NULL, name TEXT NOT NULL,
               sort INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);",
        )?;
    }
    // v11: 通用对话 (`chat`) becomes a standalone space. The single global
    // workspace (`global`) belongs to it; the per-mode globals introduced in v10
    // (`global:<mode>`) are dropped (their dirs stay on disk) and every session
    // group moves to `chat`. Grouped sessions are global-workspace sessions, so
    // they become `chat` too; every other global-dir session is derived as
    // `chat` at scan time (cwd under the global dir).
    if version < 11 {
        step(
            conn,
            11,
            "UPDATE workspaces SET mode = 'chat' WHERE id = 'global';
             DELETE FROM workspaces WHERE kind = 'global' AND id <> 'global';
             UPDATE session_groups SET mode = 'chat';
             UPDATE session_meta SET mode = 'chat' WHERE group_id IS NOT NULL;",
        )?;
    }
    // v12: the supervisor feature is gone; drop its leftover todo rows.
    if version < 12 {
        step(
            conn,
            12,
            "DELETE FROM todos WHERE kind = 'suggestion' OR source = 'supervisor';",
        )?;
    }
    // v13: bulk model replace keeps its undo log (newest 10 records).
    if version < 13 {
        step(
            conn,
            13,
            "CREATE TABLE IF NOT EXISTS model_replace_log(
               id TEXT PRIMARY KEY,
               created_at TEXT NOT NULL,
               from_model TEXT NOT NULL,
               to_model TEXT NOT NULL,
               edits TEXT NOT NULL,
               undone_at TEXT
             );",
        )?;
    }
    // v14: `session_meta.kind` distinguishes side chats ('side') from full
    // fork copies ('fork'); NULL = ordinary (legacy side chats are derived in
    // the catalog projection from fork_depth + created_by_app).
    if version < 14 {
        step_with(conn, 14, |tx| {
            // Guard: downgrade-and-rerun flows (and tests) re-enter with the column present.
            let has_kind = tx
                .prepare("PRAGMA table_info(session_meta)")?
                .query_map([], |r| r.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()?
                .iter()
                .any(|c| c == "kind");
            if !has_kind {
                tx.execute_batch("ALTER TABLE session_meta ADD COLUMN kind TEXT;")?;
            }
            Ok(())
        })?;
    }
    // v15: persisted app-local thread rows (slash-command echoes / result cards,
    // retry and compaction notices), one JSON array per session.
    if version < 15 {
        step(
            conn,
            15,
            "CREATE TABLE IF NOT EXISTS local_rows(
               session_id TEXT PRIMARY KEY,
               rows TEXT NOT NULL,
               updated_at TEXT NOT NULL
             );",
        )?;
    }
    // v16: `session_meta.created_by_app` (column exists since v1) now marks every
    // app-owned session, not only forks/side chats. Backfill rows that show app
    // involvement (space/group/kind set, or viewed/accepted in the app); other
    // legacy rows are treated as plain-CLI until the app opens/continues them.
    if version < 16 {
        step(
            conn,
            16,
            "UPDATE session_meta SET created_by_app = 1
             WHERE created_by_app = 0
               AND (mode <> 'code' OR group_id IS NOT NULL OR kind IS NOT NULL
                    OR last_seen_at IS NOT NULL OR accepted_at IS NOT NULL);",
        )?;
    }
    // v17: role templates, quota switch rules and their switch log.
    if version < 17 {
        step(
            conn,
            17,
            "CREATE TABLE IF NOT EXISTS model_templates(
               id TEXT PRIMARY KEY, name TEXT NOT NULL, roles TEXT NOT NULL,
               is_bottom_line INTEGER NOT NULL DEFAULT 0,
               created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS model_switch_rules(
               id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
               provider TEXT NOT NULL, window_key TEXT NOT NULL, threshold_pct REAL NOT NULL,
               template_id TEXT NOT NULL, auto_revert INTEGER NOT NULL DEFAULT 0,
               revert_threshold_pct REAL, sort INTEGER NOT NULL DEFAULT 0,
               created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS model_switch_log(
               id TEXT PRIMARY KEY, created_at TEXT NOT NULL,
               rule_id TEXT, rule_name TEXT, template_id TEXT NOT NULL, template_name TEXT NOT NULL,
               status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', edits TEXT NOT NULL,
               previous_template_id TEXT, session_results TEXT NOT NULL DEFAULT '[]', undone_at TEXT);",
        )?;
    }
    // v18: templates, rules and log rows belong to one scope: `global` or a project directory.
    if version < 18 {
        step_with(conn, 18, |tx| {
            // Idempotent: a database whose `user_version` was rewound already has the column.
            for table in ["model_templates", "model_switch_rules", "model_switch_log"] {
                let has_scope: bool = tx.query_row(
                    "SELECT COUNT(*) > 0 FROM pragma_table_info(?1) WHERE name = 'scope'",
                    [table],
                    |row| row.get(0),
                )?;
                if !has_scope {
                    tx.execute_batch(&format!(
                        "ALTER TABLE {table} ADD COLUMN scope TEXT NOT NULL DEFAULT 'global';"
                    ))?;
                }
            }
            Ok(())
        })?;
    }
    // v19: backlog soft delete (trash) + the `todo` kind is folded into `idea`.
    if version < 19 {
        step_with(conn, 19, |tx| {
            let has_deleted_at: bool = tx.query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('backlog') WHERE name = 'deleted_at'",
                [],
                |row| row.get(0),
            )?;
            if !has_deleted_at {
                tx.execute_batch("ALTER TABLE backlog ADD COLUMN deleted_at TEXT;")?;
            }
            tx.execute_batch("UPDATE backlog SET kind = 'idea' WHERE kind = 'todo';")?;
            Ok(())
        })?;
    }
    // v20: side-chat lookups (`WHERE parent_session_id = ?`) seek instead of scanning.
    if version < 20 {
        step(
            conn,
            20,
            "CREATE INDEX IF NOT EXISTS idx_session_meta_parent ON session_meta(parent_session_id);",
        )?;
    }
    // v21: Web Push subscriptions of paired phones (one row per push endpoint).
    if version < 21 {
        step(
            conn,
            21,
            "CREATE TABLE IF NOT EXISTS push_subscriptions(
               endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
               token_hash TEXT NOT NULL, created_at TEXT NOT NULL);
             CREATE INDEX IF NOT EXISTS idx_push_subscriptions_device ON push_subscriptions(token_hash);",
        )?;
    }
    // v22: explicitly restored ideas are exempt from automatic finished-item archival
    // until the user explicitly changes their status again.
    if version < 22 {
        step_with(conn, 22, |tx| {
            let has_restored_at: bool = tx.query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('backlog') WHERE name = 'restored_at'",
                [],
                |row| row.get(0),
            )?;
            if !has_restored_at {
                tx.execute_batch("ALTER TABLE backlog ADD COLUMN restored_at TEXT;")?;
            }
            Ok(())
        })?;
    }
    if version < 23 {
        step_with(conn, 23, |tx| {
            let exists: bool = tx.query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('schedules') WHERE name = 'mode'",
                [],
                |row| row.get(0),
            )?;
            if !exists {
                tx.execute_batch(
                    "ALTER TABLE schedules ADD COLUMN mode TEXT NOT NULL DEFAULT 'code';",
                )?;
            }
            Ok(())
        })?;
    }
    if version < 24 {
        step_with(conn, 24, |tx| {
            let has_id: bool = tx.query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('mobile_devices') WHERE name = 'id'",
                [],
                |r| r.get(0),
            )?;
            if !has_id {
                tx.execute_batch("ALTER TABLE mobile_devices ADD COLUMN id TEXT;
                    ALTER TABLE mobile_devices ADD COLUMN user_agent TEXT;
                    UPDATE mobile_devices SET id = lower(hex(randomblob(16))), user_agent = COALESCE(name, 'unknown'),
                        name = CASE
                            WHEN lower(name) LIKE '%iphone%' THEN 'iPhone'
                            WHEN lower(name) LIKE '%ipad%' THEN 'iPad'
                            WHEN lower(name) LIKE '%ipod%' THEN 'iPod'
                            WHEN lower(name) LIKE '%android%' THEN 'Android'
                            ELSE '浏览器' END;
                    CREATE UNIQUE INDEX idx_mobile_devices_id ON mobile_devices(id);")?;
            }
            Ok(())
        })?;
    }
    if version < 25 {
        step_with(conn, 25, |tx| {
            let add_col = |table: &str, col: &str, ddl: &str| -> rusqlite::Result<()> {
                let exists: bool = tx.query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('{table}') WHERE name = '{col}'"),
                    [],
                    |r| r.get(0),
                )?;
                if !exists {
                    tx.execute_batch(ddl)?;
                }
                Ok(())
            };
            add_col(
                "schedules",
                "probe_command",
                "ALTER TABLE schedules ADD COLUMN probe_command TEXT;",
            )?;
            add_col(
                "schedules",
                "probe_description",
                "ALTER TABLE schedules ADD COLUMN probe_description TEXT;",
            )?;
            add_col(
                "schedules",
                "agent_trigger",
                "ALTER TABLE schedules ADD COLUMN agent_trigger TEXT NOT NULL DEFAULT 'always';",
            )?;
            add_col(
                "schedule_runs",
                "phase",
                "ALTER TABLE schedule_runs ADD COLUMN phase TEXT NOT NULL DEFAULT 'agent';",
            )?;
            add_col(
                "schedule_runs",
                "probe_output",
                "ALTER TABLE schedule_runs ADD COLUMN probe_output TEXT;",
            )?;
            Ok(())
        })?;
    }
    if version < 26 {
        step_with(conn, 26, |tx| {
            let exists: bool = tx.query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('schedules') WHERE name = 'overlapPolicy'",
                [],
                |r| r.get(0),
            )?;
            if !exists {
                tx.execute_batch(
                    "ALTER TABLE schedules ADD COLUMN overlapPolicy TEXT NOT NULL DEFAULT 'skip';",
                )?;
            }
            let has_owner: bool = tx.query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('schedule_runs') WHERE name = 'owner_pid'",
                [],
                |r| r.get(0),
            )?;
            if !has_owner {
                tx.execute_batch("ALTER TABLE schedule_runs ADD COLUMN owner_pid INTEGER;")?;
            }
            for (column, ddl) in [
                (
                    "resume_attempt",
                    "ALTER TABLE schedule_runs ADD COLUMN resume_attempt TEXT;",
                ),
                (
                    "resume_owner_pid",
                    "ALTER TABLE schedule_runs ADD COLUMN resume_owner_pid INTEGER;",
                ),
            ] {
                let exists: bool = tx.query_row(
                    &format!("SELECT COUNT(*) > 0 FROM pragma_table_info('schedule_runs') WHERE name = '{column}'"),
                    [], |r| r.get(0),
                )?;
                if !exists {
                    tx.execute_batch(ddl)?;
                }
            }
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS schedule_pending (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
                    scheduled_at TEXT NOT NULL,
                    reason TEXT NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS idx_schedule_pending_schedule ON schedule_pending(schedule_id, id);",
            )?;
            Ok(())
        })?;
    }
    if version < 27 {
        step_with(conn, 27, |tx| {
            // v26 is historical. No task policy becomes the global preference.
            let exists: bool = tx.query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('schedules') WHERE name = 'overlapPolicy'",
                [], |r| r.get(0),
            )?;
            if exists {
                tx.execute_batch("ALTER TABLE schedules DROP COLUMN overlapPolicy;")?;
            }
            Ok(())
        })?;
    }
    if version < 28 {
        step_with(conn, 28, |tx| {
            for (column, ddl) in [
                (
                    "result_mode",
                    "ALTER TABLE schedules ADD COLUMN result_mode TEXT NOT NULL DEFAULT 'structured';",
                ),
                (
                    "invokes_external_model",
                    "ALTER TABLE schedules ADD COLUMN invokes_external_model INTEGER NOT NULL DEFAULT 0;",
                ),
            ] {
                let exists: bool = tx.query_row(
                    &format!(
                        "SELECT COUNT(*) > 0 FROM pragma_table_info('schedules') WHERE name = '{column}'"
                    ),
                    [],
                    |r| r.get(0),
                )?;
                if !exists {
                    tx.execute_batch(ddl)?;
                }
            }
            Ok(())
        })?;
    }
    // v29: workspace filesystem identity (Layer 2) + path alias history for
    // seamless rename/relocation tracking across disk moves.
    if version < 29 {
        step_with(conn, 29, |tx| {
            let has_workspaces: bool = tx.query_row(
                "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'",
                [],
                |r| r.get(0),
            )?;
            if has_workspaces {
                for (col, ddl) in [
                    (
                        "dir_dev",
                        "ALTER TABLE workspaces ADD COLUMN dir_dev INTEGER;",
                    ),
                    (
                        "dir_ino",
                        "ALTER TABLE workspaces ADD COLUMN dir_ino INTEGER;",
                    ),
                ] {
                    let exists: bool = tx.query_row(
                        "SELECT COUNT(*) > 0 FROM pragma_table_info('workspaces') WHERE name = ?1",
                        [col],
                        |r| r.get(0),
                    )?;
                    if !exists {
                        tx.execute_batch(ddl)?;
                    }
                }
            }
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS workspace_aliases(
                   old_path TEXT NOT NULL,
                   mode TEXT NOT NULL,
                   workspace_id TEXT NOT NULL,
                   created_at TEXT NOT NULL,
                   PRIMARY KEY(old_path, mode)
                 );
                 CREATE INDEX IF NOT EXISTS idx_workspace_aliases_ws ON workspace_aliases(workspace_id);",
            )?;
            Ok(())
        })?;
    }
    // v30: indexes for O(log N) `MAX(seq)` on `session_meta`, startup recovery
    // `WHERE status = 'running'` on `schedule_runs`, per-schedule latest-run
    // lookups, and enabled/due schedule filtering.
    if version < 30 {
        step_with(conn, 30, |tx| {
            for (table, col, ddl) in [
                (
                    "session_meta",
                    "seq",
                    "CREATE INDEX IF NOT EXISTS idx_session_meta_seq ON session_meta(seq);",
                ),
                (
                    "schedule_runs",
                    "status",
                    "CREATE INDEX IF NOT EXISTS idx_schedule_runs_status ON schedule_runs(status);",
                ),
                (
                    "schedule_runs",
                    "started_at",
                    "CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule_id ON schedule_runs(schedule_id, started_at DESC);",
                ),
                (
                    "schedules",
                    "next_run_at",
                    "CREATE INDEX IF NOT EXISTS idx_schedules_enabled_next ON schedules(enabled, next_run_at);",
                ),
            ] {
                let has_col: bool = tx.query_row(
                    &format!(
                        "SELECT COUNT(*) > 0 FROM pragma_table_info('{table}') WHERE name = ?1"
                    ),
                    [col],
                    |r| r.get(0),
                )?;
                if has_col {
                    tx.execute_batch(ddl)?;
                }
            }
            Ok(())
        })?;
    }
    // v31: persist isolated worktree repo_root + path + branch on schedule_runs so quiet
    // probes and runs in nested Git repos survive schedule cwd changes and never match a
    // replacement checkout on a different branch at the same path.
    if version < 31 {
        step_with(conn, 31, |tx| {
            for (col, ddl) in [
                (
                    "worktree_repo_root",
                    "ALTER TABLE schedule_runs ADD COLUMN worktree_repo_root TEXT;",
                ),
                (
                    "worktree_path",
                    "ALTER TABLE schedule_runs ADD COLUMN worktree_path TEXT;",
                ),
                (
                    "worktree_branch",
                    "ALTER TABLE schedule_runs ADD COLUMN worktree_branch TEXT;",
                ),
            ] {
                let exists: bool = tx.query_row(
                    "SELECT COUNT(*) > 0 FROM pragma_table_info('schedule_runs') WHERE name = ?1",
                    [col],
                    |r| r.get(0),
                )?;
                if !exists {
                    tx.execute_batch(ddl)?;
                }
            }
            Ok(())
        })?;
    }
    if version < 32 {
        step_with(conn, 32, |tx| {
            for column in ["run_completed_at", "run_request_id"] {
                let exists: bool = tx.query_row(
                    "SELECT COUNT(*) FROM pragma_table_info('backlog') WHERE name = ?1",
                    [column],
                    |r| r.get(0),
                )?;
                if !exists {
                    tx.execute_batch(&format!("ALTER TABLE backlog ADD COLUMN {column} TEXT;"))?;
                }
            }
            tx.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_backlog_run_request ON backlog(run_request_id)
                 WHERE run_request_id IS NOT NULL;",
            )?;
            Ok(())
        })?;
    }
    if version < 33 {
        step_with(conn, 33, |tx| {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('schedules') WHERE name = 'attached_ideas')",
                [],
                |row| row.get(0),
            )?;
            if !exists {
                tx.execute_batch(
                    "ALTER TABLE schedules ADD COLUMN attached_ideas TEXT NOT NULL DEFAULT '[]';",
                )?;
            }
            Ok(())
        })?;
    }
    if version < 34 {
        step_with(conn, 34, |tx| {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('schedules') WHERE name = 'ideas_dispatch_preset_id')",
                [],
                |row| row.get(0),
            )?;
            if !exists {
                tx.execute_batch(
                    "ALTER TABLE schedules ADD COLUMN ideas_dispatch_preset_id TEXT;",
                )?;
            }
            Ok(())
        })?;
    }
    // v35: past ownership conflated creation with takeover. Leave origin
    // unknown rather than backfilling it from app use or process state.
    if version < 35 {
        step_with(conn, 35, |tx| {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('session_meta') WHERE name = 'created_externally')",
                [],
                |row| row.get(0),
            )?;
            if !exists {
                tx.execute_batch(
                    "ALTER TABLE session_meta ADD COLUMN created_externally INTEGER;",
                )?;
            }
            Ok(())
        })?;
    }
    Ok(())
}

/// Load Settings, merging stored keys over `Settings::default()` so missing
/// keys get their documented defaults.
pub fn load_settings(conn: &Connection) -> Settings {
    let stored: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'settings'",
            [],
            |row| row.get(0),
        )
        .ok();
    let Some(json) = stored else {
        return Settings::default();
    };
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&json) else {
        return Settings::default();
    };
    let defaults = serde_json::to_value(Settings::default()).unwrap_or(serde_json::Value::Null);
    if let (serde_json::Value::Object(stored_map), serde_json::Value::Object(default_map)) =
        (&mut value, defaults)
    {
        for (key, default_value) in default_map {
            stored_map.entry(key).or_insert(default_value);
        }
    }
    let mut loaded: Settings = serde_json::from_value(value).unwrap_or_default();
    loaded.ideas_dispatch_presets = crate::backlog::prompt::normalize_dispatch_presets(
        loaded.ideas_dispatch_presets,
        &mut loaded.ideas_dispatch_preset_id,
    );
    loaded
}

/// Read the authoritative preference inside the same transaction as a claim.
/// Decode only this field rather than cloning every application setting.
pub fn load_automation_overlap_policy(
    conn: &Connection,
) -> crate::contracts::AutomationOverlapPolicy {
    #[derive(serde::Deserialize, Default)]
    #[serde(rename_all = "camelCase")]
    struct Policy {
        #[serde(default)]
        automation_overlap_policy: crate::contracts::AutomationOverlapPolicy,
    }
    let stored: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'settings'",
            [],
            |row| row.get(0),
        )
        .ok();
    stored
        .as_deref()
        .and_then(|json| serde_json::from_str::<Policy>(json).ok())
        .unwrap_or_default()
        .automation_overlap_policy
}

/// Persist Settings into the single-row `settings` table.
pub fn save_settings(conn: &Connection, settings: &Settings) -> Result<(), String> {
    let json = serde_json::to_string(settings).map_err(|e| format!("serialize settings: {e}"))?;
    conn.execute(
        "INSERT INTO settings(key, value) VALUES('settings', ?1)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        rusqlite::params![json],
    )
    .map_err(|e| format!("save settings: {e}"))?;
    Ok(())
}

/// Ensure the single global (通用对话) workspace row and its cwd dir exist
/// (§3, §A): id `global`, `~/.vecway/global`, owned by the `chat` space.
pub fn ensure_global_workspace(conn: &Connection) -> rusqlite::Result<()> {
    let dir = crate::paths::global_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path_str = dir.to_string_lossy();
    conn.execute(
        "INSERT INTO workspaces(id, path, name, kind, sort, mode, created_at)
		 VALUES(?1, ?2, '🌐 全局', 'global', -1, 'chat', ?3)
		 ON CONFLICT DO NOTHING",
        rusqlite::params![
            crate::contracts::GLOBAL_WORKSPACE_ID,
            path_str.as_ref(),
            chrono::Utc::now().to_rfc3339()
        ],
    )?;
    conn.execute(
        "UPDATE workspaces SET path = ?2 WHERE id = ?1 AND path <> ?2",
        rusqlite::params![crate::contracts::GLOBAL_WORKSPACE_ID, path_str.as_ref()],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrate_v35_does_not_infer_origin_of_already_owned_sessions() {
        use crate::catalog::store::{load_meta_row, mark_created_by_app};

        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch(
            "ALTER TABLE session_meta DROP COLUMN created_externally;
             INSERT INTO session_meta(session_id, created_by_app) VALUES ('owned', 1), ('cli', 0);
             PRAGMA user_version = 34;",
        )
        .unwrap();
        migrate(&conn).unwrap();
        let version: u32 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert!(version >= 35);
        for id in ["owned", "cli"] {
            mark_created_by_app(&conn, id, true).unwrap();
        }
        let owned = load_meta_row(&conn, "owned");
        assert!(owned.created_by_app);
        assert_eq!(owned.external_origin(), None);
        let cli = load_meta_row(&conn, "cli");
        assert!(cli.created_by_app);
        assert_eq!(cli.external_origin(), Some(true));
    }

    #[test]
    fn migrate_v25_to_v27_defaults_settings_and_preserves_runs() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch(
            "DROP TABLE schedule_pending;
             ALTER TABLE schedule_runs DROP COLUMN owner_pid;
             ALTER TABLE schedule_runs DROP COLUMN resume_attempt;
             ALTER TABLE schedule_runs DROP COLUMN resume_owner_pid;
             INSERT INTO schedules(id, name, prompt, cwd, cadence, created_at, updated_at)
             VALUES('old', 'old', 'prompt', '/tmp', '{\"kind\":\"interval\",\"minutes\":30}', 't', 't');
             INSERT INTO schedule_runs(id, schedule_id, status, started_at)
             VALUES('old-run', 'old', 'running', 't');",
        ).unwrap();
        conn.pragma_update(None, "user_version", 25).unwrap();
        migrate(&conn).unwrap();
        let has_policy: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('schedules') WHERE name = 'overlapPolicy'",
            [], |r| r.get(0),
        ).unwrap();
        assert!(!has_policy);
        assert_eq!(
            load_settings(&conn).automation_overlap_policy,
            crate::contracts::AutomationOverlapPolicy::Skip
        );
        let owner: Option<u32> = conn
            .query_row(
                "SELECT owner_pid FROM schedule_runs WHERE id = 'old-run'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(owner, None);
        conn.execute("INSERT INTO schedule_pending(schedule_id, scheduled_at, reason) VALUES('old', 't', 'waiting')", []).unwrap();
        assert_eq!(
            conn.query_row("SELECT count(*) FROM schedule_pending", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn migrate_v27_discards_no_accepted_work_and_inherits_no_task_policy() {
        use crate::contracts::AutomationOverlapPolicy;
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch(
            "ALTER TABLE schedules ADD COLUMN overlapPolicy TEXT NOT NULL DEFAULT 'parallel';
             INSERT INTO schedules(id, name, prompt, cwd, cadence, created_at, updated_at)
             VALUES('legacy', 'legacy', 'prompt', '/tmp', '{\"kind\":\"interval\",\"minutes\":30}', 't', 't');
             INSERT INTO schedule_runs(id, schedule_id, status, started_at)
             VALUES('running', 'legacy', 'running', 't');
             INSERT INTO schedule_pending(schedule_id, scheduled_at, reason)
             VALUES('legacy', 'first', 'waiting'), ('legacy', 'second', 'waiting');",
        ).unwrap();
        conn.pragma_update(None, "user_version", 26).unwrap();
        migrate(&conn).unwrap();
        assert_eq!(
            load_settings(&conn).automation_overlap_policy,
            AutomationOverlapPolicy::Skip
        );
        assert_eq!(
            load_automation_overlap_policy(&conn),
            AutomationOverlapPolicy::Skip
        );
        let pending: Vec<String> = conn
            .prepare("SELECT scheduled_at FROM schedule_pending ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(pending, ["first", "second"]);
        assert_eq!(
            conn.query_row(
                "SELECT status FROM schedule_runs WHERE id = 'running'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "running"
        );
        let has_policy: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('schedules') WHERE name = 'overlapPolicy'",
            [], |r| r.get(0),
        ).unwrap();
        assert!(!has_policy);
        // The removal is idempotent even if only the schema version is rewound.
        conn.pragma_update(None, "user_version", 26).unwrap();
        migrate(&conn).unwrap();
        assert_eq!(
            conn.query_row("SELECT count(*) FROM schedule_pending", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
    }

    #[test]
    fn global_automation_policy_defaults_and_round_trips_without_changing_other_settings() {
        use crate::contracts::AutomationOverlapPolicy;
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut legacy = serde_json::to_value(Settings::default()).unwrap();
        legacy
            .as_object_mut()
            .unwrap()
            .remove("automationOverlapPolicy");
        conn.execute(
            "INSERT INTO settings(key, value) VALUES('settings', ?1)",
            [legacy.to_string()],
        )
        .unwrap();
        assert_eq!(
            load_settings(&conn).automation_overlap_policy,
            AutomationOverlapPolicy::Skip
        );
        assert_eq!(
            load_automation_overlap_policy(&conn),
            AutomationOverlapPolicy::Skip
        );
        for policy in [
            AutomationOverlapPolicy::Skip,
            AutomationOverlapPolicy::Coalesce,
            AutomationOverlapPolicy::Queue,
            AutomationOverlapPolicy::Parallel,
        ] {
            let mut settings = load_settings(&conn);
            settings.automation_overlap_policy = policy;
            settings.doctor_model = "preserve-this-model".into();
            save_settings(&conn, &settings).unwrap();
            assert_eq!(load_settings(&conn).automation_overlap_policy, policy);
            assert_eq!(load_automation_overlap_policy(&conn), policy);
            assert_eq!(load_settings(&conn).doctor_model, "preserve-this-model");
        }
    }

    #[test]
    fn migrate_v24_preserves_distinct_legacy_device_credentials() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE mobile_devices(
                token_hash TEXT PRIMARY KEY, name TEXT, created_at TEXT NOT NULL,
                last_seen_at TEXT
             );
             INSERT INTO mobile_devices VALUES
                ('credential-a', 'Same browser', '2026-01-01', '2026-01-02'),
                ('credential-b', 'Same browser', '2026-02-01', NULL),
                ('credential-c', 'Mozilla/5.0 (Linux; Android 14)', '2026-03-01', NULL),
                ('credential-d', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)', '2026-04-01', NULL);",
        )
        .unwrap();
        create_v9_schedule_fixture(&conn);
        conn.execute_batch(
            "ALTER TABLE schedules ADD COLUMN mode TEXT NOT NULL DEFAULT 'code';
             CREATE TABLE session_meta(session_id TEXT PRIMARY KEY);
             CREATE TABLE backlog(
                id TEXT PRIMARY KEY, text TEXT NOT NULL, kind TEXT NOT NULL,
                refs TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL,
                target_session_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
             );",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 23).unwrap();
        migrate(&conn).unwrap();

        let read_devices = || {
            let mut statement = conn
                .prepare(
                    "SELECT id, token_hash, user_agent, created_at, last_seen_at, name
                     FROM mobile_devices ORDER BY token_hash",
                )
                .unwrap();
            statement
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, String>(5)?,
                    ))
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        let devices = read_devices();
        assert_ne!(devices[0].0, devices[1].0);
        assert_ne!(devices[0].0, "credential-a");
        assert_ne!(devices[1].0, "credential-b");
        assert_eq!(devices[0].1, "credential-a");
        assert_eq!(devices[1].1, "credential-b");
        assert_eq!(devices[0].2.as_deref(), Some("Same browser"));
        assert_eq!(devices[1].2.as_deref(), Some("Same browser"));
        assert_eq!(devices[0].3, "2026-01-01");
        assert_eq!(devices[1].3, "2026-02-01");
        assert_eq!(devices[0].4.as_deref(), Some("2026-01-02"));
        assert_eq!(devices[1].4, None);
        assert_eq!(devices[0].5, "浏览器");
        assert_eq!(devices[1].5, "浏览器");
        assert_eq!(devices[2].5, "Android");
        assert_eq!(devices[3].5, "iPhone");
        conn.execute(
            "UPDATE mobile_devices SET name = 'My phone' WHERE token_hash = 'credential-a'",
            [],
        )
        .unwrap();
        let renamed_devices = read_devices();

        // A version rewind must not replace the stable device IDs or metadata.
        conn.pragma_update(None, "user_version", 23).unwrap();
        migrate(&conn).unwrap();
        assert_eq!(read_devices(), renamed_devices);
    }

    /// The schedule tables present in every valid v9–v22 database.
    fn create_v9_schedule_fixture(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE schedules(
               id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL,
               cwd TEXT NOT NULL, run_mode TEXT NOT NULL DEFAULT 'local',
               cadence TEXT NOT NULL, model TEXT, thinking TEXT, approval_mode TEXT,
               enabled INTEGER NOT NULL DEFAULT 1, next_run_at TEXT, last_run_at TEXT,
               created_at TEXT NOT NULL, updated_at TEXT NOT NULL, end_at TEXT,
               notify TEXT NOT NULL DEFAULT 'all',
               new_chat_each_run INTEGER NOT NULL DEFAULT 1, max_runs INTEGER,
               runs_done INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE schedule_runs(
               id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, session_id TEXT,
               status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
               summary TEXT, FOREIGN KEY(schedule_id) REFERENCES schedules(id) ON DELETE CASCADE
             );
             CREATE INDEX idx_schedule_runs_schedule_id ON schedule_runs(schedule_id, started_at DESC);
             INSERT INTO schedules(id, name, prompt, cwd, cadence, created_at, updated_at)
             VALUES('scheduled', 'n', 'p', '/tmp', '{}', 't', 't');",
        ).unwrap();
    }

    /// v1 schema -> migrate() -> latest; v2 adds `cwd_override`, keeps rows.
    #[test]
    fn migrate_v2_adds_cwd_override() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA_V1).unwrap();
        conn.pragma_update(None, "user_version", 1).unwrap();
        conn.execute(
            "INSERT INTO session_meta(session_id, file_path) VALUES('s1', '/f')",
            [],
        )
        .unwrap();
        migrate(&conn).unwrap();
        let version: u32 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(session_meta)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(cols.iter().any(|c| c == "cwd_override"));
        let v: Option<String> = conn
            .query_row(
                "SELECT cwd_override FROM session_meta WHERE session_id='s1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(v, None);
        // A fresh install and an upgrade must land on the same schema version.
        let fresh = Connection::open_in_memory().unwrap();
        migrate(&fresh).unwrap();
        let fresh_version: u32 = fresh
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(fresh_version, version);
    }

    #[test]
    fn migrate_v3_adds_schedules_tables() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('schedules', 'schedule_runs')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 2);
        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(backlog)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(cols.iter().any(|c| c == "project_dir"));
    }

    /// migrate() adds `schedules.end_at` (v7).
    #[test]
    fn migrate_v7_adds_schedules_end_at() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(schedules)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(cols.iter().any(|c| c == "end_at"));
    }

    /// migrate() adds `schedules.notify`/`new_chat_each_run` (v8) and
    /// pre-existing rows keep the legacy defaults ('all', 1).
    #[test]
    fn migrate_v8_schedule_defaults() {
        // Simulate a v7 database with one existing schedule.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA_V1).unwrap();
        conn.execute_batch(
            "CREATE TABLE schedules(
               id TEXT PRIMARY KEY,
               name TEXT NOT NULL,
               prompt TEXT NOT NULL,
               cwd TEXT NOT NULL,
               run_mode TEXT NOT NULL DEFAULT 'local',
               cadence TEXT NOT NULL,
               model TEXT,
               thinking TEXT,
               approval_mode TEXT,
               enabled INTEGER NOT NULL DEFAULT 1,
               next_run_at TEXT,
               last_run_at TEXT,
               created_at TEXT NOT NULL,
               updated_at TEXT NOT NULL
             );
             CREATE TABLE schedule_runs(
               id TEXT PRIMARY KEY,
               schedule_id TEXT NOT NULL,
               session_id TEXT,
               status TEXT NOT NULL,
               started_at TEXT NOT NULL,
               finished_at TEXT,
               summary TEXT,
               FOREIGN KEY(schedule_id) REFERENCES schedules(id) ON DELETE CASCADE
             );
             ALTER TABLE backlog ADD COLUMN project_dir TEXT;
             CREATE TABLE secret_entries(
               id TEXT PRIMARY KEY,
               value TEXT NOT NULL UNIQUE,
               label TEXT,
               placeholder TEXT NOT NULL UNIQUE,
               risk TEXT NOT NULL,
               track INTEGER NOT NULL DEFAULT 1,
               in_library INTEGER NOT NULL DEFAULT 0,
               library_prompted INTEGER NOT NULL DEFAULT 0,
               created_at TEXT NOT NULL
             );
             CREATE TABLE secret_aliases(placeholder TEXT PRIMARY KEY, entry_id TEXT NOT NULL);
             CREATE TABLE session_secrets(session_id TEXT NOT NULL, entry_id TEXT NOT NULL, PRIMARY KEY(session_id, entry_id));
             ALTER TABLE session_secrets ADD COLUMN since_ms INTEGER;
             ALTER TABLE schedules ADD COLUMN end_at TEXT;",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 7).unwrap();
        conn.execute(
            "INSERT INTO schedules(id, name, prompt, cwd, cadence, created_at, updated_at)
             VALUES('s1', 'n', 'p', '/tmp', '{}', 't', 't')",
            [],
        )
        .unwrap();

        migrate(&conn).unwrap();
        // Pre-existing row inherits the documented defaults.
        let (notify, new_chat): (String, i64) = conn
            .query_row(
                "SELECT notify, new_chat_each_run FROM schedules WHERE id = 's1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(notify, "all");
        assert_eq!(new_chat, 1);
        let mode: String = conn
            .query_row("SELECT mode FROM schedules WHERE id = 's1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(mode, "code");
        // Inserts that omit the new columns get the same defaults.
        conn.execute(
            "INSERT INTO schedules(id, name, prompt, cwd, cadence, created_at, updated_at)
             VALUES('s2', 'n', 'p', '/tmp', '{}', 't', 't')",
            [],
        )
        .unwrap();
        let (notify2, new_chat2): (String, i64) = conn
            .query_row(
                "SELECT notify, new_chat_each_run FROM schedules WHERE id = 's2'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(notify2, "all");
        assert_eq!(new_chat2, 1);
    }

    /// migrate() adds `schedules.max_runs`/`runs_done` (v9): pre-existing rows
    /// get NULL / 0 and inserts that omit them inherit the same defaults.
    #[test]
    fn migrate_v9_schedule_run_cap() {
        // Simulate a v8 database with one existing schedule.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA_V1).unwrap();
        conn.execute_batch(
            "CREATE TABLE schedules(
               id TEXT PRIMARY KEY,
               name TEXT NOT NULL,
               prompt TEXT NOT NULL,
               cwd TEXT NOT NULL,
               run_mode TEXT NOT NULL DEFAULT 'local',
               cadence TEXT NOT NULL,
               model TEXT,
               thinking TEXT,
               approval_mode TEXT,
               enabled INTEGER NOT NULL DEFAULT 1,
               next_run_at TEXT,
               last_run_at TEXT,
               created_at TEXT NOT NULL,
               updated_at TEXT NOT NULL
             );
             CREATE TABLE schedule_runs(
               id TEXT PRIMARY KEY,
               schedule_id TEXT NOT NULL,
               session_id TEXT,
               status TEXT NOT NULL,
               started_at TEXT NOT NULL,
               finished_at TEXT,
               summary TEXT,
               FOREIGN KEY(schedule_id) REFERENCES schedules(id) ON DELETE CASCADE
             );
             ALTER TABLE backlog ADD COLUMN project_dir TEXT;
             CREATE TABLE secret_entries(
               id TEXT PRIMARY KEY,
               value TEXT NOT NULL UNIQUE,
               label TEXT,
               placeholder TEXT NOT NULL UNIQUE,
               risk TEXT NOT NULL,
               track INTEGER NOT NULL DEFAULT 1,
               in_library INTEGER NOT NULL DEFAULT 0,
               library_prompted INTEGER NOT NULL DEFAULT 0,
               created_at TEXT NOT NULL
             );
             CREATE TABLE secret_aliases(placeholder TEXT PRIMARY KEY, entry_id TEXT NOT NULL);
             CREATE TABLE session_secrets(session_id TEXT NOT NULL, entry_id TEXT NOT NULL, PRIMARY KEY(session_id, entry_id));
             ALTER TABLE session_secrets ADD COLUMN since_ms INTEGER;
             ALTER TABLE schedules ADD COLUMN end_at TEXT;
             ALTER TABLE schedules ADD COLUMN notify TEXT NOT NULL DEFAULT 'all';
             ALTER TABLE schedules ADD COLUMN new_chat_each_run INTEGER NOT NULL DEFAULT 1;",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 8).unwrap();
        conn.execute(
            "INSERT INTO schedules(id, name, prompt, cwd, cadence, created_at, updated_at)
             VALUES('s1', 'n', 'p', '/tmp', '{}', 't', 't')",
            [],
        )
        .unwrap();

        migrate(&conn).unwrap();
        // Pre-existing row: NULL cap, zero runs.
        let (max_runs, runs_done): (Option<i64>, i64) = conn
            .query_row(
                "SELECT max_runs, runs_done FROM schedules WHERE id = 's1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(max_runs, None);
        assert_eq!(runs_done, 0);
        // Inserts that omit the new columns get the same defaults.
        conn.execute(
            "INSERT INTO schedules(id, name, prompt, cwd, cadence, created_at, updated_at)
             VALUES('s2', 'n', 'p', '/tmp', '{}', 't', 't')",
            [],
        )
        .unwrap();
        let (max_runs2, runs_done2): (Option<i64>, i64) = conn
            .query_row(
                "SELECT max_runs, runs_done FROM schedules WHERE id = 's2'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(max_runs2, None);
        assert_eq!(runs_done2, 0);
    }

    /// migrate() v10: existing workspaces/session_meta default to mode='code',
    /// workspaces uniqueness moves from `path` to `(path, mode)` so the same
    /// directory can be a project in several spaces, `session_meta.group_id`
    /// is added, and `session_groups` is created.
    #[test]
    fn migrate_v10_spaces() {
        // Simulate a v9 database with existing rows.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA_V1).unwrap();
        conn.execute_batch(
            "ALTER TABLE session_meta ADD COLUMN cwd_override TEXT;
             ALTER TABLE backlog ADD COLUMN project_dir TEXT;",
        )
        .unwrap();
        create_v9_schedule_fixture(&conn);
        conn.pragma_update(None, "user_version", 9).unwrap();
        conn.execute(
            "INSERT INTO workspaces(id, path, name, kind, sort, created_at)
             VALUES('w1', '/repo', 'repo', 'project', 0, 't')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session_meta(session_id, file_path) VALUES('s1', '/f')",
            [],
        )
        .unwrap();

        migrate(&conn).unwrap();
        let schedule_mode: String = conn
            .query_row("SELECT mode FROM schedules WHERE id='scheduled'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(schedule_mode, "code");
        // Pre-existing rows default to code.
        let mode: String = conn
            .query_row(
                "SELECT mode FROM session_meta WHERE session_id='s1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(mode, "code");
        let wmode: String = conn
            .query_row("SELECT mode FROM workspaces WHERE id='w1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(wmode, "code");
        let group_id: Option<String> = conn
            .query_row(
                "SELECT group_id FROM session_meta WHERE session_id='s1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(group_id, None);
        // The same path is allowed once per mode, not twice in one mode.
        conn.execute(
            "INSERT INTO workspaces(id, path, name, kind, sort, mode, created_at)
             VALUES('w2', '/repo', 'repo2', 'project', 1, 'work', 't')",
            [],
        )
        .unwrap();
        assert!(conn
            .execute(
                "INSERT INTO workspaces(id, path, name, kind, sort, mode, created_at)
                 VALUES('w3', '/repo', 'repo3', 'project', 2, 'code', 't')",
                [],
            )
            .is_err());
        // session_groups exists.
        conn.execute(
            "INSERT INTO session_groups(id, mode, name, sort, created_at)
             VALUES('g1', 'work', '清理', 1, 't')",
            [],
        )
        .unwrap();
    }

    /// v11 moves the global workspace and every session group into `chat`,
    /// drops per-mode global rows, and keeps projects untouched.
    #[test]
    fn migrate_v11_chat_space() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.pragma_update(None, "user_version", 10).unwrap();
        for (id, path, kind, mode) in [
            ("global", "/d/global", "global", "code"),
            ("global:work", "/d/spaces/work/global", "global", "work"),
            ("w1", "/repo", "project", "code"),
        ] {
            conn.execute(
                "INSERT INTO workspaces(id, path, name, kind, sort, mode, created_at)
                 VALUES(?1, ?2, 'n', ?3, 0, ?4, 't')",
                rusqlite::params![id, path, kind, mode],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO session_groups(id, mode, name, sort, created_at)
             VALUES('g1', 'work', '清理', 1, 't')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session_meta(session_id, file_path, mode, group_id)
             VALUES('s1', '/f', 'work', 'g1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session_meta(session_id, file_path, mode) VALUES('s2', '/f2', 'code')",
            [],
        )
        .unwrap();

        migrate(&conn).unwrap();
        let one = |sql: &str| -> String { conn.query_row(sql, [], |r| r.get(0)).unwrap() };
        assert_eq!(one("SELECT mode FROM workspaces WHERE id='global'"), "chat");
        assert_eq!(one("SELECT mode FROM workspaces WHERE id='w1'"), "code");
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM workspaces WHERE id='global:work'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
        assert_eq!(one("SELECT mode FROM session_groups WHERE id='g1'"), "chat");
        assert_eq!(
            one("SELECT mode FROM session_meta WHERE session_id='s1'"),
            "chat"
        );
        assert_eq!(
            one("SELECT mode FROM session_meta WHERE session_id='s2'"),
            "code"
        );
    }

    /// v12 deletes leftover supervisor/suggestion todo rows and keeps the rest.
    #[test]
    fn migrate_v12_drops_supervisor_todos() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.pragma_update(None, "user_version", 11).unwrap();
        for (id, kind, source) in [
            ("a", "suggestion", "supervisor"),
            ("b", "suggestion", "system"),
            ("c", "review", "supervisor"),
            ("d", "review", "system"),
        ] {
            conn.execute(
                "INSERT INTO todos(id, kind, source, status, title, detail, payload, priority, created_at, updated_at)
                 VALUES(?1, ?2, ?3, 'open', 't', '', '{}', 1, 't', 't')",
                rusqlite::params![id, kind, source],
            )
            .unwrap();
        }
        migrate(&conn).unwrap();
        let ids: Vec<String> = conn
            .prepare("SELECT id FROM todos")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .flatten()
            .collect();
        assert_eq!(ids, vec!["d".to_string()]);
    }

    /// v13 adds the bulk model-replace undo log.
    #[test]
    fn migrate_v13_creates_model_replace_log() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(model_replace_log)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            cols,
            [
                "id",
                "created_at",
                "from_model",
                "to_model",
                "edits",
                "undone_at"
            ]
        );
        conn.execute(
            "INSERT INTO model_replace_log(id, created_at, from_model, to_model, edits)
             VALUES('r1', 't', 'a', 'b', '[]')",
            [],
        )
        .unwrap();
        let undone: Option<String> = conn
            .query_row(
                "SELECT undone_at FROM model_replace_log WHERE id='r1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(undone, None);
    }

    /// v17 adds role templates, quota switch rules and the switch log; v18 adds `scope` to each.
    #[test]
    fn migrate_creates_scoped_model_switch_tables() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let columns = |table: &str| -> Vec<String> {
            conn.prepare(&format!("PRAGMA table_info({table})"))
                .unwrap()
                .query_map([], |r| r.get::<_, String>(1))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        assert_eq!(
            columns("model_templates"),
            [
                "id",
                "name",
                "roles",
                "is_bottom_line",
                "created_at",
                "updated_at",
                "scope"
            ]
        );
        assert_eq!(
            columns("model_switch_rules"),
            [
                "id",
                "name",
                "enabled",
                "provider",
                "window_key",
                "threshold_pct",
                "template_id",
                "auto_revert",
                "revert_threshold_pct",
                "sort",
                "created_at",
                "updated_at",
                "scope"
            ]
        );
        assert_eq!(
            columns("model_switch_log"),
            [
                "id",
                "created_at",
                "rule_id",
                "rule_name",
                "template_id",
                "template_name",
                "status",
                "reason",
                "edits",
                "previous_template_id",
                "session_results",
                "undone_at",
                "scope"
            ]
        );
        // Re-running the migration on a v18 database is a no-op.
        migrate(&conn).unwrap();
    }

    /// Rows written under v17 land in the `global` scope.
    #[test]
    fn migrate_v18_puts_existing_rows_in_the_global_scope() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE session_meta(session_id TEXT PRIMARY KEY, parent_session_id TEXT);
             CREATE TABLE backlog(id TEXT PRIMARY KEY, kind TEXT NOT NULL);
             CREATE TABLE mobile_devices(token_hash TEXT PRIMARY KEY, name TEXT, created_at TEXT NOT NULL, last_seen_at TEXT);
             CREATE TABLE model_templates(
               id TEXT PRIMARY KEY, name TEXT NOT NULL, roles TEXT NOT NULL,
               is_bottom_line INTEGER NOT NULL DEFAULT 0,
               created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
             CREATE TABLE model_switch_rules(
               id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
               provider TEXT NOT NULL, window_key TEXT NOT NULL, threshold_pct REAL NOT NULL,
               template_id TEXT NOT NULL, auto_revert INTEGER NOT NULL DEFAULT 0,
               revert_threshold_pct REAL, sort INTEGER NOT NULL DEFAULT 0,
               created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
             CREATE TABLE model_switch_log(
               id TEXT PRIMARY KEY, created_at TEXT NOT NULL,
               rule_id TEXT, rule_name TEXT, template_id TEXT NOT NULL, template_name TEXT NOT NULL,
               status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', edits TEXT NOT NULL,
               previous_template_id TEXT, session_results TEXT NOT NULL DEFAULT '[]', undone_at TEXT);
             INSERT INTO model_templates VALUES('t', 'T', '{}', 0, 'c', 'u');
             INSERT INTO model_switch_rules VALUES('r', 'R', 1, 'anthropic', '5h', 90, 't', 0, NULL, 0, 'c', 'u');
             INSERT INTO model_switch_log VALUES('l', 'c', NULL, NULL, 't', 'T', 'applied', '', '[]', NULL, '[]', NULL);",
        )
        .unwrap();
        create_v9_schedule_fixture(&conn);
        conn.pragma_update(None, "user_version", 17).unwrap();
        migrate(&conn).unwrap();
        let schedule_mode: String = conn
            .query_row("SELECT mode FROM schedules WHERE id='scheduled'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(schedule_mode, "code");
        for table in ["model_templates", "model_switch_rules", "model_switch_log"] {
            let scope: String = conn
                .query_row(&format!("SELECT scope FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(scope, "global", "{table}");
        }
    }
}

#[cfg(test)]
mod atomic_step_tests {
    use super::*;

    /// A failing migration statement must roll back the statements it already
    /// ran, leaving `user_version` untouched so the retry starts clean. Before
    /// the transaction wrapper, the `ADD COLUMN` stayed applied while the
    /// version bump was skipped and the retry failed with "duplicate column".
    #[test]
    fn failed_step_rolls_back_schema_and_version() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.pragma_update(None, "user_version", 19).unwrap();
        // A step whose second statement fails (column already exists).
        let err = step(
            &conn,
            20,
            "CREATE TABLE scratch(id TEXT);
             ALTER TABLE backlog ADD COLUMN kind TEXT;",
        )
        .unwrap_err();
        assert!(err.to_string().contains("duplicate column"), "{err}");
        let v: u32 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(v, 19, "version must not advance");
        let scratch: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='scratch'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(scratch, 0, "earlier statements must roll back");
    }

    /// Re-running `migrate` after a completed upgrade is a no-op (the version
    /// gate is the only thing that makes the DDL idempotent).
    #[test]
    fn migrate_is_idempotent() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let before: u32 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        migrate(&conn).unwrap();
        let v: u32 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(v, before);
    }
}

#[cfg(test)]
mod backlog_v19_tests {
    use super::*;

    /// v19 adds `backlog.deleted_at` and folds legacy `todo` rows into `idea`.
    #[test]
    fn migrate_v19_adds_deleted_at_and_converts_todo_kind() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        // Rewind to v18 shape: drop the column, restore a legacy `todo` row.
        conn.execute_batch("ALTER TABLE backlog DROP COLUMN deleted_at;")
            .unwrap();
        conn.execute_batch(
            "INSERT INTO backlog(id, text, kind, refs, status, created_at, updated_at)
             VALUES('a', 't', 'todo', '[]', 'inbox', 'x', 'x'),
                   ('b', 'u', 'bug', '[]', 'inbox', 'x', 'x');",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 18).unwrap();
        migrate(&conn).unwrap();
        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(backlog)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(cols.iter().any(|c| c == "deleted_at"));
        let kind = |id: &str| -> String {
            conn.query_row("SELECT kind FROM backlog WHERE id = ?1", [id], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(kind("a"), "idea");
        assert_eq!(kind("b"), "bug");
    }

    #[test]
    fn migrate_v22_preserves_restore_exemption_when_reentered() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute("INSERT INTO backlog(id, text, kind, status, created_at, updated_at, restored_at) VALUES('restored', 'idea', 'idea', 'done', 'old', 'old', 'restored time')", []).unwrap();
        conn.pragma_update(None, "user_version", 21).unwrap();
        migrate(&conn).unwrap();
        migrate(&conn).unwrap();
        let restored: Option<String> = conn
            .query_row(
                "SELECT restored_at FROM backlog WHERE id = 'restored'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(restored.as_deref(), Some("restored time"));
    }

    #[test]
    fn migrate_v25_adds_automation_probe_columns_idempotently() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        // Roll back v25 columns by rebuilding v24 shape.
        conn.execute_batch(
            "ALTER TABLE schedules DROP COLUMN probe_command;
             ALTER TABLE schedules DROP COLUMN probe_description;
             ALTER TABLE schedules DROP COLUMN agent_trigger;
             ALTER TABLE schedule_runs DROP COLUMN phase;
             ALTER TABLE schedule_runs DROP COLUMN probe_output;",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO schedules(id, name, prompt, cwd, run_mode, cadence, enabled, created_at, updated_at, notify, new_chat_each_run, runs_done, mode)
             VALUES('legacy-s', 'Legacy', 'check', '/tmp', 'local', '{\"kind\":\"interval\",\"minutes\":60}', 1, '2026-01-01', '2026-01-01', 'all', 1, 0, 'code')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO schedule_runs(id, schedule_id, status, started_at)
             VALUES('legacy-r', 'legacy-s', 'ok', '2026-01-01')",
            [],
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 24).unwrap();

        migrate(&conn).unwrap();
        migrate(&conn).unwrap();

        let (trigger, probe_cmd): (String, Option<String>) = conn
            .query_row(
                "SELECT agent_trigger, probe_command FROM schedules WHERE id = 'legacy-s'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(trigger, "always");
        assert!(probe_cmd.is_none());

        let (phase, probe_out): (String, Option<String>) = conn
            .query_row(
                "SELECT phase, probe_output FROM schedule_runs WHERE id = 'legacy-r'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(phase, "agent");
        assert!(probe_out.is_none());
    }

    #[test]
    fn migrate_v29_adds_workspace_identity_and_aliases_idempotently() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute(
            "INSERT INTO workspaces(id, path, name, kind, sort, mode, created_at)
             VALUES('w1', '/repo/a', 'a', 'project', 1, 'code', '2026-01-01')",
            [],
        )
        .unwrap();
        conn.execute_batch(
            "ALTER TABLE workspaces DROP COLUMN dir_dev;
             ALTER TABLE workspaces DROP COLUMN dir_ino;
             DROP TABLE workspace_aliases;",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 28).unwrap();

        migrate(&conn).unwrap();
        migrate(&conn).unwrap();

        let has_dev: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('workspaces') WHERE name = 'dir_dev'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let has_ino: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('workspaces') WHERE name = 'dir_ino'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let has_aliases: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type='table' AND name='workspace_aliases'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(has_dev && has_ino && has_aliases);
        let path: String = conn
            .query_row("SELECT path FROM workspaces WHERE id = 'w1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(path, "/repo/a");
    }

    #[test]
    fn migrate_v30_adds_performance_indexes_idempotently() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_session_meta_seq;
             DROP INDEX IF EXISTS idx_schedule_runs_status;
             DROP INDEX IF EXISTS idx_schedule_runs_schedule_id;
             DROP INDEX IF EXISTS idx_schedules_enabled_next;",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 29).unwrap();

        migrate(&conn).unwrap();
        migrate(&conn).unwrap();

        for idx in [
            "idx_session_meta_seq",
            "idx_schedule_runs_status",
            "idx_schedule_runs_schedule_id",
            "idx_schedules_enabled_next",
        ] {
            let exists: bool = conn
                .query_row(
                    "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'index' AND name = ?1",
                    [idx],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(exists, "missing expected index {idx}");
        }

        let seq_plan: String = conn
            .query_row(
                "EXPLAIN QUERY PLAN SELECT COALESCE(MAX(seq), 0) + 1 FROM session_meta",
                [],
                |r| r.get(3),
            )
            .unwrap();
        assert!(
            seq_plan.contains("idx_session_meta_seq"),
            "expected MAX(seq) to use idx_session_meta_seq, got: {seq_plan}"
        );

        let recovery_plan: String = conn
            .query_row(
                "EXPLAIN QUERY PLAN SELECT id, owner_pid FROM schedule_runs WHERE status = 'running'",
                [],
                |r| r.get(3),
            )
            .unwrap();
        assert!(
            recovery_plan.contains("idx_schedule_runs_status"),
            "expected recovery query to use idx_schedule_runs_status, got: {recovery_plan}"
        );
    }

    #[test]
    fn migrate_v31_adds_schedule_run_worktree_columns_idempotently() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch(
            "ALTER TABLE schedule_runs DROP COLUMN worktree_repo_root;
             ALTER TABLE schedule_runs DROP COLUMN worktree_path;
             ALTER TABLE schedule_runs DROP COLUMN worktree_branch;",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 30).unwrap();

        migrate(&conn).unwrap();
        migrate(&conn).unwrap();

        for col in ["worktree_repo_root", "worktree_path", "worktree_branch"] {
            let exists: bool = conn
                .query_row(
                    "SELECT COUNT(*) > 0 FROM pragma_table_info('schedule_runs') WHERE name = ?1",
                    [col],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(exists, "missing column {col}");
        }
    }

    #[test]
    fn migrate_v32_does_not_infer_historical_prompt_completions() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch(
            "ALTER TABLE backlog DROP COLUMN run_completed_at;
             INSERT INTO backlog(id, text, kind, status, target_session_id, created_at, updated_at)
             VALUES('old', 'same text', 'idea', 'dispatched', 'session', 'time', 'time');",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 31).unwrap();
        migrate(&conn).unwrap();
        let row: (String, Option<String>) = conn
            .query_row(
                "SELECT status, run_completed_at FROM backlog WHERE id = 'old'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(row, ("dispatched".to_string(), None));
    }

    #[test]
    fn migrate_v34_adds_ideas_dispatch_preset_id_idempotently() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch("ALTER TABLE schedules DROP COLUMN ideas_dispatch_preset_id;")
            .unwrap();
        conn.pragma_update(None, "user_version", 33).unwrap();

        migrate(&conn).unwrap();
        migrate(&conn).unwrap();

        let exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('schedules') WHERE name = 'ideas_dispatch_preset_id'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(exists, "missing column ideas_dispatch_preset_id");
    }

    #[test]
    fn configure_connection_sets_wal_pragmas() {
        let path =
            std::env::temp_dir().join(format!("vecway-db-pragma-{}.db", uuid::Uuid::new_v4()));
        {
            let conn = Connection::open(&path).unwrap();
            configure_connection(&conn).unwrap();
            let journal_mode: String = conn
                .pragma_query_value(None, "journal_mode", |r| r.get(0))
                .unwrap();
            let synchronous: i64 = conn
                .pragma_query_value(None, "synchronous", |r| r.get(0))
                .unwrap();
            let temp_store: i64 = conn
                .pragma_query_value(None, "temp_store", |r| r.get(0))
                .unwrap();
            let cache_size: i64 = conn
                .pragma_query_value(None, "cache_size", |r| r.get(0))
                .unwrap();
            let foreign_keys: i64 = conn
                .pragma_query_value(None, "foreign_keys", |r| r.get(0))
                .unwrap();
            let busy_timeout: i64 = conn
                .pragma_query_value(None, "busy_timeout", |r| r.get(0))
                .unwrap();

            assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
            assert_eq!(synchronous, 1, "NORMAL = 1");
            assert_eq!(temp_store, 2, "MEMORY = 2");
            assert_eq!(cache_size, -4000);
            assert_eq!(foreign_keys, 1);
            assert_eq!(busy_timeout, 5000);
        }
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(format!("{}-wal", path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", path.display()));
    }
}
