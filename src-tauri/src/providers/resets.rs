//! Saved resets are a separate, live OMP operation. Never infer a credential
//! from `usage` metadata or let a client supply the target of a spend.
use std::collections::{HashMap, HashSet, VecDeque};
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use parking_lot::Mutex;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::process::Command;

use crate::state::AppState;

const PREVIEW_TTL: Duration = Duration::from_secs(300);
const LIST_ERROR: &str = "Unable to read saved resets from OMP";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetList {
    generated_at: i64,
    accounts: Vec<Account>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    provider: String,
    credential_id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    org_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    org_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    available_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    redeemable_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_credit_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    soonest_expiry: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unavailable_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    credits: Vec<Credit>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    selected_credit_id: Option<String>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    blocked: Option<&'static str>,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    token: Option<String>,
}

// Only the typed fields relevant to the offer. In particular, a new live
// `usedFractions` reading is not a different grant.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credit {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    program: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remaining_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    usable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    requires_limit: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    clears: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    blocking: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    granted_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<String>,
}

impl Credit {
    fn expiry(&self) -> Option<i64> {
        DateTime::parse_from_rfc3339(self.expires_at.as_deref()?)
            .ok()
            .map(|date| date.timestamp_millis())
    }
}

impl Account {
    fn selected(&self) -> Option<&Credit> {
        if let Some(id) = &self.next_credit_id {
            return self.credits.iter().find(|c| &c.id == id);
        }
        // OMP pins Claude and omp pass grants. Codex alone picks the soonest
        // expiring available credit, ranking undated credits last.
        if self.provider != "openai-codex" {
            return None;
        }
        self.credits
            .iter()
            .filter(|c| c.status.as_deref().unwrap_or("available") == "available")
            .min_by_key(|c| c.expiry().unwrap_or(i64::MAX))
    }

    // OMP's CLI accepts a credential, not a credit id. A non-selected grant
    // (including a paused one) can become the next grant before OMP runs.
    // Require the complete bank to have the same reported scope. A single
    // Codex reset is special: its API never advertises any window ids.
    fn consistent_bank(&self, selected: &Credit) -> bool {
        let scope = selected.clears.as_deref().unwrap_or_default();
        let mut total = 0_u64;
        for credit in &self.credits {
            if matches!(credit.status.as_deref(), Some("redeemed" | "expired"))
                || credit.remaining_count == Some(0)
            {
                continue;
            }
            if credit.clears.as_deref().unwrap_or_default() != scope {
                return false;
            }
            total += u64::from(credit.remaining_count.unwrap_or(1));
        }
        total == u64::from(self.available_count.unwrap_or(0))
            && if scope.is_empty() {
                self.provider == "openai-codex" && total == 1
            } else {
                scope.iter().all(|id| !id.trim().is_empty())
            }
    }

    fn check(&self, now: i64) -> Result<(), &'static str> {
        if !(1..=9_007_199_254_740_991).contains(&self.credential_id)
            || self
                .account_id
                .as_ref()
                .or(self.email.as_ref())
                .is_none_or(|s| s.trim().is_empty())
        {
            return Err("identity");
        }
        let credit = self.selected().ok_or("offer")?;
        if self.error.is_some()
            || self.redeemable_count.unwrap_or(0) == 0
            || self.available_count.unwrap_or(0) < self.redeemable_count.unwrap_or(0)
            || credit.id.trim().is_empty()
            || self.credits.iter().filter(|c| c.id == credit.id).count() != 1
            || credit.usable == Some(false)
            || (self.provider != "openai-codex" && credit.usable != Some(true))
            || credit.status.as_deref().is_some_and(|s| s != "available")
            || credit.remaining_count == Some(0)
            || credit.blocking.as_ref().is_some_and(|ids| !ids.is_empty())
            || (credit.expires_at.is_some() && credit.expiry().is_none_or(|t| t <= now))
            || !self.consistent_bank(credit)
        {
            return Err("offer");
        }
        Ok(())
    }

    // Same normalization and accountId-before-email precedence as OMP's
    // resetAccountLockKey. Only the first two keys are reserved. The last
    // checks for an unresolved, previously email-only login if an account id
    // has since appeared. Known, distinct accounts never reserve their email.
    fn markers(&self) -> [String; 3] {
        let org = self.org_id.as_deref().unwrap_or("-").trim().to_lowercase();
        let email = self.email.as_deref().unwrap_or("").trim().to_lowercase();
        let account = self
            .account_id
            .as_deref()
            .unwrap_or(&email)
            .trim()
            .to_lowercase();
        let provider = &self.provider;
        [
            account_pending_marker(provider, &org, &account),
            credential_pending_marker(provider, self.credential_id),
            account_pending_marker(provider, &org, &email),
        ]
    }
}

fn pending_marker(key: &str) -> String {
    format!("quota_reset_pending.{:x}", Sha256::digest(key))
}

fn credential_pending_marker(provider: &str, credential_id: u64) -> String {
    pending_marker(&format!("credential|{provider}|{credential_id}"))
}

fn account_pending_marker(provider: &str, normalized_org: &str, normalized_account: &str) -> String {
    pending_marker(&format!("{provider}|{normalized_org}|{normalized_account}"))
}

fn usage_account_marker(provider: &str, identity: &serde_json::Map<String, Value>) -> Option<String> {
    let explicit = |key: &str| {
        identity
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    let account = explicit("accountId")?.to_lowercase();
    let org = explicit("orgId")?.to_lowercase();
    Some(account_pending_marker(provider, &org, &account))
}

fn reset_identity_digest(provider: &str, field: &str, value: &str) -> String {
    pending_marker(&format!("{provider}|reset-{field}|{}", value.trim().to_lowercase()))
}

fn credential_matches<'a>(
    value: &str,
    provider: &str,
    hint: impl Fn(&str) -> Option<&'a str>,
) -> bool {
    if value == "true" {
        return true; // Legacy reservations are bound only to the stored credential.
    }
    let mut parts = value.split(':');
    let (Some(field @ ("accountId" | "email")), Some(subject), Some(org), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    [(field, subject), ("orgId", org)].into_iter().all(|(field, expected)| {
        hint(field).filter(|value| !value.trim().is_empty())
            .is_none_or(|value| reset_identity_digest(provider, field, value) == expected)
    })
}

pub(super) fn annotate_usage_reset_warnings(
    report: &mut Value,
    db: &Connection,
) -> rusqlite::Result<()> {
    // Overlay durable local outcomes on the response, never on the OMP cache.
    // A usage report can signal a warning but cannot identify a target to spend.
    let mut statement =
        db.prepare_cached("SELECT key, value FROM settings WHERE key GLOB 'quota_reset_pending.*'")?;
    let active = ACTIVE_MARKERS.lock();
    let pending: HashMap<String, String> = statement
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
        .filter(|row| {
            row.as_ref().map_or(true, |(key, _)| {
                !active.as_ref().is_some_and(|keys| keys.contains(key))
            })
        })
        .collect::<rusqlite::Result<_>>()?;
    drop(active);
    let mut matching_accounts = HashMap::new();
    if !pending.is_empty() {
        for collection in ["reports", "accountsWithoutUsage"] {
            for row in report.get(collection).and_then(Value::as_array).into_iter().flatten() {
                let Some(provider) = row.get("provider").and_then(Value::as_str) else {
                    continue;
                };
                let identity = if collection == "reports" { row.get("metadata") } else { Some(row) };
                let Some(marker) = identity.and_then(Value::as_object)
                    .and_then(|identity| usage_account_marker(provider, identity)) else {
                    continue;
                };
                if pending.get(&marker).is_some_and(|value| matches!(value.as_str(), "true" | "account")) {
                    *matching_accounts.entry(marker).or_insert(0) += 1;
                }
            }
        }
    }
    for collection in ["reports", "accountsWithoutUsage"] {
        let Some(rows) = report.get_mut(collection).and_then(Value::as_array_mut) else {
            continue;
        };
        for row in rows {
            let Some(fields) = row.as_object_mut() else {
                continue;
            };
            fields.remove("resetOutcomeUnknown");
            if pending.is_empty() {
                continue;
            }
            let Some(provider) = fields.get("provider").and_then(Value::as_str) else {
                continue;
            };
            if !matches!(provider, "openai-codex" | "anthropic" | "stencil") {
                continue;
            }
            let identity = if collection == "reports" {
                fields.get("metadata").and_then(Value::as_object)
            } else {
                Some(&*fields)
            };
            let Some(identity) = identity else {
                continue;
            };
            let Some(id) = identity
                .get("credentialId")
                .and_then(Value::as_u64)
                .filter(|id| (1..=9_007_199_254_740_991).contains(id))
            else {
                continue;
            };
            if identity.get("credentialIds").is_some_and(|ids| {
                !matches!(ids.as_array().map(Vec::as_slice), Some([only]) if only.as_u64() == Some(id))
            }) {
                continue;
            }
            let same_account = usage_account_marker(provider, identity)
                .is_some_and(|marker| matching_accounts.get(&marker) == Some(&1));
            let same_credential = pending.get(&credential_pending_marker(provider, id)).is_some_and(|value| {
                credential_matches(value, provider, |field| identity.get(field).and_then(Value::as_str))
            });
            if same_account || same_credential {
                fields.insert("resetOutcomeUnknown".into(), Value::Bool(true));
            }
        }
    }
    Ok(())
}

fn parse_list(bytes: &[u8], provider: &str) -> Result<ResetList, String> {
    let mut list: ResetList = serde_json::from_slice(bytes).map_err(|_| LIST_ERROR)?;
    let mut seen = HashSet::new();
    let mut duplicates = HashSet::new();
    for account in &list.accounts {
        if account.provider != provider {
            return Err(LIST_ERROR.into());
        }
        if !seen.insert(account.credential_id) {
            duplicates.insert(account.credential_id);
        }
    }
    for account in &mut list.accounts {
        if account.error.is_some() {
            // OMP emits zeroes on discovery failure; those aren't balances.
            account.available_count = None;
            account.redeemable_count = None;
        }
        account.selected_credit_id = account.selected().map(|credit| credit.id.clone());
        if duplicates.contains(&account.credential_id) {
            account.blocked = Some("identity");
        }
    }
    Ok(list)
}

struct Cli {
    binary: String,
    path: String,
    env: Vec<(String, String)>,
}

impl Cli {
    fn new(state: &AppState) -> Self {
        let configured = state.settings.read().omp_binary.clone();
        let binary = if configured.trim().is_empty() {
            crate::terminal::env::which("omp")
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| "omp".into())
        } else {
            configured
        };
        Self {
            binary,
            path: crate::terminal::env::augmented_path(),
            env: super::vault::list_env_vars(),
        }
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.binary);
        command
            .args(["usage", "reset"])
            .env("PATH", &self.path)
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .env_remove("FORCE_COLOR")
            .env("NO_COLOR", "1")
            .current_dir(std::env::temp_dir())
            .stdin(Stdio::null())
            .kill_on_drop(true);
        command
    }

    async fn inventory(&self, provider: &str) -> Result<ResetList, String> {
        let output = tokio::time::timeout(
            Duration::from_secs(45),
            self.command().args(["--json", "--provider", provider]).output(),
        )
        .await
        .map_err(|_| LIST_ERROR)?
        .map_err(|_| LIST_ERROR)?;
        if !output.status.success() {
            return Err(LIST_ERROR.into());
        }
        parse_list(&output.stdout, provider)
    }
}

struct Preview {
    token: String,
    issued: Instant,
    binary: String,
    account: Account,
}

static PREVIEWS: LazyLock<Mutex<VecDeque<Preview>>> = LazyLock::new(Default::default);
static SPEND: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
// While a reserved request is executing, inventory is busy, not an unknown outcome.
// A process exit leaves its durable reservation in place because a send may have occurred.
static ACTIVE_MARKERS: Mutex<Option<[String; 2]>> = Mutex::new(None);

struct ActiveReset;

impl Drop for ActiveReset {
    fn drop(&mut self) {
        *ACTIVE_MARKERS.lock() = None;
    }
}

fn pending_block(db: &Connection, account: &Account) -> rusqlite::Result<Option<&'static str>> {
    let [identity, credential, email] = account.markers();
    let active = ACTIVE_MARKERS.lock();
    let mut query = db.prepare_cached("SELECT key, value FROM settings WHERE key IN (?1, ?2, ?3)")?;
    let mut rows = query.query([&identity, &credential, &email])?;
    let mut block = None;
    while let Some(row) = rows.next()? {
        let key: String = row.get(0)?;
        let value: String = row.get(1)?;
        if active.as_ref().is_some_and(|keys| keys.contains(&key)) {
            return Ok(Some("busy"));
        }
        let same_credential = key == credential && credential_matches(&value, &account.provider, |field| {
            match field {
                "accountId" => account.account_id.as_deref(),
                "email" => account.email.as_deref(),
                "orgId" => account.org_id.as_deref(),
                _ => None,
            }
        });
        let same_account = key == identity && account.account_id.is_some()
            && matches!(value.as_str(), "true" | "account");
        if same_credential || same_account {
            block = Some("unknown");
        } else if block.is_none() {
            // A matching fallback email is sufficient to guard a spend, not
            // to attribute the result to a different credential or account.
            block = Some("identity");
        }
    }
    Ok(block)
}

fn issue_previews(
    list: &mut ResetList,
    binary: &str,
    db: &Connection,
    previews: &mut VecDeque<Preview>,
) -> Result<(), String> {
    let now = Utc::now().timestamp_millis();
    let issued = Instant::now();
    previews.retain(|p| p.issued.elapsed() < PREVIEW_TTL);
    for account in &mut list.accounts {
        if account.blocked.is_some() {
            continue;
        }
        if let Some(block) = pending_block(db, account).map_err(|_| LIST_ERROR)? {
            account.blocked = Some(block);
            continue;
        }
        if account.error.is_some() || account.redeemable_count == Some(0) {
            continue;
        }
        if let Err(reason) = account.check(now) {
            account.blocked = Some(reason);
            continue;
        }
        let token = uuid::Uuid::new_v4().to_string();
        if previews.len() >= 1024 {
            previews.pop_front();
        }
        previews.push_back(Preview {
            token: token.clone(),
            issued,
            binary: binary.to_owned(),
            account: account.clone(),
        });
        account.token = Some(token);
    }
    Ok(())
}

pub(crate) async fn list(state: &AppState, provider: String) -> Result<ResetList, String> {
    if !matches!(provider.as_str(), "openai-codex" | "anthropic" | "stencil") {
        return Err("Unsupported reset provider".into());
    }
    let cli = Cli::new(state);
    let mut list = cli.inventory(&provider).await?;
    issue_previews(&mut list, &cli.binary, &state.db.lock(), &mut PREVIEWS.lock())?;
    Ok(list)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResetConfirmation {
    token: String,
    confirmed: bool,
}

#[derive(Serialize)]
pub struct ResetOutcome {
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

fn outcome(status: &'static str) -> ResetOutcome {
    ResetOutcome {
        status,
        message: None,
    }
}

fn take_preview(previews: &mut VecDeque<Preview>, confirmation: ResetConfirmation) -> Option<Preview> {
    if !confirmation.confirmed {
        return None;
    }
    let index = previews.iter().position(|p| p.token == confirmation.token)?;
    let preview = previews.remove(index)?;
    if preview.issued.elapsed() >= PREVIEW_TTL {
        return None;
    }
    // Invalidate sibling previews even when another login for this account
    // has a different row id or the next grant has changed.
    let markers = preview.account.markers();
    previews.retain(|p| {
        p.account.provider != preview.account.provider
            || !p.account.markers()[..2].iter().any(|key| markers[..2].contains(key))
    });
    Some(preview)
}

// The targeted CLI writes a single human-readable line, even with --json.
// Never echo arbitrary stderr (stack traces, environment details) to a client.
fn parse_result(success: bool, stdout: &[u8], stderr: &[u8], account: &Account) -> ResetOutcome {
    let line = std::str::from_utf8(if success { stdout } else { stderr })
        .unwrap_or("")
        .trim();
    if line.is_empty() || line.chars().any(char::is_control) || line.len() > 2048 {
        return outcome("unknown");
    }
    if success {
        let Some(identity) = account.email.as_ref().or(account.account_id.as_ref()) else {
            return outcome("unknown");
        };
        let mut label = identity.clone();
        if let Some(org) = account.org_name.as_ref().or(account.org_id.as_ref()) {
            label.push_str(" · ");
            label.push_str(org);
        }
        if !line.starts_with(&format!("Reset applied for {label} ("))
            || !line.contains(") — ")
            || !line.contains("been refreshed")
        {
            return outcome("unknown");
        }
        return ResetOutcome {
            status: "applied",
            message: Some(line.into()),
        };
    }
    // Positive business refusals only. Network errors, malformed responses,
    // and unrecognized CLI versions may have spent a credit already.
    if let Some((_, code)) = line.split_once(": reset was not confirmed (") {
        // Upstream's generic message covers both definitive business refusals
        // and ambiguous transport failures. Do not treat all of them alike.
        let refused = matches!(
            code.split_once(')').map(|(code, _)| code),
            Some(
                "ineligible" | "cooldown" | "unavailable" | "rate_limited" | "auth_error"
                    | "organization_unavailable" | "invalid_credit" | "invalid_request"
                    | "invalid_base_url" | "unknown_program"
            )
        );
        return ResetOutcome {
            status: if refused { "refused" } else { "unknown" },
            message: Some(line.into()),
        };
    }
    if line.contains("couldn't confirm whether") || line.contains("reset was not confirmed") {
        return outcome("unknown");
    }
    let refused = [
        "no saved resets usable right now",
        "that reset was already redeemed",
        "no saved resets available to spend",
        "nothing was spent",
        "no credit was spent",
        "no reset was spent",
        "this one was not spent",
        "no account id or email",
        "saved resets need an omp login",
        "could not authenticate this account",
        "a reset is already in progress",
    ];
    if line.starts_with("No stored account matches ")
        || line.starts_with("Could not find the stored account ")
        || refused.iter().any(|reason| line.contains(reason))
    {
        return ResetOutcome {
            status: "refused",
            message: Some(line.into()),
        };
    }
    outcome("unknown")
}

fn reserve(db: &Connection, markers: &[String; 3], account: &Account) -> rusqlite::Result<bool> {
    // Reserve the canonical account and credential together, never the
    // fallback email of a known account. Only probe the third key.
    let (kind, field, subject) = match account.account_id.as_deref() {
        Some(account_id) => ("account", "accountId", account_id),
        None => ("email", "email", account.email.as_deref().unwrap_or("")),
    };
    let subject = reset_identity_digest(&account.provider, field, subject);
    let org = reset_identity_digest(&account.provider, "orgId", account.org_id.as_deref().unwrap_or("-"));
    let credential_identity = format!("{field}:{subject}:{org}");
    db.execute(
        "INSERT INTO settings(key, value)
         SELECT key, value FROM (SELECT ?1 AS key, ?4 AS value UNION ALL SELECT ?2, ?5)
         WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key IN (?1, ?2, ?3))",
        [markers[0].as_str(), markers[1].as_str(), markers[2].as_str(), kind, credential_identity.as_str()],
    )
    .map(|n| n > 0)
}

impl Preview {
    fn is_current(&self, live: &ResetList) -> bool {
        self.issued.elapsed() < PREVIEW_TTL && live.accounts.contains(&self.account)
    }
}

async fn spend(cli: Cli, db: Arc<Mutex<Connection>>, preview: Preview) -> ResetOutcome {
    let account = &preview.account;
    if cli.binary != preview.binary {
        return outcome("stale");
    }
    let Ok(live) = cli.inventory(&account.provider).await else {
        return outcome("stale");
    };
    // The CLI itself selects the grant. Recheck the entire preview, not just
    // stock, in case of logout, a changed organization or a different offer.
    if !preview.is_current(&live) {
        return outcome("stale");
    }
    if account.check(Utc::now().timestamp_millis()).is_err() {
        return outcome("stale");
    }
    submit(cli.command(), &db, account).await
}

async fn submit(mut command: Command, db: &Mutex<Connection>, account: &Account) -> ResetOutcome {
    let markers = account.markers();
    let _active = {
        let db = db.lock();
        match reserve(&db, &markers, account) {
            Ok(true) => {
                *ACTIVE_MARKERS.lock() = Some([markers[0].clone(), markers[1].clone()]);
                ActiveReset
            }
            Ok(false) => return match pending_block(&db, account) {
                Ok(Some("unknown")) => outcome("unknown"),
                Ok(Some("busy")) => outcome("busy"),
                _ => outcome("stale"),
            },
            Err(_) => return outcome("stale"),
        }
    };
    let target = format!("{}/{}", account.provider, account.credential_id);
    let child = command
        .arg(target)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let result = match child {
        Err(_) => ResetOutcome {
            status: "refused",
            message: Some("Could not start OMP. No reset was submitted.".into()),
        },
        Ok(child) => {
            match tokio::time::timeout(Duration::from_secs(75), child.wait_with_output()).await {
                Ok(Ok(output)) => parse_result(
                    output.status.success(),
                    &output.stdout,
                    &output.stderr,
                    account,
                ),
                _ => outcome("unknown"),
            }
        }
    };
    if result.status != "unknown" {
        let _ = db.lock().execute(
            "DELETE FROM settings WHERE key IN (?1, ?2)",
            [&markers[0], &markers[1]],
        );
    }
    result
}

pub(crate) async fn redeem(state: &AppState, confirmation: ResetConfirmation) -> ResetOutcome {
    let Some(preview) = take_preview(&mut PREVIEWS.lock(), confirmation) else {
        return outcome("stale");
    };
    let Ok(guard) = SPEND.try_lock() else {
        return outcome("busy");
    };
    let cli = Cli::new(state);
    let db = Arc::clone(&state.db);
    // A disconnected phone must not cancel a spend or release its guard.
    tokio::spawn(async move {
        let _guard = guard;
        spend(cli, db, preview).await
    })
    .await
    .unwrap_or_else(|_| outcome("unknown"))
}

#[tauri::command]
pub async fn omp_reset_list(
    state: tauri::State<'_, AppState>,
    provider: String,
) -> Result<ResetList, String> {
    list(&state, provider).await
}

#[tauri::command]
pub async fn omp_reset_redeem(
    state: tauri::State<'_, AppState>,
    confirmation: ResetConfirmation,
) -> Result<ResetOutcome, String> {
    Ok(redeem(&state, confirmation).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn row() -> Value {
        json!({
            "provider": "anthropic", "credentialId": 42, "email": "a@example.test",
            "orgId": "org-a", "availableCount": 3, "redeemableCount": 2,
            "soonestExpiry": "2099-06-08T00:00:00Z", "nextCreditId": "grant",
            "credits": [
                {"id": "other", "remainingCount": 1, "usable": false, "clears": ["anthropic:5h"]},
                {"id": "grant", "remainingCount": 2, "usable": true,
                 "expiresAt": "2099-06-08T00:00:00Z", "clears": ["anthropic:5h"]}
            ]
        })
    }

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);")
            .unwrap();
        db
    }

    fn inventory(rows: Vec<Value>) -> ResetList {
        let bytes = serde_json::to_vec(&json!({"generatedAt": 1, "accounts": rows})).unwrap();
        parse_list(&bytes, "anthropic").unwrap()
    }

    #[test]
    fn cached_usage_can_show_durable_warning_without_turning_it_into_stock() {
        let db = db();
        let account = inventory(vec![row()]).accounts.pop().unwrap();
        let markers = account.markers();
        let cached = json!({
            "reports": [
                {"provider": "anthropic", "metadata": {"credentialId": 42}, "resetCredits": {"availableCount": 0}},
                {"provider": "anthropic", "metadata": {"credentialId": 43, "email": account.email}},
                {"provider": "anthropic", "metadata": {"credentialId": 42, "credentialIds": [42, 44]}},
                {"provider": "openai-codex", "metadata": {"credentialId": 42}, "resetOutcomeUnknown": true}
            ],
            "accountsWithoutUsage": [{"provider": "anthropic", "credentialId": 42}]
        });
        let mut response = cached.clone();
        annotate_usage_reset_warnings(&mut response, &db).unwrap();
        assert!(response["reports"][3].get("resetOutcomeUnknown").is_none());
        assert!(response["reports"][0].get("resetOutcomeUnknown").is_none());
        assert!(reserve(&db, &markers, &account).unwrap());
        annotate_usage_reset_warnings(&mut response, &db).unwrap();
        assert_eq!(response["reports"][0]["resetCredits"]["availableCount"], 0);
        assert_eq!(response["reports"][0]["resetOutcomeUnknown"], true);
        assert_eq!(response["accountsWithoutUsage"][0]["resetOutcomeUnknown"], true);
        for index in 1..4 {
            assert!(response["reports"][index].get("resetOutcomeUnknown").is_none());
        }
        db.execute(
            "DELETE FROM settings WHERE key IN (?1, ?2)",
            [&markers[0], &markers[1]],
        )
        .unwrap();
        annotate_usage_reset_warnings(&mut response, &db).unwrap();
        assert!(response["reports"][0].get("resetOutcomeUnknown").is_none());
        assert_eq!(response["reports"][0]["resetCredits"]["availableCount"], 0);
        assert!(cached["reports"][0].get("resetOutcomeUnknown").is_none());
    }

    #[test]
    fn durable_warning_follows_an_exact_account_after_relogin_without_guessing_from_email() {
        let db = db();
        let mut original = row();
        original["accountId"] = json!("account-a");
        let account = inventory(vec![original]).accounts.pop().unwrap();
        assert!(reserve(&db, &account.markers(), &account).unwrap());
        let mut usage = json!({
            "reports": [
                {"provider": "anthropic", "metadata": {"credentialId": 43, "accountId": " ACCOUNT-A ", "orgId": " ORG-A "}, "resetCredits": {"availableCount": 0}},
                {"provider": "anthropic", "metadata": {"credentialId": 44, "email": "account-a", "orgId": "org-a"}},
                {"provider": "anthropic", "metadata": {"credentialId": 45, "accountId": "account-a", "orgId": "org-b"}},
                {"provider": "anthropic", "metadata": {"credentialId": 46, "accountId": "account-a"}}
            ]
        });
        annotate_usage_reset_warnings(&mut usage, &db).unwrap();
        assert_eq!(usage["reports"][0]["resetOutcomeUnknown"], true);
        assert_eq!(usage["reports"][0]["resetCredits"]["availableCount"], 0);
        for index in 1..4 {
            assert!(usage["reports"][index].get("resetOutcomeUnknown").is_none());
        }
        usage["accountsWithoutUsage"] = json!([
            {"provider": "anthropic", "credentialId": 47, "accountId": "account-a", "orgId": "org-a"}
        ]);
        annotate_usage_reset_warnings(&mut usage, &db).unwrap();
        assert!(usage["reports"][0].get("resetOutcomeUnknown").is_none());
        assert!(usage["accountsWithoutUsage"][0].get("resetOutcomeUnknown").is_none());
    }

    #[test]
    fn preview_is_one_shot_across_clients_and_binds_identity_and_offer_not_email() {
        let db = db();
        let mut previews = VecDeque::new();
        let mut list = inventory(vec![row()]);
        issue_previews(&mut list, "test", &db, &mut previews).unwrap();
        let token = list.accounts[0].token.clone().unwrap();
        let mut phone = inventory(vec![row()]);
        issue_previews(&mut phone, "test", &db, &mut previews).unwrap();
        let confirm = |confirmed| ResetConfirmation {
            token: token.clone(),
            confirmed,
        };
        assert!(take_preview(&mut previews, confirm(false)).is_none());
        let preview = take_preview(&mut previews, confirm(true)).unwrap();
        assert!(take_preview(&mut previews, confirm(true)).is_none());
        assert!(take_preview(
            &mut previews,
            ResetConfirmation {
                token: phone.accounts[0].token.clone().unwrap(),
                confirmed: true,
            },
        )
        .is_none());
        assert!(preview.is_current(&inventory(vec![row()])));
        for (key, change) in [
            ("credentialId", json!(43)),
            ("orgId", json!("org-b")),
            ("nextCreditId", json!("other")),
            ("redeemableCount", json!(0)),
        ] {
            let mut changed = row();
            changed[key] = change;
            assert!(!preview.is_current(&inventory(vec![changed])));
        }
        let mut changed = row();
        changed["credits"][1]["clears"] = json!(["anthropic:7d"]);
        assert!(!preview.is_current(&inventory(vec![changed])));
        assert!(!preview.is_current(&inventory(vec![row(), row()])));
    }

    #[test]
    fn discovery_failure_ambiguity_expiry_and_missing_grant_cannot_issue_tokens() {
        let db = db();
        let mut previews = VecDeque::new();
        let mut failed = row();
        failed["error"] = json!("Failed to load saved resets");
        failed["availableCount"] = json!(0);
        let mut expired = row();
        expired["credits"][1]["expiresAt"] = json!("2000-01-01T00:00:00Z");
        let mut anonymous = row();
        anonymous["email"] = Value::Null;
        let mut unpinned = row();
        unpinned["nextCreditId"] = Value::Null;
        for rows in [
            vec![row(), row()],
            vec![failed],
            vec![anonymous],
            vec![expired],
            vec![unpinned],
        ] {
            let mut list = inventory(rows);
            issue_previews(&mut list, "test", &db, &mut previews).unwrap();
            for account in list.accounts {
                assert!(account.token.is_none());
                if account.error.is_some() {
                    assert!(account.available_count.is_none());
                    assert!(account.redeemable_count.is_none());
                }
            }
        }
    }

    #[test]
    fn unresolved_spend_blocks_the_account_across_grant_and_login_changes() {
        let db = db();
        let list = inventory(vec![row()]);
        let account = &list.accounts[0];
        let markers = account.markers();
        assert!(reserve(&db, &markers, account).unwrap());
        assert!(!reserve(&db, &markers, account).unwrap());
        let mut reopened = inventory(vec![row()]);
        issue_previews(&mut reopened, "test", &db, &mut VecDeque::new()).unwrap();
        assert_eq!(reopened.accounts[0].blocked, Some("unknown"));
        assert!(reopened.accounts[0].token.is_none());
        let mut changed = row();
        changed["credits"][1]["remainingCount"] = json!(1);
        changed["redeemableCount"] = json!(1);
        changed["credentialId"] = json!(43);
        changed["email"] = json!(" A@EXAMPLE.TEST ");
        changed["orgId"] = json!(" ORG-A ");
        changed["nextCreditId"] = json!("new-grant");
        changed["credits"][1]["id"] = json!("new-grant");
        changed["availableCount"] = json!(2);
        let mut newer = inventory(vec![changed.clone()]);
        issue_previews(&mut newer, "test", &db, &mut VecDeque::new()).unwrap();
        assert_eq!(newer.accounts[0].blocked, Some("identity"));
        assert!(newer.accounts[0].token.is_none());
        changed["accountId"] = json!("newly-reported-id");
        let next = &inventory(vec![changed]).accounts[0];
        assert!(!reserve(&db, &next.markers(), next).unwrap());
    }

    #[test]
    fn pending_reset_on_known_account_does_not_block_another_with_the_same_email() {
        let db = db();
        let mut first = row();
        first["accountId"] = json!(" Known-A ");
        let account = inventory(vec![first.clone()]);
        assert!(reserve(&db, &account.accounts[0].markers(), &account.accounts[0]).unwrap());
        first["credentialId"] = json!(43);
        first["accountId"] = json!("known-a");
        let mut second = first.clone();
        second["accountId"] = json!("known-b");
        second["credentialId"] = json!(44);
        let mut list = inventory(vec![first, second]);
        issue_previews(&mut list, "test", &db, &mut VecDeque::new()).unwrap();
        assert_eq!(list.accounts[0].blocked, Some("unknown"));
        assert!(list.accounts[1].token.is_some());
        assert!(reserve(&db, &list.accounts[1].markers(), &list.accounts[1]).unwrap());
    }

    #[test]
    fn credential_does_not_project_a_warning_onto_a_replaced_account() {
        let db = db();
        let mut original = row();
        original["accountId"] = json!("old-account");
        let account = inventory(vec![original.clone()]).accounts.pop().unwrap();
        assert!(reserve(&db, &account.markers(), &account).unwrap());
        original["accountId"] = json!("new-account");
        original.as_object_mut().unwrap().remove("orgId");
        let mut usage = json!({"reports": [{"provider": "anthropic", "metadata": original}]});
        annotate_usage_reset_warnings(&mut usage, &db).unwrap();
        assert!(usage["reports"][0].get("resetOutcomeUnknown").is_none());
        let mut list = inventory(vec![usage["reports"][0]["metadata"].clone()]);
        issue_previews(&mut list, "test", &db, &mut VecDeque::new()).unwrap();
        assert_eq!(list.accounts[0].blocked, Some("identity"));
        assert!(list.accounts[0].token.is_none()); // Do not clear an unresolved spend.
    }

    #[tokio::test]
    async fn failed_spawn_releases_the_reservation_but_missing_reply_keeps_it() {
        let db = Mutex::new(db());
        let mut target = row();
        target["credentialId"] = json!(911);
        target["orgId"] = json!("submit-test-org");
        let list = inventory(vec![target.clone()]);
        let account = &list.accounts[0];
        let markers = account.markers();
        let mut usage = json!({"reports": [{"provider": "anthropic", "metadata": {"credentialId": 911}}]});
        {
            let mut active_inventory = inventory(vec![target.clone()]);
            assert!(reserve(&db.lock(), &markers, account).unwrap());
            *ACTIVE_MARKERS.lock() = Some([markers[0].clone(), markers[1].clone()]);
            let _active = ActiveReset;
            issue_previews(&mut active_inventory, "test", &db.lock(), &mut VecDeque::new()).unwrap();
            assert_eq!(active_inventory.accounts[0].blocked, Some("busy"));
            assert!(active_inventory.accounts[0].token.is_none());
            annotate_usage_reset_warnings(&mut usage, &db.lock()).unwrap();
            assert!(usage["reports"][0].get("resetOutcomeUnknown").is_none());
        }
        db.lock().execute("DELETE FROM settings", []).unwrap();
        // An empty executable name cannot launch a process on any platform.
        let result = submit(Command::new(""), &db, account).await;
        assert_eq!(result.status, "refused");
        assert!(result.message.unwrap().contains("No reset was submitted"));
        annotate_usage_reset_warnings(&mut usage, &db.lock()).unwrap();
        assert!(usage["reports"][0].get("resetOutcomeUnknown").is_none());
        let mut reopened = inventory(vec![target]);
        issue_previews(&mut reopened, "test", &db.lock(), &mut VecDeque::new()).unwrap();
        assert!(reopened.accounts[0].token.is_some());
        #[cfg(unix)]
        {
            let result = submit(Command::new("/usr/bin/true"), &db, account).await;
            assert_eq!(result.status, "unknown");
            assert!(!reserve(&db.lock(), &account.markers(), account).unwrap());
            annotate_usage_reset_warnings(&mut usage, &db.lock()).unwrap();
            assert_eq!(usage["reports"][0]["resetOutcomeUnknown"], true);
        }
    }

    #[test]
    fn unselected_mixed_scope_or_incomplete_bank_cannot_be_confirmed() {
        let mut mixed = row();
        mixed["credits"][0]["clears"] = json!(["anthropic:7d"]);
        let mut missing = row();
        missing["availableCount"] = json!(4);
        let mut unknown = row();
        unknown["credits"][0]["clears"] = Value::Null;
        for candidate in [mixed, missing, unknown] {
            let mut list = inventory(vec![candidate]);
            issue_previews(&mut list, "test", &db(), &mut VecDeque::new()).unwrap();
            assert!(list.accounts[0].token.is_none());
            assert_eq!(list.accounts[0].blocked, Some("offer"));
        }
    }

    #[test]
    fn codex_selects_the_earliest_available_dated_credit_only() {
        let mut account = row();
        account["provider"] = json!("openai-codex");
        account["nextCreditId"] = Value::Null;
        account["credits"] = json!([
            {"id": "undated"},
            {"id": "used", "status": "redeemed", "expiresAt": "2027-03-01T00:00:00Z"},
            {"id": "late", "expiresAt": "2099-01-01T00:00:00Z"},
            {"id": "soon", "expiresAt": "2097-01-01T00:00:00Z"}
        ]);
        let bytes = serde_json::to_vec(&json!({"generatedAt": 1, "accounts": [account]})).unwrap();
        let mut list = parse_list(&bytes, "openai-codex").unwrap();
        let account = &mut list.accounts[0];
        assert_eq!(account.selected().unwrap().id, "soon");
        assert_eq!(account.check(1), Err("offer"));
        account.credits.retain(|c| c.id == "soon");
        account.available_count = Some(1);
        account.redeemable_count = Some(1);
        assert_eq!(account.check(1), Ok(()));
        assert!(parse_list(&bytes, "stencil").is_err());
    }

    #[test]
    fn only_recognized_success_for_the_previewed_identity_counts_as_applied() {
        let list = inventory(vec![row()]);
        let account = &list.accounts[0];
        let applied = "Reset applied for a@example.test · org-a (Claude) — Claude's 5h session limit has been refreshed; weekly limits are unchanged.";
        assert_eq!(parse_result(true, applied.as_bytes(), b"", account).status, "applied");
        let other = applied.replace("org-a", "org-b");
        assert_eq!(parse_result(true, other.as_bytes(), b"", account).status, "unknown");
        assert_eq!(parse_result(true, b"{}", b"", account).status, "unknown");
        let refused = b"account: the reset offer changed - nothing was spent; reopen /usage reset.";
        assert_eq!(parse_result(false, b"", refused, account).status, "refused");
        let reason = b"account: reset was not confirmed (ineligible) - limit required.";
        let result = parse_result(false, b"", reason, account);
        assert_eq!(result.status, "refused");
        assert!(result.message.unwrap().contains("limit required"));
        let ambiguous = b"account: reset was not confirmed (http_503)";
        assert_eq!(parse_result(false, b"", ambiguous, account).status, "unknown");
        for message in [
            "account: couldn't confirm whether the reset applied",
            "unrecognized diagnostic containing sensitive data",
        ] {
            let result = parse_result(false, b"", message.as_bytes(), account);
            assert_eq!(result.status, "unknown");
            assert!(result.message.is_none());
        }
    }
}
