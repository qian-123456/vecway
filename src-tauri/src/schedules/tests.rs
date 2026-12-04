//! Unit tests for pure next_run and schedules store CRUD.

use chrono::{
    DateTime, Datelike, Duration, Local, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeZone,
};
use rusqlite::{params, Connection};

use crate::contracts::{
    AttachedIdeaItem, BacklogKind, Schedule, ScheduleAgentTrigger, ScheduleCadence, ScheduleDraft,
    ScheduleLifecycle, ScheduleNotify, ScheduleRunMode, ScheduleRunPhase, ScheduleRunStatus,
};
use crate::schedules::probe::{classify_probe, execute_probe, ProbeOutcome};
use crate::schedules::runner::should_create_inbox_todo;
use crate::schedules::store::{
    advance_after_run, build_schedule_execution_prompt,
    build_schedule_execution_prompt_with_preset, claim_run, create_run, delete, derive_lifecycle,
    from_local_result, get, has_active_run, last_run_session_file, list, list_runs, next_run,
    next_run_bounded, now_rfc3339, record_run_start, recover_stale_runs, set_enabled,
    take_attached_ideas, update_run, update_run_with_phase, upsert,
};

fn make_local(year: i32, month: u32, day: u32, hour: u32, min: u32) -> DateTime<Local> {
    let d = NaiveDate::from_ymd_opt(year, month, day).unwrap();
    let t = NaiveTime::from_hms_opt(hour, min, 0).unwrap();
    let dt = NaiveDateTime::new(d, t);
    Local.from_local_datetime(&dt).single().unwrap()
}

#[test]
fn test_next_run_interval() {
    let after = make_local(2026, 10, 1, 10, 0);

    // 15 minutes interval
    let c1 = ScheduleCadence::Interval { minutes: 15 };
    let n1 = next_run(&c1, after);
    assert_eq!(n1.unwrap(), after + Duration::minutes(15));

    // A one-minute interval is accepted.
    let c2 = ScheduleCadence::Interval { minutes: 1 };
    assert_eq!(next_run(&c2, after).unwrap(), after + Duration::minutes(1));

    // Below the one-minute minimum: clamped to one minute.
    let c3 = ScheduleCadence::Interval { minutes: 0 };
    assert_eq!(next_run(&c3, after).unwrap(), after + Duration::minutes(1));
}

#[test]
fn test_next_run_daily_same_day() {
    // 08:30 on Oct 1
    let after = make_local(2026, 10, 1, 8, 30);
    let c = ScheduleCadence::Daily {
        time: "09:00".to_string(),
        weekdays: vec![],
        every: 1,
        anchor: None,
    };
    let n = next_run(&c, after);
    let expected = make_local(2026, 10, 1, 9, 0);
    assert_eq!(n.unwrap(), expected);
}

#[test]
fn test_next_run_daily_crossing_midnight() {
    // 10:15 on Oct 1, target 09:00 -> should run on Oct 2 at 09:00
    let after = make_local(2026, 10, 1, 10, 15);
    let c = ScheduleCadence::Daily {
        time: "09:00".to_string(),
        weekdays: vec![],
        every: 1,
        anchor: None,
    };
    let n = next_run(&c, after);
    let expected = make_local(2026, 10, 2, 9, 0);
    assert_eq!(n.unwrap(), expected);
}

#[test]
fn test_next_run_daily_weekdays_crossing_weekend() {
    // 2026-10-02 is a Friday
    let friday = make_local(2026, 10, 2, 18, 0);
    assert_eq!(friday.weekday().num_days_from_sunday(), 5); // 5 = Friday

    // Workdays only: 1,2,3,4,5 (Mon..Fri), 09:00
    let c = ScheduleCadence::Daily {
        time: "09:00".to_string(),
        weekdays: vec![1, 2, 3, 4, 5],
        every: 1,
        anchor: None,
    };

    let n = next_run(&c, friday);
    // Should be next Monday (2026-10-05) at 09:00
    let expected_monday = make_local(2026, 10, 5, 9, 0);
    assert_eq!(expected_monday.weekday().num_days_from_sunday(), 1); // 1 = Monday
    assert_eq!(n.unwrap(), expected_monday);
}

#[test]
fn test_next_run_daily_weekends_crossing_week() {
    // 2026-10-04 is Sunday (weekday 0) at 10:00
    let sunday = make_local(2026, 10, 4, 10, 0);
    assert_eq!(sunday.weekday().num_days_from_sunday(), 0);

    // Weekends only: 0 (Sun), 6 (Sat) at 09:00
    let c = ScheduleCadence::Daily {
        time: "09:00".to_string(),
        weekdays: vec![0, 6],
        every: 1,
        anchor: None,
    };

    let n = next_run(&c, sunday);
    // Target time 09:00 on Sunday has passed, so next weekend run is Saturday 2026-10-10 at 09:00
    let expected_saturday = make_local(2026, 10, 10, 9, 0);
    assert_eq!(expected_saturday.weekday().num_days_from_sunday(), 6);
    assert_eq!(n.unwrap(), expected_saturday);
}

#[test]
fn test_next_run_once_future_and_past() {
    let after = make_local(2026, 10, 1, 10, 0);

    let future = (chrono::Utc::now() + Duration::days(1)).to_rfc3339();
    let c = ScheduleCadence::Once { at: future.clone() };
    let n = next_run(&c, after).unwrap();
    assert_eq!(
        n,
        DateTime::parse_from_rfc3339(&future)
            .unwrap()
            .with_timezone(&Local)
    );

    // A past instant can never fire again.
    let past = "2020-01-01T00:00:00Z".to_string();
    let c_past = ScheduleCadence::Once { at: past };
    assert!(next_run(&c_past, after).is_none());
}

#[test]
fn test_next_run_bounded_once_past_returns_instant() {
    // Enabling a missed one-shot returns its (past) instant → immediate catch-up.
    let now = Local::now();
    let past = (chrono::Utc::now() - Duration::hours(1)).to_rfc3339();
    let c = ScheduleCadence::Once { at: past };
    let n = next_run_bounded(&c, None, now).unwrap();
    assert!(n <= now);
}

#[test]
fn test_next_run_bounded_recurring_end_at() {
    let now = Local::now();
    let c = ScheduleCadence::Interval { minutes: 15 };
    // Next occurrence lands after end_at → None.
    let end = (chrono::Utc::now() + Duration::minutes(5)).to_rfc3339();
    assert!(next_run_bounded(&c, Some(&end), now).is_none());
    // Next occurrence before end_at survives.
    let end_later = (chrono::Utc::now() + Duration::days(1)).to_rfc3339();
    assert!(next_run_bounded(&c, Some(&end_later), now).is_some());
}

#[test]
fn test_next_run_monthly_clamps_short_months() {
    // 31st of a month followed by a 30-day month: Oct 31 → Nov 30.
    let after = make_local(2026, 10, 31, 10, 0);
    let c = ScheduleCadence::Monthly {
        day: 31,
        time: "09:00".to_string(),
        every: 1,
        anchor: None,
    };
    let n = next_run(&c, after).unwrap();
    let expected = make_local(2026, 11, 30, 9, 0);
    assert_eq!(n, expected);

    // Same-day later that month does not clamp.
    let after_early = make_local(2026, 10, 30, 10, 0);
    let n2 = next_run(&c, after_early).unwrap();
    assert_eq!(n2, make_local(2026, 10, 31, 9, 0));
}

#[test]
fn test_next_run_monthly_feb_leap() {
    // Non-leap year: day 31 in Feb clamps to Feb 28.
    let after = make_local(2026, 1, 31, 10, 0);
    let c = ScheduleCadence::Monthly {
        day: 31,
        time: "09:00".to_string(),
        every: 1,
        anchor: None,
    };
    assert_eq!(next_run(&c, after).unwrap(), make_local(2026, 2, 28, 9, 0));

    // Leap year (2028): Feb has 29 days → day 31 clamps to Feb 29.
    let after_leap = make_local(2028, 1, 31, 10, 0);
    assert_eq!(
        next_run(&c, after_leap).unwrap(),
        make_local(2028, 2, 29, 9, 0)
    );

    // Exactly at the target instant → strictly-after pushes to next month.
    let at_0930 = make_local(2026, 2, 28, 9, 0);
    let c28 = ScheduleCadence::Monthly {
        day: 28,
        time: "09:00".to_string(),
        every: 1,
        anchor: None,
    };
    assert_eq!(
        next_run(&c28, at_0930).unwrap(),
        make_local(2026, 3, 28, 9, 0)
    );
}

#[test]
fn test_from_local_result_dst_gap_fallback() {
    // Fabricated DST gap: LocalResult::None retries at +1h, which resolves
    // normally on this machine regardless of its real timezone.
    let naive = NaiveDate::from_ymd_opt(2026, 3, 8)
        .unwrap()
        .and_hms_opt(2, 30, 0)
        .unwrap();
    let alt = naive.checked_add_signed(Duration::hours(1)).unwrap();
    let expected = Local.from_local_datetime(&alt).earliest();
    assert_eq!(from_local_result(LocalResult::None, naive), expected);

    // Ambiguous (fall-back): picks the earlier occurrence.
    let t = Local.from_local_datetime(&naive);
    if let LocalResult::Ambiguous(first, _second) = t {
        assert_eq!(from_local_result(t, naive), Some(first));
    }
}

fn setup_test_db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE schedules(
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL,
           prompt TEXT NOT NULL,
           attached_ideas TEXT NOT NULL DEFAULT '[]',
           ideas_dispatch_preset_id TEXT,
           cwd TEXT NOT NULL,
           run_mode TEXT NOT NULL DEFAULT 'local',
           mode TEXT NOT NULL DEFAULT 'code',
           cadence TEXT NOT NULL,
           model TEXT,
           thinking TEXT,
           approval_mode TEXT,
           enabled INTEGER NOT NULL DEFAULT 1,
           next_run_at TEXT,
           last_run_at TEXT,
           end_at TEXT,
           notify TEXT NOT NULL DEFAULT 'all',
           new_chat_each_run INTEGER NOT NULL DEFAULT 1,
           max_runs INTEGER,
           runs_done INTEGER NOT NULL DEFAULT 0,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           probe_command TEXT,
           probe_description TEXT,
           agent_trigger TEXT NOT NULL DEFAULT 'always',
           result_mode TEXT NOT NULL DEFAULT 'structured',
           invokes_external_model INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE schedule_runs(
           id TEXT PRIMARY KEY,
           schedule_id TEXT NOT NULL,
           session_id TEXT,
           status TEXT NOT NULL,
           started_at TEXT NOT NULL,
           finished_at TEXT,
           summary TEXT,
           phase TEXT NOT NULL DEFAULT 'agent',
           owner_pid INTEGER,
           resume_attempt TEXT,
          resume_owner_pid INTEGER,
          probe_output TEXT,
          worktree_repo_root TEXT,
          worktree_path TEXT,
         worktree_branch TEXT,
          FOREIGN KEY(schedule_id) REFERENCES schedules(id) ON DELETE CASCADE
        );
         CREATE INDEX idx_schedule_runs_schedule_id ON schedule_runs(schedule_id, started_at DESC);
         CREATE TABLE schedule_pending(
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
           scheduled_at TEXT NOT NULL,
           reason TEXT NOT NULL
         );
         CREATE TABLE session_meta(
           session_id TEXT PRIMARY KEY,
           file_path TEXT
         );",
    )
    .unwrap();
    conn
}

#[test]
fn test_store_crud() {
    let conn = setup_test_db();

    // 1. Insert draft
    let draft = ScheduleDraft {
        id: None,
        name: "每日代码总结".to_string(),
        prompt: "总结今日代码提交".to_string(),
        attached_ideas: vec![],
        ideas_dispatch_preset_id: None,
        cwd: "/tmp/project".to_string(),
        mode: crate::contracts::SpaceMode::Work,
        run_mode: ScheduleRunMode::Local,
        cadence: ScheduleCadence::Daily {
            time: "09:00".to_string(),
            weekdays: vec![1, 2, 3, 4, 5],
            every: 1,
            anchor: None,
        },
        model: Some("claude-3-5-sonnet".to_string()),
        thinking: None,
        approval_mode: Some("write".to_string()),
        enabled: true,
        end_at: None,
        max_runs: None,
        notify: ScheduleNotify::All,
        new_chat_each_run: true,
        probe_command: None,
        probe_description: None,
        agent_trigger: ScheduleAgentTrigger::Always,
        result_mode: crate::contracts::ScheduleResultMode::Structured,
        invokes_external_model: false,
    };

    let created = upsert(&conn, &draft).unwrap();
    assert!(!created.id.is_empty());
    assert_eq!(created.name, "每日代码总结");
    assert_eq!(created.mode, crate::contracts::SpaceMode::Work);
    assert!(created.next_run_at.is_some());
    assert!(created.last_run_at.is_none());

    // 2. List & Get
    let all = list(&conn).unwrap();
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].id, created.id);

    let fetched = get(&conn, &created.id).unwrap().unwrap();
    assert_eq!(fetched.name, "每日代码总结");

    // 3. Update
    let update_draft = ScheduleDraft {
        id: Some(created.id.clone()),
        name: "工作日代码总结 (已更新)".to_string(),
        prompt: "更新后的提示词".to_string(),
        attached_ideas: vec![],
        ideas_dispatch_preset_id: None,
        cwd: "/tmp/project".to_string(),
        mode: crate::contracts::SpaceMode::Work,
        run_mode: ScheduleRunMode::Worktree,
        cadence: ScheduleCadence::Interval { minutes: 30 },
        model: None,
        thinking: None,
        approval_mode: Some("yolo".to_string()),
        enabled: true,
        end_at: None,
        max_runs: None,
        notify: ScheduleNotify::All,
        new_chat_each_run: true,
        probe_command: None,
        probe_description: None,
        agent_trigger: ScheduleAgentTrigger::Always,
        result_mode: crate::contracts::ScheduleResultMode::Structured,
        invokes_external_model: false,
    };

    let updated = upsert(&conn, &update_draft).unwrap();
    assert_eq!(updated.name, "工作日代码总结 (已更新)");
    assert_eq!(updated.run_mode, ScheduleRunMode::Worktree);
    assert_eq!(updated.mode, crate::contracts::SpaceMode::Work);
    assert_eq!(updated.approval_mode.as_deref(), Some("yolo"));

    // 4. Disable / Enable toggle
    let disabled = set_enabled(&conn, &created.id, false).unwrap();
    assert!(!disabled.enabled);
    assert!(disabled.next_run_at.is_none());

    let re_enabled = set_enabled(&conn, &created.id, true).unwrap();
    assert!(re_enabled.enabled);
    assert!(re_enabled.next_run_at.is_some());

    // 5. Run tracking
    assert!(!has_active_run(&conn, &created.id).unwrap());

    let run_id = "run-123";
    create_run(
        &conn,
        run_id,
        &created.id,
        None,
        ScheduleRunStatus::Running,
        None,
    )
    .unwrap();

    assert!(has_active_run(&conn, &created.id).unwrap());
    let runs = list_runs(&conn, &created.id, 10).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].status, ScheduleRunStatus::Running);

    // Update run to OK
    update_run(
        &conn,
        run_id,
        Some("session-456"),
        ScheduleRunStatus::Ok,
        Some("2026-10-01T12:00:00Z"),
        Some("任务已完成"),
    )
    .unwrap();

    assert!(!has_active_run(&conn, &created.id).unwrap());
    let runs_after = list_runs(&conn, &created.id, 10).unwrap();
    assert_eq!(runs_after[0].status, ScheduleRunStatus::Ok);
    assert_eq!(runs_after[0].session_id.as_deref(), Some("session-456"));
    assert_eq!(runs_after[0].summary.as_deref(), Some("任务已完成"));

    // 6. Delete
    delete(&conn, &created.id).unwrap();
    assert!(get(&conn, &created.id).unwrap().is_none());
    assert!(list(&conn).unwrap().is_empty());
}

/// A run left `running` by a previous app process must be settled at startup,
/// otherwise it blocks every later trigger of that schedule forever.
#[test]
fn recover_stale_runs_settles_leftover_running_rows() {
    let conn = setup_test_db();
    let draft = ScheduleDraft {
        id: None,
        name: "清理遗留运行".to_string(),
        prompt: "p".to_string(),
        attached_ideas: vec![],
        ideas_dispatch_preset_id: None,
        cwd: "/tmp/project".to_string(),
        mode: crate::contracts::SpaceMode::Code,
        run_mode: ScheduleRunMode::Local,
        cadence: ScheduleCadence::Interval { minutes: 30 },
        model: None,
        thinking: None,
        approval_mode: None,
        enabled: true,
        end_at: None,
        max_runs: None,
        notify: ScheduleNotify::All,
        new_chat_each_run: true,
        probe_command: None,
        probe_description: None,
        agent_trigger: ScheduleAgentTrigger::Always,
        result_mode: crate::contracts::ScheduleResultMode::Structured,
        invokes_external_model: false,
    };
    let schedule = upsert(&conn, &draft).unwrap();
    create_run(
        &conn,
        "orphan",
        &schedule.id,
        Some("session-x"),
        ScheduleRunStatus::Running,
        None,
    )
    .unwrap();
    conn.execute(
        "UPDATE schedule_runs SET owner_pid = NULL WHERE id = 'orphan'",
        [],
    )
    .unwrap();
    assert!(has_active_run(&conn, &schedule.id).unwrap());

    assert_eq!(
        recover_stale_runs(&conn, "2026-10-24T00:00:00Z").unwrap(),
        1
    );
    assert!(!has_active_run(&conn, &schedule.id).unwrap());
    let runs = list_runs(&conn, &schedule.id, 10).unwrap();
    assert_eq!(runs[0].status, ScheduleRunStatus::Error);
    assert_eq!(runs[0].finished_at.as_deref(), Some("2026-10-24T00:00:00Z"));
    assert_eq!(
        runs[0].summary.as_deref(),
        Some("应用异常退出，本次运行未完成")
    );
    // Idempotent: nothing left to settle.
    assert_eq!(
        recover_stale_runs(&conn, "2026-10-24T00:01:00Z").unwrap(),
        0
    );
}

fn once_draft(at: &str, enabled: bool) -> ScheduleDraft {
    ScheduleDraft {
        id: None,
        name: "一次性".to_string(),
        prompt: "run".to_string(),
        attached_ideas: vec![],
        ideas_dispatch_preset_id: None,
        cwd: "/tmp".to_string(),
        mode: crate::contracts::SpaceMode::Code,
        run_mode: ScheduleRunMode::Local,
        cadence: ScheduleCadence::Once { at: at.to_string() },
        model: None,
        thinking: None,
        approval_mode: None,
        end_at: None,
        max_runs: None,
        enabled,
        notify: ScheduleNotify::All,
        new_chat_each_run: true,
        probe_command: None,
        probe_description: None,
        agent_trigger: ScheduleAgentTrigger::Always,
        result_mode: crate::contracts::ScheduleResultMode::Structured,
        invokes_external_model: false,
    }
}

fn daily_draft(end_at: Option<String>, enabled: bool) -> ScheduleDraft {
    ScheduleDraft {
        id: None,
        name: "每日".to_string(),
        prompt: "run".to_string(),
        attached_ideas: vec![],
        ideas_dispatch_preset_id: None,
        cwd: "/tmp".to_string(),
        mode: crate::contracts::SpaceMode::Code,
        run_mode: ScheduleRunMode::Local,
        cadence: ScheduleCadence::Daily {
            time: "09:00".to_string(),
            weekdays: vec![],
            every: 1,
            anchor: None,
        },
        model: None,
        thinking: None,
        approval_mode: None,
        end_at,
        max_runs: None,
        enabled,
        notify: ScheduleNotify::All,
        new_chat_each_run: true,
        probe_command: None,
        probe_description: None,
        agent_trigger: ScheduleAgentTrigger::Always,
        result_mode: crate::contracts::ScheduleResultMode::Structured,
        invokes_external_model: false,
    }
}

fn attached_idea(id: &str, kind: BacklogKind, text: &str, images: &[&str]) -> AttachedIdeaItem {
    AttachedIdeaItem {
        id: id.to_owned(),
        kind,
        text: text.to_owned(),
        images: images.iter().map(|p| (*p).to_owned()).collect(),
    }
}

#[test]
fn migration_and_single_use_idea_queue_preserve_edits() {
    let conn = setup_test_db();
    let mut draft = daily_draft(None, true);
    let old = upsert(&conn, &draft).unwrap();
    conn.execute_batch(
        "ALTER TABLE schedules DROP COLUMN attached_ideas; PRAGMA user_version = 32;",
    )
    .unwrap();
    crate::db::migrate(&conn).unwrap();
    assert!(get(&conn, &old.id)
        .unwrap()
        .unwrap()
        .attached_ideas
        .is_empty());

    draft.prompt.clear();
    assert!(upsert(&conn, &draft).is_err());
    draft.attached_ideas = vec![attached_idea("i", BacklogKind::Idea, "initial", &["a.png"])];
    let new = upsert(&conn, &draft).unwrap();
    assert_eq!(new.attached_ideas, draft.attached_ideas);
    draft.id = Some(new.id.clone());
    draft.attached_ideas[0].text = "edited 🖼️ #1".into();
    upsert(&conn, &draft).unwrap();
    conn.pragma_update(None, "user_version", 32).unwrap();
    crate::db::migrate(&conn).unwrap();
    assert_eq!(
        take_attached_ideas(&conn, &new.id).unwrap(),
        draft.attached_ideas
    );
    assert!(take_attached_ideas(&conn, &new.id).unwrap().is_empty());
    assert!(get(&conn, &new.id)
        .unwrap()
        .unwrap()
        .attached_ideas
        .is_empty());
}

#[test]
fn execution_prompt_numbers_images_across_items_and_appends_unreferenced_images() {
    let items = [
        attached_idea(
            "bug",
            BacklogKind::Bug,
            "见 🖼️ #2 和 [图片: a.png]",
            &["a.png", "b.png"],
        ),
        attached_idea(
            "idea",
            BacklogKind::Idea,
            "🖼️#1 / [Image #9: b.png]",
            &["a.png", "c.png"],
        ),
    ];
    let (prompt, images, ids) =
        build_schedule_execution_prompt("  处理  ", Some("  变化  "), &items);
    assert_eq!(images, ["b.png", "a.png", "c.png"]);
    assert_eq!(ids, ["bug", "idea"]);
    assert_eq!(prompt, "<automation_check_output>\n变化\n</automation_check_output>\n\n处理\n\n[缺陷] 见 [Image #1: b.png] 和 [Image #2: a.png]\n\n[想法] [Image #2: a.png] / [Image #1: b.png]\n[Image #3: c.png]");
    assert_eq!(
        build_schedule_execution_prompt(" ", Some("\n"), &[]).0,
        "请根据自动化触发上下文执行检查并汇报结果。"
    );
}

#[test]
fn execution_prompt_applies_dispatch_preset_only_to_attached_ideas() {
    let items = [attached_idea("a1", BacklogKind::Idea, "检查导出脚本", &[])];
    let confirm = crate::backlog::prompt::default_dispatch_preset("confirm").unwrap();
    let plain = crate::backlog::prompt::default_dispatch_preset("plain").unwrap();

    let (wrapped, _, _) =
        build_schedule_execution_prompt_with_preset("基础指令", None, &items, Some(&confirm));
    assert_eq!(
        wrapped,
        format!("基础指令\n\n{}\n\n[想法] 检查导出脚本", confirm.prefix)
    );

    let (as_is, _, _) =
        build_schedule_execution_prompt_with_preset("基础指令", None, &items, Some(&plain));
    assert_eq!(as_is, "基础指令\n\n[想法] 检查导出脚本");

    // Empty attached list ignores dispatch preset completely.
    let (no_ideas, _, _) =
        build_schedule_execution_prompt_with_preset("基础指令", None, &[], Some(&confirm));
    assert_eq!(no_ideas, "基础指令");
}

#[test]
fn test_validation_errors() {
    let conn = setup_test_db();
    let future = (chrono::Utc::now() + Duration::days(1)).to_rfc3339();
    let past = (chrono::Utc::now() - Duration::days(1)).to_rfc3339();

    // once.at in the past → Err.
    let e = upsert(&conn, &once_draft(&past, true)).unwrap_err();
    assert_eq!(e, "请选择未来的时间");
    // once.at unparseable.
    assert!(upsert(&conn, &once_draft("not-a-date", true)).is_err());
    // interval < 1 → Err; one minute is accepted.
    let mut d = daily_draft(None, true);
    d.cadence = ScheduleCadence::Interval { minutes: 0 };
    assert_eq!(upsert(&conn, &d).unwrap_err(), "间隔至少 1 分钟");
    d.cadence = ScheduleCadence::Interval { minutes: 1 };
    assert!(upsert(&conn, &d).is_ok());
    // bad HH:MM → Err.
    let mut d2 = daily_draft(None, true);
    d2.cadence = ScheduleCadence::Daily {
        time: "25:00".to_string(),
        weekdays: vec![],
        every: 1,
        anchor: None,
    };
    assert_eq!(upsert(&conn, &d2).unwrap_err(), "时间格式需为 HH:MM");
    // monthly day out of range.
    let mut d3 = daily_draft(None, true);
    d3.cadence = ScheduleCadence::Monthly {
        day: 0,
        time: "09:00".to_string(),
        every: 1,
        anchor: None,
    };
    assert_eq!(upsert(&conn, &d3).unwrap_err(), "每月日期需在 1-31 之间");
    // past end_at → Err.
    let e4 = upsert(&conn, &daily_draft(Some(past.clone()), true)).unwrap_err();
    assert_eq!(e4, "结束时间需晚于现在");
    // valid drafts still work.
    upsert(&conn, &once_draft(&future, true)).unwrap();
    upsert(&conn, &daily_draft(Some(future.clone()), true)).unwrap();
}

#[test]
fn test_once_completes_after_run() {
    let conn = setup_test_db();
    let future = (chrono::Utc::now() + Duration::minutes(30)).to_rfc3339();
    let s = upsert(&conn, &once_draft(&future, true)).unwrap();
    assert_eq!(s.lifecycle, ScheduleLifecycle::Active);
    assert!(s.next_run_at.is_some());

    // Simulate the scheduler dispatch: advance completes a once.
    create_run(&conn, "r1", &s.id, None, ScheduleRunStatus::Running, None).unwrap();
    advance_after_run(&conn, &s, Local::now()).unwrap();
    let done = get(&conn, &s.id).unwrap().unwrap();
    assert!(!done.enabled);
    assert!(done.next_run_at.is_none());
    assert_eq!(done.lifecycle, ScheduleLifecycle::Completed);

    // Re-enabling a completed once is refused.
    let e = set_enabled(&conn, &s.id, true).unwrap_err();
    assert_eq!(e, "一次性任务已执行，请复制或重新创建");
}

#[test]
fn test_recurring_past_end_at_completes() {
    let conn = setup_test_db();
    let future_end = (chrono::Utc::now() + Duration::days(1)).to_rfc3339();
    let s = upsert(&conn, &daily_draft(Some(future_end), true)).unwrap();
    assert_eq!(s.lifecycle, ScheduleLifecycle::Active);

    // end_at already passed → re-enabling is refused.
    let paused = set_enabled(&conn, &s.id, false).unwrap();
    assert_eq!(paused.lifecycle, ScheduleLifecycle::Paused);
    conn.execute(
        "UPDATE schedules SET end_at = '2020-01-01T00:00:00Z' WHERE id = ?1",
        params![s.id],
    )
    .unwrap();
    let e = set_enabled(&conn, &s.id, true).unwrap_err();
    assert_eq!(e, "结束时间已过，请先修改结束时间");
    // Lifecycle reflects the passed end.
    let s2 = get(&conn, &s.id).unwrap().unwrap();
    assert_eq!(s2.lifecycle, ScheduleLifecycle::Completed);
}

#[test]
fn test_derive_lifecycle_states() {
    let now = Local::now();
    let base = Schedule {
        id: "s".to_string(),
        name: "n".to_string(),
        prompt: "p".to_string(),
        attached_ideas: vec![],
        ideas_dispatch_preset_id: None,
        cwd: "/tmp".to_string(),
        mode: crate::contracts::SpaceMode::Code,
        run_mode: ScheduleRunMode::Local,
        cadence: ScheduleCadence::Interval { minutes: 15 },
        model: None,
        thinking: None,
        approval_mode: None,
        enabled: true,
        next_run_at: None,
        last_run_at: None,
        last_run_status: None,
        created_at: String::new(),
        updated_at: String::new(),
        end_at: None,
        lifecycle: ScheduleLifecycle::Active,
        notify: ScheduleNotify::All,
        new_chat_each_run: true,
        max_runs: None,
        runs_done: 0,
        probe_command: None,
        probe_description: None,
        agent_trigger: ScheduleAgentTrigger::Always,
        result_mode: crate::contracts::ScheduleResultMode::Structured,
        invokes_external_model: false,
        last_run_phase: None,
        last_run_session_id: None,
    };
    assert_eq!(
        derive_lifecycle(&base, false, now),
        ScheduleLifecycle::Active
    );
    let paused = Schedule {
        enabled: false,
        ..base.clone()
    };
    assert_eq!(
        derive_lifecycle(&paused, false, now),
        ScheduleLifecycle::Paused
    );
    // The current one-shot occurrence completed, regardless of old history.
    let once = Schedule {
        cadence: ScheduleCadence::Once {
            at: "2999-01-01T00:00:00Z".to_string(),
        },
        last_run_at: Some(now.to_rfc3339()),
        ..base.clone()
    };
    assert_eq!(
        derive_lifecycle(&once, true, now),
        ScheduleLifecycle::Completed
    );
    // Recurring at its run cap → completed even while enabled.
    let capped = Schedule {
        max_runs: Some(3),
        runs_done: 3,
        ..base.clone()
    };
    assert_eq!(
        derive_lifecycle(&capped, false, now),
        ScheduleLifecycle::Completed
    );
}

#[test]
fn test_record_run_start() {
    let conn = setup_test_db();
    let future = (chrono::Utc::now() + Duration::days(1)).to_rfc3339();
    let s = upsert(&conn, &once_draft(&future, true)).unwrap();
    record_run_start(&conn, &s.id, "2026-10-12T00:00:00Z").unwrap();
    let s2 = get(&conn, &s.id).unwrap().unwrap();
    assert_eq!(s2.last_run_at.as_deref(), Some("2026-10-12T00:00:00Z"));
    // next_run untouched by the stamp.
    assert!(s2.next_run_at.is_some());
}

/// A draft JSON without the new fields deserializes to the backend defaults
/// (mode=code, notify=all, newChatEachRun=true); explicit values round-trip.
#[test]
fn test_draft_deserialize_defaults() {
    let json = serde_json::json!({
        "name": "n",
        "prompt": "p",
        "cwd": "/tmp",
        "cadence": { "kind": "interval", "minutes": 60 },
    });
    let draft: ScheduleDraft = serde_json::from_value(json).unwrap();
    assert!(draft.attached_ideas.is_empty());
    assert_eq!(draft.mode, crate::contracts::SpaceMode::Code);
    assert_eq!(draft.notify, ScheduleNotify::All);
    assert!(draft.new_chat_each_run);

    let json2 = serde_json::json!({
        "name": "n",
        "prompt": "p",
        "cwd": "/tmp",
        "mode": "research",
        "cadence": { "kind": "interval", "minutes": 60 },
        "notify": "important",
        "newChatEachRun": false,
    });
    let draft2: ScheduleDraft = serde_json::from_value(json2).unwrap();
    assert_eq!(draft2.mode, crate::contracts::SpaceMode::Research);
    assert_eq!(serde_json::to_value(&draft2).unwrap()["mode"], "research");
    assert_eq!(draft2.notify, ScheduleNotify::Important);
    assert!(!draft2.new_chat_each_run);
}

/// The pure inbox gating decision: `all` always, `important` on failure or
/// attention-needed, `none` never.
#[test]
fn test_should_create_inbox_todo() {
    for notify in [
        ScheduleNotify::All,
        ScheduleNotify::Important,
        ScheduleNotify::None,
    ] {
        for ok in [true, false] {
            for attention in [true, false] {
                let want = match notify {
                    ScheduleNotify::All => true,
                    ScheduleNotify::Important => !ok || attention,
                    ScheduleNotify::None => false,
                };
                assert_eq!(should_create_inbox_todo(notify, ok, attention), want);
            }
        }
    }
    // Spot-check the documented semantics.
    assert!(should_create_inbox_todo(
        ScheduleNotify::Important,
        false,
        false
    ));
    assert!(should_create_inbox_todo(
        ScheduleNotify::Important,
        true,
        true
    ));
    assert!(!should_create_inbox_todo(
        ScheduleNotify::Important,
        true,
        false
    ));
}

/// notify / new_chat_each_run persist through upsert (insert + update).
#[test]
fn test_notify_fields_persisted() {
    let conn = setup_test_db();
    let mut d = daily_draft(None, true);
    d.notify = ScheduleNotify::Important;
    d.new_chat_each_run = false;
    let s = upsert(&conn, &d).unwrap();
    assert_eq!(s.notify, ScheduleNotify::Important);
    assert!(!s.new_chat_each_run);
    let fetched = get(&conn, &s.id).unwrap().unwrap();
    assert_eq!(fetched.notify, ScheduleNotify::Important);
    assert!(!fetched.new_chat_each_run);

    let d2 = ScheduleDraft {
        id: Some(s.id.clone()),
        notify: ScheduleNotify::None,
        new_chat_each_run: true,
        ..d
    };
    let updated = upsert(&conn, &d2).unwrap();
    assert_eq!(updated.notify, ScheduleNotify::None);
    assert!(updated.new_chat_each_run);
}

/// Resume lookup returns the newest run's session file, skipping runs
/// without a session and sessions without a file path.
#[test]
fn test_last_run_session_file() {
    let conn = setup_test_db();
    let s = upsert(&conn, &daily_draft(None, true)).unwrap();
    assert_eq!(last_run_session_file(&conn, &s.id).unwrap(), None);

    // Oldest first (started_at order decides, not insertion order).
    conn.execute(
        "INSERT INTO schedule_runs(id, schedule_id, session_id, status, started_at)
         VALUES('r1', ?1, 's-old', 'ok', '2026-10-01T00:00:00Z')",
        params![s.id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO schedule_runs(id, schedule_id, session_id, status, started_at)
         VALUES('r2', ?1, NULL, 'error', '2026-10-03T00:00:00Z')",
        params![s.id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO schedule_runs(id, schedule_id, session_id, status, started_at)
         VALUES('r3', ?1, 's-new', 'ok', '2026-10-02T00:00:00Z')",
        params![s.id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO session_meta(session_id, file_path) VALUES('s-old', '/tmp/old.jsonl')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO session_meta(session_id, file_path) VALUES('s-new', '/tmp/new.jsonl')",
        [],
    )
    .unwrap();

    // r2 is newest but has no session → falls back to r3's file.
    assert_eq!(
        last_run_session_file(&conn, &s.id).unwrap().as_deref(),
        Some("/tmp/new.jsonl")
    );
}

/// `every` > 1 without weekdays: occurrences are `anchor + k*every` local days.
#[test]
fn test_next_run_every_n_days() {
    // Anchor Oct 1, every 2 days → Oct 1, 3, 5, …
    let c = ScheduleCadence::Daily {
        time: "09:00".to_string(),
        weekdays: vec![],
        every: 2,
        anchor: Some("2026-10-01".to_string()),
    };
    // 08:00 on Oct 3 (an on-phase day) → same day.
    assert_eq!(
        next_run(&c, make_local(2026, 10, 3, 8, 0)).unwrap(),
        make_local(2026, 10, 3, 9, 0)
    );
    // 10:00 on Oct 3 (instant passed) → next on-phase day Oct 5.
    assert_eq!(
        next_run(&c, make_local(2026, 10, 3, 10, 0)).unwrap(),
        make_local(2026, 10, 5, 9, 0)
    );
    // An off-phase day (Oct 4) is skipped entirely.
    assert_eq!(
        next_run(&c, make_local(2026, 10, 4, 8, 0)).unwrap(),
        make_local(2026, 10, 5, 9, 0)
    );
}

/// `every` > 1 with weekdays: whole weeks (Monday-start) every `every` weeks
/// counting from the anchor's week; the listed weekdays inside them fire.
#[test]
fn test_next_run_every_n_weeks_weekdays() {
    // Anchor Wed 2026-10-14 (Mon-start week Oct 12-18); every 2 weeks on Wed/Fri.
    let c = ScheduleCadence::Daily {
        time: "09:00".to_string(),
        weekdays: vec![3, 5],
        every: 2,
        anchor: Some("2026-10-14".to_string()),
    };
    // Wed Sep 30 08:00 → Wed Oct 14 (weeks Oct 12 and Oct 26 fire; Oct 5 skipped).
    assert_eq!(
        next_run(&c, make_local(2026, 9, 30, 8, 0)).unwrap(),
        make_local(2026, 10, 14, 9, 0)
    );
    // After Wed Oct 14's instant → Fri Oct 16 (same firing week), not Oct 28.
    assert_eq!(
        next_run(&c, make_local(2026, 10, 14, 10, 0)).unwrap(),
        make_local(2026, 10, 16, 9, 0)
    );
    // A weekday inside an off week (Fri Oct 23) is skipped → Wed Oct 28.
    assert_eq!(
        next_run(&c, make_local(2026, 10, 23, 8, 0)).unwrap(),
        make_local(2026, 10, 28, 9, 0)
    );
}

/// `every` > 1 monthly: every `every` months counted from the anchor month,
/// keeping the day-of-month clamp.
#[test]
fn test_next_run_every_n_months() {
    // Anchor 2026-01-31, every 3 months, day 31 → Jan 31, Apr 30, Jul 31,
    // Oct 31 (off-phase months are skipped; 31 clamps in 30-day months).
    let c = ScheduleCadence::Monthly {
        day: 31,
        time: "09:00".to_string(),
        every: 3,
        anchor: Some("2026-01-31".to_string()),
    };
    // After Jan 31 09:00 → Apr 30 (Feb/Mar off-phase; April has 30 days).
    assert_eq!(
        next_run(&c, make_local(2026, 1, 31, 10, 0)).unwrap(),
        make_local(2026, 4, 30, 9, 0)
    );
    // Mid-cycle: Mar 15 → still Apr 30.
    assert_eq!(
        next_run(&c, make_local(2026, 3, 15, 10, 0)).unwrap(),
        make_local(2026, 4, 30, 9, 0)
    );
    // Apr 30 09:30 (instant passed) → Jul 31 (July has 31 days, no clamp).
    assert_eq!(
        next_run(&c, make_local(2026, 4, 30, 9, 30)).unwrap(),
        make_local(2026, 7, 31, 9, 0)
    );
}

/// Legacy stored cadence JSON (no `every`/`anchor`) deserializes to
/// `every = 1, anchor = None` — identical semantics to before.
#[test]
fn test_cadence_deserialize_legacy() {
    let daily: ScheduleCadence =
        serde_json::from_str(r#"{"kind":"daily","time":"09:00","weekdays":[1]}"#).unwrap();
    assert_eq!(
        daily,
        ScheduleCadence::Daily {
            time: "09:00".to_string(),
            weekdays: vec![1],
            every: 1,
            anchor: None,
        }
    );
    let monthly: ScheduleCadence =
        serde_json::from_str(r#"{"kind":"monthly","day":15,"time":"08:30"}"#).unwrap();
    assert_eq!(
        monthly,
        ScheduleCadence::Monthly {
            day: 15,
            time: "08:30".to_string(),
            every: 1,
            anchor: None,
        }
    );
    // every=1 does not add fields to serialized JSON (legacy round-trip).
    assert!(!serde_json::to_string(&daily).unwrap().contains("every"));
}

/// `every`/`anchor`/`max_runs` validation + anchor normalization on save.
#[test]
fn test_every_anchor_and_cap_validation() {
    let conn = setup_test_db();

    // every = 0 → Err.
    let mut d = daily_draft(None, true);
    if let ScheduleCadence::Daily { every, .. } = &mut d.cadence {
        *every = 0;
    }
    assert_eq!(upsert(&conn, &d).unwrap_err(), "重复间隔需在 1-999 之间");
    // every = 1000 → Err.
    let mut d = daily_draft(None, true);
    if let ScheduleCadence::Daily { every, .. } = &mut d.cadence {
        *every = 1000;
    }
    assert_eq!(upsert(&conn, &d).unwrap_err(), "重复间隔需在 1-999 之间");
    // anchor that is not YYYY-MM-DD → Err.
    let mut d = daily_draft(None, true);
    if let ScheduleCadence::Daily { every, anchor, .. } = &mut d.cadence {
        *every = 2;
        *anchor = Some("2026/10/01".to_string());
    }
    assert_eq!(
        upsert(&conn, &d).unwrap_err(),
        "重复起始日期格式需为 YYYY-MM-DD"
    );
    // max_runs = 0 → Err.
    let mut d = daily_draft(None, true);
    d.max_runs = Some(0);
    assert_eq!(upsert(&conn, &d).unwrap_err(), "运行次数需至少为 1");

    // every > 1 without anchor → backend fills today's local date.
    let mut d = daily_draft(None, true);
    if let ScheduleCadence::Daily { every, .. } = &mut d.cadence {
        *every = 2;
    }
    let s = upsert(&conn, &d).unwrap();
    let today = Local::now().date_naive().format("%Y-%m-%d").to_string();
    match s.cadence {
        ScheduleCadence::Daily { every, anchor, .. } => {
            assert_eq!(every, 2);
            assert_eq!(anchor.as_deref(), Some(today.as_str()));
        }
        _ => panic!("expected daily cadence"),
    }

    // every == 1 keeps no anchor even if the draft carried one.
    let mut d = daily_draft(None, true);
    if let ScheduleCadence::Daily { anchor, .. } = &mut d.cadence {
        *anchor = Some("2020-01-01".to_string());
    }
    let s = upsert(&conn, &d).unwrap();
    match s.cadence {
        ScheduleCadence::Daily { anchor, .. } => assert!(anchor.is_none()),
        _ => panic!("expected daily cadence"),
    }
}

/// `max_runs` end condition: `runs_done` increments on each started run, the
/// schedule completes at the cap, and raising/clearing the cap via save
/// re-activates it while keeping `runs_done`.
#[test]
fn test_max_runs_completes() {
    let conn = setup_test_db();
    let mut d = daily_draft(None, true);
    d.max_runs = Some(2);
    let s = upsert(&conn, &d).unwrap();
    assert_eq!(s.max_runs, Some(2));
    assert_eq!(s.runs_done, 0);
    assert_eq!(s.lifecycle, ScheduleLifecycle::Active);

    // First run starts: counter increments, schedule stays enabled.
    record_run_start(&conn, &s.id, &crate::schedules::store::now_rfc3339()).unwrap();
    let s = get(&conn, &s.id).unwrap().unwrap();
    assert_eq!(s.runs_done, 1);
    assert!(s.enabled);
    assert!(s.next_run_at.is_some());

    // Second run reaches the cap → enabled=0, next_run_at=NULL, completed.
    record_run_start(&conn, &s.id, &crate::schedules::store::now_rfc3339()).unwrap();
    let s = get(&conn, &s.id).unwrap().unwrap();
    assert_eq!(s.runs_done, 2);
    assert!(!s.enabled);
    assert!(s.next_run_at.is_none());
    assert_eq!(s.lifecycle, ScheduleLifecycle::Completed);

    // Toggling it back on is refused while capped.
    let e = set_enabled(&conn, &s.id, true).unwrap_err();
    assert_eq!(e, "已达到运行次数上限，请先编辑任务");

    // Raising the cap re-derives: enabled with a fresh next_run_at; runs_done kept.
    let mut d2 = daily_draft(None, true);
    d2.id = Some(s.id.clone());
    d2.max_runs = Some(5);
    let s = upsert(&conn, &d2).unwrap();
    assert!(s.enabled);
    assert!(s.next_run_at.is_some());
    assert_eq!(s.runs_done, 2);
    assert_eq!(s.lifecycle, ScheduleLifecycle::Active);

    // Lowering the cap back to runs_done completes it again.
    let mut d3 = daily_draft(None, true);
    d3.id = Some(s.id.clone());
    d3.max_runs = Some(2);
    let s = upsert(&conn, &d3).unwrap();
    assert!(!s.enabled);
    assert!(s.next_run_at.is_none());
    assert_eq!(s.lifecycle, ScheduleLifecycle::Completed);

    // Clearing the cap (None = unlimited) re-activates.
    let mut d4 = daily_draft(None, true);
    d4.id = Some(s.id.clone());
    let s = upsert(&conn, &d4).unwrap();
    assert!(s.enabled);
    assert_eq!(s.max_runs, None);
    assert_eq!(s.lifecycle, ScheduleLifecycle::Active);
}

/// `next_run_at` strings carry differing UTC offsets (DST / timezone change):
/// due-ness and the earliest wake-up must compare instants, not strings.
#[test]
fn test_due_compares_instants_across_offsets() {
    use crate::schedules::store::{earliest_next_run, find_due};
    let conn = setup_test_db();
    let a = upsert(&conn, &daily_draft(None, true)).unwrap();
    let b = upsert(&conn, &daily_draft(None, true)).unwrap();
    // A = 13:00Z, B = 13:30Z; lexicographically B ("08:30") sorts before A ("09:00").
    for (id, at) in [
        (&a.id, "2026-11-02T09:00:00-04:00"),
        (&b.id, "2026-11-02T08:30:00-05:00"),
    ] {
        conn.execute(
            "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
            params![id, at],
        )
        .unwrap();
    }
    let due = find_due(&conn, "2026-11-02T13:10:00+00:00").unwrap();
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].id, a.id);
    let earliest = earliest_next_run(&conn).unwrap().unwrap();
    assert_eq!(
        earliest.with_timezone(&chrono::Utc).to_rfc3339(),
        "2026-11-02T13:00:00+00:00"
    );
}

#[test]
fn rescheduled_once_has_a_new_occurrence_and_preserves_history() {
    let conn = setup_test_db();
    let future = (chrono::Utc::now() + Duration::days(1)).to_rfc3339();
    let mut draft = once_draft(&future, true);
    let first = upsert(&conn, &draft).unwrap();
    claim_run(&conn, &first.id, "first", None).unwrap();
    update_run(
        &conn,
        "first",
        None,
        ScheduleRunStatus::Ok,
        Some(&now_rfc3339()),
        None,
    )
    .unwrap();
    assert_eq!(
        get(&conn, &first.id).unwrap().unwrap().lifecycle,
        ScheduleLifecycle::Completed
    );

    draft.id = Some(first.id.clone());
    draft.cadence = ScheduleCadence::Once {
        at: (chrono::Utc::now() + Duration::days(2)).to_rfc3339(),
    };
    // Saving a paused reschedule must not still derive Completed from old runs.
    draft.enabled = false;
    let paused = upsert(&conn, &draft).unwrap();
    assert_eq!(paused.lifecycle, ScheduleLifecycle::Paused);
    assert_eq!(paused.runs_done, 1);
    assert!(paused.last_run_at.is_none());
    let active = set_enabled(&conn, &first.id, true).unwrap();
    assert_eq!(active.lifecycle, ScheduleLifecycle::Active);
    assert!(active.next_run_at.is_some());
    assert_eq!(list_runs(&conn, &first.id, 10).unwrap().len(), 1);
    claim_run(&conn, &first.id, "second", None).unwrap();
    assert_eq!(
        get(&conn, &first.id).unwrap().unwrap().lifecycle,
        ScheduleLifecycle::Completed
    );
}

#[test]
fn manual_claim_enforces_cap_and_rolls_back_failed_claims() {
    let conn = setup_test_db();
    let mut draft = daily_draft(None, true);
    draft.max_runs = Some(1);
    let schedule = upsert(&conn, &draft).unwrap();
    claim_run(&conn, &schedule.id, "only", None).unwrap();
    update_run(
        &conn,
        "only",
        None,
        ScheduleRunStatus::Ok,
        Some(&now_rfc3339()),
        None,
    )
    .unwrap();
    assert!(claim_run(&conn, &schedule.id, "over-cap", None)
        .unwrap_err()
        .contains("上限"));
    let capped = get(&conn, &schedule.id).unwrap().unwrap();
    assert_eq!(capped.runs_done, 1);
    assert!(!capped.enabled);
    assert!(capped.next_run_at.is_none());
    assert_eq!(list_runs(&conn, &schedule.id, 10).unwrap().len(), 1);

    let other = upsert(&conn, &daily_draft(None, true)).unwrap();
    // An insertion failure must not increment the counter or consume its time.
    assert!(claim_run(&conn, &other.id, "only", None).is_err());
    assert_eq!(get(&conn, &other.id).unwrap().unwrap().runs_done, 0);
}

#[test]
fn automatic_claim_rechecks_occurrence_and_cannot_exceed_cap() {
    let conn = setup_test_db();
    let mut draft = daily_draft(None, true);
    draft.max_runs = Some(1);
    let schedule = upsert(&conn, &draft).unwrap();
    let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
    conn.execute(
        "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
        params![schedule.id, due],
    )
    .unwrap();
    claim_run(&conn, &schedule.id, "auto", Some(&due)).unwrap();
    assert!(claim_run(&conn, &schedule.id, "stale", Some(&due)).is_err());
    assert!(claim_run(&conn, &schedule.id, "manual", None).is_err());
    let capped = get(&conn, &schedule.id).unwrap().unwrap();
    assert_eq!(capped.runs_done, 1);
    assert!(!capped.enabled);
    assert!(capped.next_run_at.is_none());
    assert_eq!(list_runs(&conn, &schedule.id, 10).unwrap().len(), 1);
}

#[test]
fn manual_and_automatic_claims_use_latest_mode_and_workspace() {
    for automatic in [false, true] {
        let conn = setup_test_db();
        let mut draft = daily_draft(None, true);
        draft.mode = crate::contracts::SpaceMode::Work;
        draft.cwd = "/tmp/scheduled-work".to_string();
        let schedule = upsert(&conn, &draft).unwrap();
        let due = "2020-01-01T00:00:00Z";
        conn.execute(
            "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
            params![schedule.id, due],
        )
        .unwrap();
        let snapshot = crate::schedules::store::find_due(&conn, &now_rfc3339())
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(snapshot.mode, crate::contracts::SpaceMode::Work);
        assert_eq!(snapshot.cwd, "/tmp/scheduled-work");

        // Saving after the timer read must update execution metadata, not its occurrence.
        draft.id = Some(schedule.id.clone());
        draft.mode = crate::contracts::SpaceMode::Research;
        draft.cwd = "/tmp/scheduled-research".to_string();
        upsert(&conn, &draft).unwrap();
        let persisted = list(&conn).unwrap().pop().unwrap();
        assert_eq!(persisted.mode, crate::contracts::SpaceMode::Research);
        assert_eq!(persisted.cwd, "/tmp/scheduled-research");

        let expected_next = if automatic {
            snapshot.next_run_at.as_deref()
        } else {
            None
        };
        let (claimed, run, _) = claim_run(&conn, &snapshot.id, "current", expected_next).unwrap();
        assert_eq!(claimed.mode, crate::contracts::SpaceMode::Research);
        assert_eq!(claimed.cwd, "/tmp/scheduled-research");
        assert_eq!(run.schedule_id, schedule.id);
    }
}

#[test]
fn manual_and_timer_claims_share_active_guard_without_counting_skips() {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let schedule = upsert(&conn, &daily_draft(None, true)).unwrap();
    let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
    conn.execute(
        "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
        params![schedule.id, due],
    )
    .unwrap();
    claim_run(&conn, &schedule.id, "manual", None).unwrap();
    assert!(claim_run(&conn, &schedule.id, "timer", Some(&due)).is_err());
    assert!(claim_run(&conn, &schedule.id, "manual-again", None).is_err());
    let runs = list_runs(&conn, &schedule.id, 10).unwrap();
    assert_eq!(
        runs.iter()
            .filter(|r| r.status == ScheduleRunStatus::Running)
            .count(),
        1
    );
    assert_eq!(
        runs.iter()
            .filter(|r| r.status == ScheduleRunStatus::Skipped)
            .count(),
        1
    );
    let current = get(&conn, &schedule.id).unwrap().unwrap();
    assert_eq!(current.runs_done, 1);
    assert_ne!(current.next_run_at.as_deref(), Some(due.as_str()));
}

#[test]
fn deletion_cannot_outlive_an_active_claim_or_create_an_orphan() {
    let conn = setup_test_db();
    conn.execute_batch("PRAGMA foreign_keys = ON").unwrap();
    let schedule = upsert(&conn, &daily_draft(None, true)).unwrap();
    claim_run(&conn, &schedule.id, "active", None).unwrap();
    assert!(delete(&conn, &schedule.id)
        .unwrap_err()
        .contains("仍在运行"));
    assert!(get(&conn, &schedule.id).unwrap().is_some());
    update_run(
        &conn,
        "active",
        None,
        ScheduleRunStatus::Ok,
        Some(&now_rfc3339()),
        None,
    )
    .unwrap();
    delete(&conn, &schedule.id).unwrap();
    assert!(claim_run(&conn, &schedule.id, "after-delete", None).is_err());
    assert!(list_runs(&conn, &schedule.id, 10).unwrap().is_empty());
}

#[test]
fn concurrent_manual_and_timer_dispatch_have_one_active_run() {
    use std::sync::{Arc, Barrier, Mutex};
    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let schedule = upsert(&conn, &daily_draft(None, true)).unwrap();
    let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
    conn.execute(
        "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
        params![schedule.id, due],
    )
    .unwrap();
    // Same shared-connection lock as AppState, with both triggers released together.
    let db = Arc::new(Mutex::new(conn));
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = [false, true]
        .into_iter()
        .map(|automatic| {
            let db = Arc::clone(&db);
            let barrier = Arc::clone(&barrier);
            let id = schedule.id.clone();
            let due = due.clone();
            std::thread::spawn(move || {
                barrier.wait();
                let db = db.lock().unwrap();
                claim_run(
                    &db,
                    &id,
                    if automatic { "timer" } else { "manual" },
                    if automatic { Some(due.as_str()) } else { None },
                )
                .is_ok()
            })
        })
        .collect();
    let claimed = handles
        .into_iter()
        .map(|h| h.join().unwrap())
        .filter(|ok| *ok)
        .count();
    assert_eq!(claimed, 1);
    let db = db.lock().unwrap();
    assert_eq!(get(&db, &schedule.id).unwrap().unwrap().runs_done, 1);
    assert_eq!(
        list_runs(&db, &schedule.id, 10)
            .unwrap()
            .iter()
            .filter(|r| r.status == ScheduleRunStatus::Running)
            .count(),
        1
    );
}

#[test]
fn active_one_shot_cannot_be_rescheduled_and_equivalent_instant_stays_completed() {
    let conn = setup_test_db();
    let future = chrono::Utc::now() + Duration::days(1);
    let mut draft = once_draft(&future.to_rfc3339(), true);
    let schedule = upsert(&conn, &draft).unwrap();
    claim_run(&conn, &schedule.id, "active", None).unwrap();
    draft.id = Some(schedule.id.clone());
    draft.cadence = ScheduleCadence::Once {
        at: (future + Duration::days(1)).to_rfc3339(),
    };
    assert!(upsert(&conn, &draft).unwrap_err().contains("仍在运行"));
    update_run(
        &conn,
        "active",
        None,
        ScheduleRunStatus::Ok,
        Some(&now_rfc3339()),
        None,
    )
    .unwrap();
    draft.cadence = ScheduleCadence::Once {
        at: future
            .with_timezone(&chrono::FixedOffset::east_opt(3600).unwrap())
            .to_rfc3339(),
    };
    draft.enabled = false;
    let unchanged = upsert(&conn, &draft).unwrap();
    assert_eq!(unchanged.lifecycle, ScheduleLifecycle::Completed);
    assert!(set_enabled(&conn, &schedule.id, true).is_err());
}

#[test]
fn stale_timer_snapshot_cannot_claim_after_pause_or_delete() {
    for deleted in [false, true] {
        let conn = setup_test_db();
        let schedule = upsert(&conn, &daily_draft(None, true)).unwrap();
        let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
        conn.execute(
            "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
            params![schedule.id, due],
        )
        .unwrap();
        if deleted {
            delete(&conn, &schedule.id).unwrap();
        } else {
            set_enabled(&conn, &schedule.id, false).unwrap();
        }
        assert!(claim_run(&conn, &schedule.id, "stale-timer", Some(&due)).is_err());
        assert!(list_runs(&conn, &schedule.id, 10).unwrap().is_empty());
    }
}

#[test]
fn test_classify_probe_variants() {
    // OnSignal: exit 10 or empty exit 0 => Quiet; exit 20 or stdout exit 0 => WakeAgent; else Failed.
    assert_eq!(
        classify_probe(
            ScheduleAgentTrigger::OnSignal,
            Some(10),
            false,
            "ignored",
            ""
        ),
        ProbeOutcome::Quiet
    );
    assert_eq!(
        classify_probe(ScheduleAgentTrigger::OnSignal, Some(0), false, "  \n", ""),
        ProbeOutcome::Quiet
    );
    assert_eq!(
        classify_probe(
            ScheduleAgentTrigger::OnSignal,
            Some(0),
            false,
            "3 new errors\n",
            ""
        ),
        ProbeOutcome::WakeAgent {
            context: "3 new errors".to_string()
        }
    );
    assert_eq!(
        classify_probe(
            ScheduleAgentTrigger::OnSignal,
            Some(20),
            false,
            "warn",
            "detail"
        ),
        ProbeOutcome::WakeAgent {
            context: "warn\n[stderr]\ndetail".to_string()
        }
    );
    assert!(matches!(
        classify_probe(ScheduleAgentTrigger::OnSignal, Some(1), false, "", "boom"),
        ProbeOutcome::Failed { .. }
    ));

    // Never: exit 0 => ScriptOk; non-zero or timeout => Failed.
    assert_eq!(
        classify_probe(ScheduleAgentTrigger::Never, Some(0), false, "done\n", ""),
        ProbeOutcome::ScriptOk {
            output: "done".to_string()
        }
    );
    assert!(matches!(
        classify_probe(ScheduleAgentTrigger::Never, Some(2), false, "", "bad"),
        ProbeOutcome::Failed { .. }
    ));
    assert!(matches!(
        classify_probe(ScheduleAgentTrigger::Never, Some(0), true, "", ""),
        ProbeOutcome::Failed { .. }
    ));

    // Always: exit 0 => WakeAgent (even empty); non-zero => Failed.
    assert_eq!(
        classify_probe(ScheduleAgentTrigger::Always, Some(0), false, "", ""),
        ProbeOutcome::WakeAgent {
            context: String::new()
        }
    );
    assert!(matches!(
        classify_probe(ScheduleAgentTrigger::Always, Some(1), false, "", "err"),
        ProbeOutcome::Failed { .. }
    ));
}

#[tokio::test]
async fn test_execute_probe_and_state_dir_persistence() {
    let dir = std::env::temp_dir().join(format!("ompws-probe-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let auto_id = format!("test-auto-{}", uuid::Uuid::new_v4());
    let expected_auto_dir = crate::paths::automation_dir(&auto_id);

    // 1. Quiet on empty stdout
    let (code, timed_out, _ms, outcome, _raw) = execute_probe(
        &dir,
        "true",
        ScheduleAgentTrigger::OnSignal,
        Some(&auto_id),
        std::time::Duration::from_secs(5),
    )
    .await;
    assert_eq!(code, Some(0));
    assert!(!timed_out);
    assert_eq!(outcome, ProbeOutcome::Quiet);

    // 2. State file written to OMPWS_STATE_DIR persists across runs
    let (_c1, _t1, _m1, out1, _r1) = execute_probe(
        &dir,
        "echo saved > \"$OMPWS_STATE_DIR/cursor.txt\"",
        ScheduleAgentTrigger::OnSignal,
        Some(&auto_id),
        std::time::Duration::from_secs(5),
    )
    .await;
    assert_eq!(out1, ProbeOutcome::Quiet);

    let (_c2, _t2, _m2, out2, _r2) = execute_probe(
        &dir,
        "cat \"$OMPWS_STATE_DIR/cursor.txt\"",
        ScheduleAgentTrigger::OnSignal,
        Some(&auto_id),
        std::time::Duration::from_secs(5),
    )
    .await;
    assert_eq!(
        out2,
        ProbeOutcome::WakeAgent {
            context: "saved".to_string()
        }
    );

    // 3. Non-zero exit yields Failed
    let (c3, _t3, _m3, out3, _r3) = execute_probe(
        &dir,
        "echo broken >&2; exit 2",
        ScheduleAgentTrigger::OnSignal,
        Some(&auto_id),
        std::time::Duration::from_secs(5),
    )
    .await;
    assert_eq!(c3, Some(2));
    assert_eq!(
        out3,
        ProbeOutcome::Failed {
            output: "broken".to_string()
        }
    );

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&expected_auto_dir);
}

#[test]
fn test_probe_fields_validation_and_roundtrip() {
    let conn = setup_test_db();

    // Never requires probe_command
    let mut bad_never = daily_draft(None, true);
    bad_never.prompt = String::new();
    bad_never.agent_trigger = ScheduleAgentTrigger::Never;
    assert_eq!(
        upsert(&conn, &bad_never).unwrap_err(),
        "请填写本地脚本或命令"
    );

    // OnSignal requires a probe even when a prompt was supplied.
    let mut bad_sig = daily_draft(None, true);
    bad_sig.agent_trigger = ScheduleAgentTrigger::OnSignal;
    assert_eq!(upsert(&conn, &bad_sig).unwrap_err(), "请填写本地脚本或命令");

    // Valid OnSignal round-trip + update_run_with_phase
    let mut d = daily_draft(None, true);
    d.agent_trigger = ScheduleAgentTrigger::OnSignal;
    d.prompt.clear();
    d.probe_command = Some("  echo diff  ".to_string());
    d.probe_description = Some("  检查改动  ".to_string());
    let saved = upsert(&conn, &d).unwrap();
    assert_eq!(saved.agent_trigger, ScheduleAgentTrigger::OnSignal);
    assert!(saved.prompt.is_empty());
    assert_eq!(saved.probe_command.as_deref(), Some("echo diff"));
    assert_eq!(saved.probe_description.as_deref(), Some("检查改动"));

    create_run(
        &conn,
        "r-q",
        &saved.id,
        None,
        ScheduleRunStatus::Running,
        None,
    )
    .unwrap();
    update_run_with_phase(
        &conn,
        "r-q",
        None,
        ScheduleRunStatus::Ok,
        Some(&now_rfc3339()),
        Some("脚本正常，无新变化"),
        ScheduleRunPhase::ProbeQuiet,
        Some("ok"),
    )
    .unwrap();

    let fetched = get(&conn, &saved.id).unwrap().unwrap();
    assert_eq!(fetched.last_run_phase, Some(ScheduleRunPhase::ProbeQuiet));
    let runs = list_runs(&conn, &saved.id, 5).unwrap();
    assert_eq!(runs[0].phase, ScheduleRunPhase::ProbeQuiet);
    assert_eq!(runs[0].probe_output.as_deref(), Some("ok"));
}

#[test]
fn awaiting_run_skips_automatic_triggers_until_explicit_release() {
    use crate::contracts::{TodoKind, TodoSource};
    use crate::todos::store::NewTodo;

    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let schedule = upsert(&conn, &daily_draft(None, true)).unwrap();

    claim_run(&conn, &schedule.id, "r1", None).unwrap();
    update_run_with_phase(
        &conn,
        "r1",
        Some("sess-await-1"),
        ScheduleRunStatus::Ok,
        Some(&now_rfc3339()),
        Some("等待审批"),
        ScheduleRunPhase::Awaiting,
        None,
    )
    .unwrap();

    crate::todos::store::upsert(
        &conn,
        "sched:r1",
        &NewTodo {
            kind: TodoKind::ScheduleRun,
            source: TodoSource::Schedule,
            session_id: Some("sess-await-1".to_string()),
            title: "等待确认".to_string(),
            detail: "已暂停".to_string(),
            payload: serde_json::json!({
                "scheduleId": schedule.id,
                "runId": "r1",
                "ok": true,
                "awaiting": true,
            }),
        },
        true,
    )
    .unwrap();

    // First and second overdue automatic triggers must skip while preserving Awaiting phase
    for skip_id in ["r-skip-1", "r-skip-2"] {
        let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
        conn.execute(
            "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
            params![schedule.id, due],
        )
        .unwrap();
        let err = claim_run(&conn, &schedule.id, skip_id, Some(&due)).unwrap_err();
        assert!(err.contains("等待人工确认"));

        // Make sure subsequent runs sort cleanly later in started_at order
        let later = (chrono::Utc::now() + Duration::seconds(5)).to_rfc3339();
        conn.execute(
            "UPDATE schedule_runs SET started_at = ?2 WHERE id = ?1",
            params![skip_id, later],
        )
        .unwrap();

        let current = get(&conn, &schedule.id).unwrap().unwrap();
        assert_eq!(current.last_run_phase, Some(ScheduleRunPhase::Awaiting));
        assert_eq!(current.last_run_session_id.as_deref(), Some("sess-await-1"));
    }

    // Acknowledging the Inbox item alone does not prove the turn finished.
    conn.execute("UPDATE todos SET status = 'done'", [])
        .unwrap();
    assert!(
        crate::schedules::store::find_open_awaiting_session(&conn, &schedule.id)
            .unwrap()
            .is_some()
    );
    crate::schedules::store::release_awaiting(&conn, &schedule.id, "r1").unwrap();
    let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
    conn.execute(
        "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
        params![schedule.id, due],
    )
    .unwrap();
    let (_s, next_run, _) = claim_run(&conn, &schedule.id, "r-next", Some(&due)).unwrap();
    assert_eq!(next_run.status, ScheduleRunStatus::Running);
}

#[test]
fn queued_and_coalesced_occurrences_survive_and_drain_in_order() {
    use crate::contracts::AutomationOverlapPolicy;
    use crate::schedules::store::claim_pending_run;
    for (policy, expected) in [
        (AutomationOverlapPolicy::Queue, 3),
        (AutomationOverlapPolicy::Coalesce, 1),
    ] {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        let draft = daily_draft(None, true);
        crate::db::save_settings(
            &conn,
            &crate::contracts::Settings {
                automation_overlap_policy: policy,
                ..Default::default()
            },
        )
        .unwrap();
        let schedule = upsert(&conn, &draft).unwrap();
        claim_run(&conn, &schedule.id, "active", None).unwrap();
        for n in 0..3 {
            let due = (chrono::Utc::now() - Duration::minutes(3 - n)).to_rfc3339();
            conn.execute(
                "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
                params![schedule.id, due],
            )
            .unwrap();
            assert!(claim_run(&conn, &schedule.id, &format!("due-{n}"), Some(&due)).is_err());
        }
        let reasons: Vec<String> = conn
            .prepare("SELECT reason FROM schedule_pending WHERE schedule_id = ?1 ORDER BY id")
            .unwrap()
            .query_map(params![schedule.id], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(reasons.len(), expected);
        assert!(reasons
            .iter()
            .all(|reason| reason == "上一次运行仍在进行中"));
        assert!(claim_pending_run(&conn, &schedule.id, "blocked")
            .unwrap()
            .is_none());
        update_run(
            &conn,
            "active",
            None,
            ScheduleRunStatus::Ok,
            Some(&now_rfc3339()),
            None,
        )
        .unwrap();
        for n in 0..expected {
            let id = format!("queued-{n}");
            assert!(claim_pending_run(&conn, &schedule.id, &id)
                .unwrap()
                .is_some());
            assert!(claim_pending_run(&conn, &schedule.id, "second")
                .unwrap()
                .is_none());
            update_run(
                &conn,
                &id,
                None,
                ScheduleRunStatus::Ok,
                Some(&now_rfc3339()),
                None,
            )
            .unwrap();
        }
        assert!(claim_pending_run(&conn, &schedule.id, "empty")
            .unwrap()
            .is_none());
    }
}

#[test]
fn policy_switches_preserve_every_accepted_occurrence() {
    use crate::contracts::{AutomationOverlapPolicy, Settings};
    use crate::schedules::store::claim_pending_run;
    for policy in [
        AutomationOverlapPolicy::Skip,
        AutomationOverlapPolicy::Coalesce,
        AutomationOverlapPolicy::Parallel,
    ] {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        crate::db::save_settings(
            &conn,
            &Settings {
                automation_overlap_policy: AutomationOverlapPolicy::Queue,
                ..Default::default()
            },
        )
        .unwrap();
        let schedule = upsert(&conn, &daily_draft(None, true)).unwrap();
        claim_run(&conn, &schedule.id, "active", None).unwrap();
        for n in 0..3 {
            let due = (chrono::Utc::now() - Duration::minutes(3 - n)).to_rfc3339();
            conn.execute(
                "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
                params![schedule.id, due],
            )
            .unwrap();
            assert!(claim_run(&conn, &schedule.id, &format!("due-{n}"), Some(&due)).is_err());
        }
        let accepted: Vec<(i64, String)> = conn
            .prepare("SELECT id, scheduled_at FROM schedule_pending ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        crate::db::save_settings(
            &conn,
            &Settings {
                automation_overlap_policy: policy,
                ..Default::default()
            },
        )
        .unwrap();
        if policy != AutomationOverlapPolicy::Parallel {
            assert!(claim_pending_run(&conn, &schedule.id, "blocked")
                .unwrap()
                .is_none());
        }
        update_run(
            &conn,
            "active",
            None,
            ScheduleRunStatus::Ok,
            Some(&now_rfc3339()),
            None,
        )
        .unwrap();
        for (n, (pending_id, scheduled_at)) in accepted.iter().enumerate() {
            let oldest: (i64, String) = conn
                .query_row(
                    "SELECT id, scheduled_at FROM schedule_pending ORDER BY id LIMIT 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(&oldest, &(*pending_id, scheduled_at.clone()));
            let id = format!("drained-{n}");
            let (_, _, claimed_policy) = claim_pending_run(&conn, &schedule.id, &id)
                .unwrap()
                .unwrap();
            assert_eq!(claimed_policy, policy);
            if policy != AutomationOverlapPolicy::Parallel {
                assert!(claim_pending_run(&conn, &schedule.id, "blocked-again")
                    .unwrap()
                    .is_none());
            }
            update_run(
                &conn,
                &id,
                None,
                ScheduleRunStatus::Ok,
                Some(&now_rfc3339()),
                None,
            )
            .unwrap();
        }
        assert!(claim_pending_run(&conn, &schedule.id, "empty")
            .unwrap()
            .is_none());
    }
}

#[test]
fn legacy_task_policy_is_not_authoritative_or_reemitted_in_ai_drafts() {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let mut legacy = serde_json::to_value(daily_draft(None, true)).unwrap();
    legacy["overlapPolicy"] = serde_json::json!("parallel");
    let draft: ScheduleDraft = serde_json::from_value(legacy).unwrap();
    // AI authoring receives the serialized current ScheduleDraft, not old client keys.
    assert!(serde_json::to_value(&draft)
        .unwrap()
        .get("overlapPolicy")
        .is_none());
    let schedule = upsert(&conn, &draft).unwrap();
    assert!(serde_json::to_value(&schedule)
        .unwrap()
        .get("overlapPolicy")
        .is_none());
    claim_run(&conn, &schedule.id, "active", None).unwrap();
    let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
    conn.execute(
        "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
        params![schedule.id, due],
    )
    .unwrap();
    assert!(claim_run(&conn, &schedule.id, "automatic", Some(&due)).is_err());
    assert_eq!(
        list_runs(&conn, &schedule.id, 10)
            .unwrap()
            .iter()
            .filter(|run| run.status == ScheduleRunStatus::Running)
            .count(),
        1
    );
}

#[test]
fn latest_global_policy_applies_to_all_claims_and_claimed_snapshots_do_not_change() {
    use crate::contracts::{AutomationOverlapPolicy, Settings};
    let uri = format!(
        "file:global-policy-{}?mode=memory&cache=shared",
        uuid::Uuid::new_v4()
    );
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
        | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
        | rusqlite::OpenFlags::SQLITE_OPEN_URI;
    let conn = Connection::open_with_flags(&uri, flags).unwrap();
    crate::db::migrate(&conn).unwrap();
    let writer = Connection::open_with_flags(&uri, flags).unwrap();
    let schedules = [
        upsert(&conn, &daily_draft(None, true)).unwrap(),
        upsert(&conn, &daily_draft(None, true)).unwrap(),
    ];
    let mut claimed_policies = Vec::new();
    for schedule in &schedules {
        claim_run(
            &conn,
            &schedule.id,
            &format!("manual-{}", schedule.id),
            None,
        )
        .unwrap();
        let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
        conn.execute(
            "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
            params![schedule.id, due],
        )
        .unwrap();
        assert!(claim_run(
            &conn,
            &schedule.id,
            &format!("skip-{}", schedule.id),
            Some(&due)
        )
        .is_err());
    }
    crate::db::save_settings(
        &writer,
        &Settings {
            automation_overlap_policy: AutomationOverlapPolicy::Parallel,
            ..Default::default()
        },
    )
    .unwrap();
    for schedule in &schedules {
        let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
        conn.execute(
            "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
            params![schedule.id, due],
        )
        .unwrap();
        let (claimed, _, policy) = claim_run(
            &conn,
            &schedule.id,
            &format!("parallel-{}", schedule.id),
            Some(&due),
        )
        .unwrap();
        assert_eq!(policy, AutomationOverlapPolicy::Parallel);
        assert!(serde_json::to_value(claimed)
            .unwrap()
            .get("overlapPolicy")
            .is_none());
        claimed_policies.push(policy);
    }
    crate::db::save_settings(&writer, &Settings::default()).unwrap();
    for (schedule, claimed_policy) in schedules.iter().zip(claimed_policies) {
        assert_eq!(claimed_policy, AutomationOverlapPolicy::Parallel);
        let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
        conn.execute(
            "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
            params![schedule.id, due],
        )
        .unwrap();
        assert!(claim_run(
            &conn,
            &schedule.id,
            &format!("serial-{}", schedule.id),
            Some(&due)
        )
        .is_err());
        assert_eq!(
            list_runs(&conn, &schedule.id, 20)
                .unwrap()
                .iter()
                .filter(|run| run.status == ScheduleRunStatus::Running)
                .count(),
            2
        );
        for prefix in ["manual", "parallel"] {
            update_run(
                &conn,
                &format!("{prefix}-{}", schedule.id),
                None,
                ScheduleRunStatus::Ok,
                Some(&now_rfc3339()),
                None,
            )
            .unwrap();
        }
        conn.execute(
            "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
            params![schedule.id, due],
        )
        .unwrap();
        let (_, _, policy) = claim_run(
            &conn,
            &schedule.id,
            &format!("after-{}", schedule.id),
            Some(&due),
        )
        .unwrap();
        assert_eq!(policy, AutomationOverlapPolicy::Skip);
    }
}

#[test]
fn queued_occurrence_waits_for_explicit_release() {
    use crate::contracts::{AutomationOverlapPolicy, TodoKind, TodoSource};
    use crate::schedules::store::claim_pending_run;
    use crate::todos::store::NewTodo;
    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let draft = daily_draft(None, true);
    crate::db::save_settings(
        &conn,
        &crate::contracts::Settings {
            automation_overlap_policy: AutomationOverlapPolicy::Queue,
            ..Default::default()
        },
    )
    .unwrap();
    let schedule = upsert(&conn, &draft).unwrap();
    claim_run(&conn, &schedule.id, "awaiting", None).unwrap();
    update_run_with_phase(
        &conn,
        "awaiting",
        Some("session"),
        ScheduleRunStatus::Ok,
        Some(&now_rfc3339()),
        Some("等待审批"),
        ScheduleRunPhase::Awaiting,
        None,
    )
    .unwrap();
    crate::todos::store::upsert(&conn, "sched:awaiting", &NewTodo {
        kind: TodoKind::ScheduleRun, source: TodoSource::Schedule,
        session_id: Some("session".into()), title: "等待审批".into(), detail: String::new(),
        payload: serde_json::json!({"scheduleId": schedule.id, "runId": "awaiting", "awaiting": true}),
    }, true).unwrap();
    let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
    conn.execute(
        "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
        params![schedule.id, due],
    )
    .unwrap();
    assert!(claim_run(&conn, &schedule.id, "due", Some(&due)).is_err());
    let reason: String = conn
        .query_row("SELECT reason FROM schedule_pending", [], |r| r.get(0))
        .unwrap();
    assert_eq!(reason, "等待人工确认");
    assert!(claim_pending_run(&conn, &schedule.id, "queued")
        .unwrap()
        .is_none());
    conn.execute("UPDATE todos SET status = 'done'", [])
        .unwrap();
    assert!(claim_pending_run(&conn, &schedule.id, "queued")
        .unwrap()
        .is_none());
    crate::schedules::store::release_awaiting(&conn, &schedule.id, "awaiting").unwrap();
    assert!(claim_pending_run(&conn, &schedule.id, "queued")
        .unwrap()
        .is_some());
}

#[test]
fn parallel_automatic_occurrences_claim_together_but_manual_guard_remains() {
    use crate::contracts::AutomationOverlapPolicy;
    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let draft = daily_draft(None, true);
    crate::db::save_settings(
        &conn,
        &crate::contracts::Settings {
            automation_overlap_policy: AutomationOverlapPolicy::Parallel,
            ..Default::default()
        },
    )
    .unwrap();
    let schedule = upsert(&conn, &draft).unwrap();
    claim_run(&conn, &schedule.id, "manual", None).unwrap();
    let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
    conn.execute(
        "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
        params![schedule.id, due],
    )
    .unwrap();
    assert!(claim_run(&conn, &schedule.id, "automatic", Some(&due)).is_ok());
    assert!(claim_run(&conn, &schedule.id, "second-manual", None).is_err());
    assert_eq!(
        list_runs(&conn, &schedule.id, 10)
            .unwrap()
            .iter()
            .filter(|r| r.status == ScheduleRunStatus::Running)
            .count(),
        2
    );
    assert_eq!(recover_stale_runs(&conn, &now_rfc3339()).unwrap(), 0);
}

#[test]
fn concurrent_connections_cannot_claim_the_same_occurrence() {
    use std::sync::{Arc, Barrier};
    let uri = format!(
        "file:overlap-{}?mode=memory&cache=shared",
        uuid::Uuid::new_v4()
    );
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
        | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
        | rusqlite::OpenFlags::SQLITE_OPEN_URI;
    let conn = Connection::open_with_flags(&uri, flags).unwrap();
    crate::db::migrate(&conn).unwrap();
    let schedule = upsert(&conn, &daily_draft(None, true)).unwrap();
    let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
    conn.execute(
        "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
        params![schedule.id, due],
    )
    .unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let threads: Vec<_> = (0..2)
        .map(|n| {
            let uri = uri.clone();
            let id = schedule.id.clone();
            let due = due.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                let db = Connection::open_with_flags(&uri, flags).unwrap();
                barrier.wait();
                claim_run(&db, &id, &format!("race-{n}"), Some(&due)).is_ok()
            })
        })
        .collect();
    assert_eq!(
        threads
            .into_iter()
            .map(|t| t.join().unwrap())
            .filter(|ok| *ok)
            .count(),
        1
    );
    assert_eq!(get(&conn, &schedule.id).unwrap().unwrap().runs_done, 1);
}

#[test]
fn queued_occurrence_persists_across_database_reopen_and_orphan_recovery() {
    use crate::contracts::AutomationOverlapPolicy;
    let path = std::env::temp_dir().join(format!("schedule-queue-{}.sqlite", uuid::Uuid::new_v4()));
    let conn = Connection::open(&path).unwrap();
    crate::db::migrate(&conn).unwrap();
    let draft = daily_draft(None, true);
    crate::db::save_settings(
        &conn,
        &crate::contracts::Settings {
            automation_overlap_policy: AutomationOverlapPolicy::Queue,
            ..Default::default()
        },
    )
    .unwrap();
    let schedule = upsert(&conn, &draft).unwrap();
    claim_run(&conn, &schedule.id, "orphan", None).unwrap();
    let due = (chrono::Utc::now() - Duration::minutes(1)).to_rfc3339();
    conn.execute(
        "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
        params![schedule.id, due],
    )
    .unwrap();
    assert!(claim_run(&conn, &schedule.id, "due", Some(&due)).is_err());
    conn.execute(
        "UPDATE schedule_runs SET owner_pid = NULL WHERE id = 'orphan'",
        [],
    )
    .unwrap();
    drop(conn);

    let conn = Connection::open(&path).unwrap();
    crate::db::migrate(&conn).unwrap();
    assert_eq!(recover_stale_runs(&conn, &now_rfc3339()).unwrap(), 1);
    assert!(
        crate::schedules::store::claim_pending_run(&conn, &schedule.id, "recovered")
            .unwrap()
            .is_some()
    );
    assert!(
        crate::schedules::store::claim_pending_run(&conn, &schedule.id, "duplicate")
            .unwrap()
            .is_none()
    );
    drop(conn);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn explicit_release_targets_only_the_selected_paused_run() {
    use crate::schedules::store::{list_awaiting_runs, release_awaiting};
    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let schedule = upsert(&conn, &daily_draft(None, true)).unwrap();
    claim_run(&conn, &schedule.id, "pause", None).unwrap();
    update_run_with_phase(
        &conn,
        "pause",
        Some("session"),
        ScheduleRunStatus::Ok,
        Some(&now_rfc3339()),
        Some("等待审批"),
        ScheduleRunPhase::Awaiting,
        None,
    )
    .unwrap();
    assert_eq!(
        list_awaiting_runs(&conn, &schedule.id).unwrap()[0].id,
        "pause"
    );
    assert!(release_awaiting(&conn, "different-schedule", "pause").is_err());
    assert!(release_awaiting(&conn, &schedule.id, "missing").is_err());
    release_awaiting(&conn, &schedule.id, "pause").unwrap();
    assert!(list_awaiting_runs(&conn, &schedule.id).unwrap().is_empty());
    let runs = list_runs(&conn, &schedule.id, 10).unwrap();
    assert_eq!(runs[0].status, ScheduleRunStatus::Error);
    assert_eq!(
        runs[0].summary.as_deref(),
        Some("用户明确解除等待，原运行未确认完成")
    );
    assert!(release_awaiting(&conn, &schedule.id, "pause").is_err());
}

#[test]
fn queue_catches_up_each_missed_interval_while_blocked() {
    use crate::contracts::AutomationOverlapPolicy;
    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let mut draft = daily_draft(None, true);
    draft.cadence = ScheduleCadence::Interval { minutes: 1 };
    crate::db::save_settings(
        &conn,
        &crate::contracts::Settings {
            automation_overlap_policy: AutomationOverlapPolicy::Queue,
            ..Default::default()
        },
    )
    .unwrap();
    let schedule = upsert(&conn, &draft).unwrap();
    claim_run(&conn, &schedule.id, "active", None).unwrap();
    let first = (chrono::Utc::now() - Duration::seconds(150)).to_rfc3339();
    conn.execute(
        "UPDATE schedules SET next_run_at = ?2 WHERE id = ?1",
        params![schedule.id, first],
    )
    .unwrap();
    for n in 0..3 {
        let current = get(&conn, &schedule.id).unwrap().unwrap();
        let due = current.next_run_at.unwrap();
        assert!(claim_run(&conn, &schedule.id, &format!("missed-{n}"), Some(&due)).is_err());
    }
    assert!(
        crate::schedules::store::find_due(&conn, &chrono::Utc::now().to_rfc3339())
            .unwrap()
            .is_empty()
    );
    let queued: Vec<String> = conn
        .prepare("SELECT scheduled_at FROM schedule_pending ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(queued.len(), 3);
    assert_eq!(queued[0], first);
    assert!(
        DateTime::parse_from_rfc3339(&queued[0]).unwrap()
            < DateTime::parse_from_rfc3339(&queued[1]).unwrap()
    );
    assert!(
        DateTime::parse_from_rfc3339(&queued[1]).unwrap()
            < DateTime::parse_from_rfc3339(&queued[2]).unwrap()
    );
}

#[test]
fn resume_completion_requires_correct_attempt_and_session() {
    use crate::schedules::store::{begin_awaiting_resume, finish_awaiting_resume};
    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let schedule = upsert(&conn, &daily_draft(None, true)).unwrap();
    claim_run(&conn, &schedule.id, "paused", None).unwrap();
    update_run_with_phase(
        &conn,
        "paused",
        Some("original"),
        ScheduleRunStatus::Ok,
        Some(&now_rfc3339()),
        Some("等待审批"),
        ScheduleRunPhase::Awaiting,
        None,
    )
    .unwrap();
    assert!(begin_awaiting_resume(&conn, &schedule.id, "paused", "other", "attempt").is_err());
    begin_awaiting_resume(&conn, &schedule.id, "paused", "original", "attempt").unwrap();
    assert!(begin_awaiting_resume(&conn, &schedule.id, "paused", "original", "duplicate").is_err());
    assert!(!finish_awaiting_resume(&conn, "paused", "other", "attempt").unwrap());
    assert!(!finish_awaiting_resume(&conn, "paused", "original", "wrong").unwrap());
    assert!(
        crate::schedules::store::find_open_awaiting_session(&conn, &schedule.id)
            .unwrap()
            .is_some()
    );
    assert!(finish_awaiting_resume(&conn, "paused", "original", "attempt").unwrap());
    assert!(
        crate::schedules::store::find_open_awaiting_session(&conn, &schedule.id)
            .unwrap()
            .is_none()
    );
    assert!(!finish_awaiting_resume(&conn, "paused", "original", "attempt").unwrap());
}

#[test]
fn resume_result_must_match_request_and_explicit_success() {
    use crate::schedules::runner::{classify_resume_result, ResumeResult};
    let good = serde_json::json!({
        "type": "prompt_result", "id": "req_42", "agentInvoked": true,
        "status": "completed", "sessionSettled": true
    });
    assert_eq!(
        classify_resume_result(&good, "req_42"),
        ResumeResult::CompletedSettled
    );
    assert_eq!(
        classify_resume_result(&good, "req_other"),
        ResumeResult::Unrelated
    );
    for status in ["error", "aborted"] {
        let mut frame = good.clone();
        frame["status"] = status.into();
        assert_eq!(
            classify_resume_result(&frame, "req_42"),
            ResumeResult::Failed
        );
    }
    let mut frame = good.clone();
    frame["agentInvoked"] = false.into();
    assert_eq!(
        classify_resume_result(&frame, "req_42"),
        ResumeResult::Failed
    );
    frame["agentInvoked"] = true.into();
    frame["sessionSettled"] = false.into();
    assert_eq!(
        classify_resume_result(&frame, "req_42"),
        ResumeResult::CompletedUnsettled
    );
    frame.as_object_mut().unwrap().remove("sessionSettled");
    assert_eq!(
        classify_resume_result(&frame, "req_42"),
        ResumeResult::Failed
    );
}

#[test]
fn released_or_abandoned_attempt_cannot_finish_a_later_attempt() {
    use crate::schedules::store::{
        abandon_awaiting_resume, begin_awaiting_resume, finish_awaiting_resume, release_awaiting,
    };
    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let schedule = upsert(&conn, &daily_draft(None, true)).unwrap();
    claim_run(&conn, &schedule.id, "paused", None).unwrap();
    update_run_with_phase(
        &conn,
        "paused",
        Some("session"),
        ScheduleRunStatus::Ok,
        Some(&now_rfc3339()),
        Some("等待回答"),
        ScheduleRunPhase::Awaiting,
        None,
    )
    .unwrap();
    begin_awaiting_resume(&conn, &schedule.id, "paused", "session", "first").unwrap();
    abandon_awaiting_resume(&conn, "paused", "first").unwrap();
    begin_awaiting_resume(&conn, &schedule.id, "paused", "session", "second").unwrap();
    assert!(!finish_awaiting_resume(&conn, "paused", "session", "first").unwrap());
    release_awaiting(&conn, &schedule.id, "paused").unwrap();
    assert!(!finish_awaiting_resume(&conn, "paused", "session", "second").unwrap());
    assert_eq!(
        list_runs(&conn, &schedule.id, 1).unwrap()[0].status,
        ScheduleRunStatus::Error
    );
}

#[test]
fn dead_resume_owner_can_be_replaced_without_unblocking_queue() {
    use crate::schedules::store::{
        begin_awaiting_resume, find_open_awaiting_session, finish_awaiting_resume,
    };
    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();
    let schedule = upsert(&conn, &daily_draft(None, true)).unwrap();
    claim_run(&conn, &schedule.id, "paused", None).unwrap();
    update_run_with_phase(
        &conn,
        "paused",
        Some("session"),
        ScheduleRunStatus::Ok,
        Some(&now_rfc3339()),
        Some("等待确认"),
        ScheduleRunPhase::Awaiting,
        None,
    )
    .unwrap();
    begin_awaiting_resume(&conn, &schedule.id, "paused", "session", "old").unwrap();
    conn.execute(
        "UPDATE schedule_runs SET resume_owner_pid = NULL WHERE id = 'paused'",
        [],
    )
    .unwrap();
    begin_awaiting_resume(&conn, &schedule.id, "paused", "session", "new").unwrap();
    assert!(!finish_awaiting_resume(&conn, "paused", "session", "old").unwrap());
    assert!(find_open_awaiting_session(&conn, &schedule.id)
        .unwrap()
        .is_some());
    assert!(finish_awaiting_resume(&conn, "paused", "session", "new").unwrap());
}

#[test]
fn create_new_preserves_unused_id_and_rejects_duplicate_id() {
    use crate::schedules::store::{create_new, CreateScheduleError};
    let conn = Connection::open_in_memory().unwrap();
    crate::db::migrate(&conn).unwrap();

    let mut draft = daily_draft(None, true);
    draft.id = Some("auto-staged-123".to_string());
    draft.name = "First".to_string();
    let created = create_new(&conn, &draft).unwrap();
    assert_eq!(created.id, "auto-staged-123");
    assert_eq!(created.name, "First");

    // Duplicate ID must return Conflict without overwriting the existing row.
    let mut dup = daily_draft(None, true);
    dup.id = Some("auto-staged-123".to_string());
    dup.name = "Overwrite".to_string();
    let err = create_new(&conn, &dup).unwrap_err();
    assert!(matches!(err, CreateScheduleError::Conflict(_)));
    assert_eq!(
        get(&conn, "auto-staged-123").unwrap().unwrap().name,
        "First"
    );

    // Blank or omitted ID allocates a new UUID.
    let mut blank = daily_draft(None, true);
    blank.id = Some("   ".to_string());
    let auto = create_new(&conn, &blank).unwrap();
    assert_ne!(auto.id, "auto-staged-123");
}

#[test]
fn set_run_worktree_persists_repo_root_path_and_branch_without_session() {
    let conn = setup_test_db();
    let s = upsert(&conn, &daily_draft(None, true)).unwrap();
    create_run(
        &conn,
        "run-probe-quiet",
        &s.id,
        None,
        ScheduleRunStatus::Running,
        None,
    )
    .unwrap();
    crate::schedules::store::set_run_worktree(
        &conn,
        "run-probe-quiet",
        "/parent/nested-repo",
        "/parent/nested-repo/.worktrees/sched-probe-run-prob",
        "omp/sched-probe-run-prob",
    )
    .unwrap();
    let runs = list_runs(&conn, &s.id, 10).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].session_id, None);
    assert_eq!(
        runs[0].worktree_repo_root.as_deref(),
        Some("/parent/nested-repo")
    );
    assert_eq!(
        runs[0].worktree_path.as_deref(),
        Some("/parent/nested-repo/.worktrees/sched-probe-run-prob")
    );
    assert_eq!(
        runs[0].worktree_branch.as_deref(),
        Some("omp/sched-probe-run-prob")
    );
}
