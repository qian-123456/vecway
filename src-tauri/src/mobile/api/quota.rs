//! Unified quota endpoint and explicit reset-credit operations.
//! Aggregates subscription and quota status across all configured providers
//! and accounts (ChatGPT, Claude, etc.), reusing `omp usage --json`.

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::{Query, State};
use axum::http::{header, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::mobile::backend::Backend;
use crate::mobile::server::{ApiError, Ctx};
use crate::providers::resets::{self, ResetConfirmation, ResetOutcome};

type ApiResult<T> = Result<Json<T>, ApiError>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaLimit {
    pub name: String,
    pub used: Option<f64>,
    pub total: Option<f64>,
    pub remaining: Option<f64>,
    pub used_fraction: Option<f64>,
    pub remaining_fraction: Option<f64>,
    pub unit: Option<String>,
    pub reset_at: Option<i64>,
    pub reset_label: Option<String>,
    pub status: Option<String>,
    pub balance: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaResetStock {
    pub available_count: Option<u64>,
    pub redeemable_count: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaAccount {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub credential_ids: Vec<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    pub account_label: Option<String>,
    pub org_name: Option<String>,
    pub org_id: Option<String>,
    pub project_id: Option<String>,
    pub plan_end: Option<i64>,
    pub overage_balance_usd: Option<f64>,
    pub fetched_at: Option<i64>,
    pub usage_auth_rejected: Option<i64>,
    pub reset_credits: Option<QuotaResetStock>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reset_outcome_unknown: bool,
    pub limits: Vec<QuotaLimit>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaProvider {
    pub id: String,
    pub name: String,
    pub accounts: Vec<QuotaAccount>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaResponse {
    pub providers: Vec<QuotaProvider>,
    pub updated_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct QuotaQuery {
    pub refresh: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct ResetQuery {
    provider: String,
}

pub fn routes<B: Backend>() -> Router<Arc<Ctx<B>>> {
    Router::new()
        .route("/quota", get(quota_get::<B>))
        .route("/quota/resets", get(quota_resets_list::<B>))
        .route("/quota/resets/redeem", post(quota_redeem_reset::<B>))
}

async fn quota_resets_list<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    Query(query): Query<ResetQuery>,
) -> Result<impl IntoResponse, ApiError> {
    let state = ctx.backend.app_state()
        .ok_or_else(|| ApiError(StatusCode::SERVICE_UNAVAILABLE, "无法查询重置券".to_string()))?;
    let list = resets::list(state, query.provider)
        .await
        .map_err(|err| ApiError(StatusCode::BAD_GATEWAY, err))?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(list)))
}

async fn quota_redeem_reset<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    Json(confirmation): Json<ResetConfirmation>,
) -> ApiResult<ResetOutcome> {
    let state = ctx.backend.app_state()
        .ok_or_else(|| ApiError(StatusCode::SERVICE_UNAVAILABLE, "无法使用重置券".to_string()))?;
    Ok(Json(resets::redeem(state, confirmation).await))
}

async fn quota_get<B: Backend>(
    State(ctx): State<Arc<Ctx<B>>>,
    Query(query): Query<QuotaQuery>,
) -> ApiResult<QuotaResponse> {
    let refresh = query.refresh.unwrap_or(false);
    let state = ctx.backend.app_state();
    let raw = match state {
        Some(st) => crate::providers::commands::run_usage_report_with_reset_warnings(st, refresh)
            .await
            .map_err(|e| ApiError(StatusCode::BAD_GATEWAY, e))?,
        None => Value::Null,
    };
    Ok(Json(parse_quota_report(&raw)))
}

pub fn parse_quota_report(raw: &Value) -> QuotaResponse {
    let updated_at = integer(raw, "generatedAt").or_else(|| integer(raw, "updatedAt"));
    let mut provider_accounts: BTreeMap<String, Vec<QuotaAccount>> = BTreeMap::new();

    for (idx, report) in items(raw, "reports").enumerate() {
        let Some(provider) = text(report, "provider") else {
            continue;
        };
        let metadata = report.get("metadata").unwrap_or(&Value::Null);
        let account_id = text(metadata, "accountId");
        let account_label = account_id.or_else(|| text(metadata, "id"));
        let plan = text(metadata, "subscriptionPlan").or_else(|| {
            let plan_type = || text(metadata, "planType");
            match provider {
                "github-copilot" | "umans" => text(metadata, "plan").or_else(plan_type),
                "muse-code" => text(metadata, "tier").or_else(plan_type),
                // This is stamped by the OMP adapter rather than reported by the account.
                "opencode-go" => plan_type().filter(|plan| *plan != "OpenCode Go"),
                _ => plan_type(),
            }
        }).or_else(|| text(metadata, "plan"));
        let signal_only = text(metadata, "source") == Some("retry-after");
        let reset_credits = report.get("resetCredits").filter(|v| v.is_object()).map(|v| {
            QuotaResetStock {
                available_count: v.get("availableCount").and_then(Value::as_u64),
                redeemable_count: v.get("redeemableCount").and_then(Value::as_u64),
            }
        });
        let (credential_id, credential_ids) = credential_references(metadata);
        provider_accounts.entry(provider.to_string()).or_default().push(QuotaAccount {
            id: account_label.map(str::to_owned).unwrap_or_else(|| format!("{provider}-{}", idx + 1)),
            credential_id,
            credential_ids,
            account_id: account_id.map(str::to_owned),
            email: owned_text(metadata, "email"),
            plan: plan.map(str::to_owned),
            account_label: account_label.map(str::to_owned),
            org_name: owned_text(metadata, "orgName"),
            org_id: owned_text(metadata, "orgId"),
            project_id: owned_text(metadata, "projectId"),
            plan_end: integer(metadata, "planEnd"),
            overage_balance_usd: number(metadata, "overageBalanceUsd"),
            fetched_at: integer(report, "fetchedAt"),
            usage_auth_rejected: None,
            reset_credits,
            reset_outcome_unknown: report.get("resetOutcomeUnknown").and_then(Value::as_bool) == Some(true),
            limits: items(report, "limits")
                .filter_map(|limit| parse_single_limit(limit, signal_only))
                .collect(),
        });
    }

    for (idx, account) in items(raw, "accountsWithoutUsage").enumerate() {
        let Some(provider) = text(account, "provider") else {
            continue;
        };
        let (credential_id, credential_ids) = credential_references(account);
        let account_id = text(account, "accountId");
        provider_accounts.entry(provider.to_string()).or_default().push(QuotaAccount {
            id: format!("{provider}-unreported-{}", idx + 1),
            credential_id,
            credential_ids,
            account_id: account_id.map(str::to_owned),
            email: owned_text(account, "email"),
            plan: None,
            account_label: account_id.map(str::to_owned)
                .or_else(|| owned_text(account, "enterpriseUrl")),
            org_name: owned_text(account, "orgName"),
            org_id: owned_text(account, "orgId"),
            project_id: owned_text(account, "projectId"),
            plan_end: None,
            overage_balance_usd: None,
            fetched_at: None,
            usage_auth_rejected: integer(account, "usageAuthRejected"),
            reset_credits: None,
            reset_outcome_unknown: account.get("resetOutcomeUnknown").and_then(Value::as_bool) == Some(true),
            limits: Vec::new(),
        });
    }

    let providers = provider_accounts
        .into_iter()
        .map(|(id, accounts)| {
            let name = provider_display_name(&id);
            QuotaProvider { id, name, accounts }
        })
        .collect();

    QuotaResponse {
        providers,
        updated_at,
    }
}

fn credential_references(identity: &Value) -> (Option<u64>, Vec<u64>) {
    let valid_id = |v: &Value| v.as_u64().filter(|id| (1..=9_007_199_254_740_991).contains(id));
    let primary = identity.get("credentialId").and_then(valid_id);
    let Some(ids) = identity.get("credentialIds") else {
        return (primary, Vec::new());
    };

    // OMP retains the first credentialId on merged rows. Even a malformed
    // aggregate must count towards the other rows' uniqueness checks.
    let raw = ids.as_array().map(Vec::as_slice).unwrap_or_default();
    let mut members: Vec<_> = raw.iter().filter_map(valid_id).collect();
    if matches!(raw, [only] if primary.is_some() && valid_id(only) == primary) {
        return (primary, members);
    }
    if let Some(id) = primary.filter(|id| !members.contains(id)) {
        members.push(id);
    }
    (None, members)
}

fn items<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value.get(key).and_then(Value::as_array).into_iter().flatten()
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

fn owned_text(value: &Value, key: &str) -> Option<String> {
    text(value, key).map(str::to_owned)
}

fn number(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64).filter(|n| n.is_finite())
}

fn integer(value: &Value, key: &str) -> Option<i64> {
    value.get(key).and_then(Value::as_i64)
}

fn parse_single_limit(limit: &Value, signal_only: bool) -> Option<QuotaLimit> {
    let window = limit.get("window").unwrap_or(&Value::Null);
    let signal_only = signal_only || text(window, "id") == Some("retry-after");
    let id = text(limit, "id");
    let name = text(limit, "label")
        .or_else(|| text(window, "label"))
        .or_else(|| text(window, "id"))
        .or(id)
        .or_else(|| text(limit, "name"))?;
    let reported_amount = limit.get("amount").unwrap_or(&Value::Null);
    let unit = text(reported_amount, "unit");
    // `retry-after` describes throttling, not a measured share of quota.
    let amount = if signal_only { &Value::Null } else { reported_amount };
    let used_fraction = number(amount, "usedFraction");
    let remaining_fraction = number(amount, "remainingFraction");
    let percent = unit == Some("percent");
    let used = number(amount, "used").or_else(|| {
        used_fraction.filter(|_| percent).map(|value| value * 100.0)
    });
    let remaining = number(amount, "remaining").or_else(|| {
        remaining_fraction.filter(|_| percent).map(|value| value * 100.0)
    });
    // A percent reading has an inherent scale; missing data is not a quota of 100.
    let total = number(amount, "limit")
        .or_else(|| (percent && (used.is_some() || remaining.is_some())).then_some(100.0));
    let lower_name = name.to_ascii_lowercase();
    let balance = limit.pointer("/scope/windowId").and_then(Value::as_str) == Some("balance")
        || lower_name.contains("balance")
        || id.is_some_and(|id| id.contains("balance"));

    Some(QuotaLimit {
        name: name.to_string(),
        used,
        total,
        remaining,
        used_fraction,
        remaining_fraction,
        unit: unit.map(str::to_owned),
        reset_at: integer(window, "resetsAt")
            .or_else(|| integer(limit, "resetsAt"))
            .or_else(|| integer(limit, "resetAt")),
        reset_label: if signal_only {
            Some("retry-after".to_string())
        } else {
            owned_text(window, "resetLabel")
        },
        status: owned_text(limit, "status"),
        balance,
    })
}

fn provider_display_name(slug: &str) -> String {
    match slug.to_ascii_lowercase().as_str() {
        "anthropic" => "Anthropic (Claude)".to_string(),
        "openai" => "OpenAI (ChatGPT)".to_string(),
        "openai-codex" => "Codex".to_string(),
        "stencil" => "OMP Pass".to_string(),
        "google" | "google-antigravity" | "antigravity-cli" => "Google (Gemini)".to_string(),
        "moonshot" | "kimi-code" => "Moonshot (Kimi)".to_string(),
        "zai" | "zhipu-coding-plan" => "Zhipu AI (GLM)".to_string(),
        "deepseek" => "DeepSeek".to_string(),
        "groq" => "Groq".to_string(),
        "devin" => "Devin".to_string(),
        "copilot" | "github-copilot" => "GitHub Copilot".to_string(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                None => String::new(),
                Some(f) => f.to_uppercase().collect::<String>() + chars.as_str(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_quota_report_multiple_providers_and_accounts() {
        let raw = json!({
            "generatedAt": 1700000000000i64,
            "reports": [
                {
                    "provider": "anthropic",
                    "metadata": {
                        "accountId": "acc-claude-1",
                        "email": "user@example.com",
                        "planType": "Pro"
                    },
                    "limits": [
                        {
                            "id": "anthropic:5h",
                            "label": "5 Hour",
                            "amount": { "unit": "percent", "used": 40.0, "limit": 100.0 },
                            "window": { "resetsAt": 1700000500000i64 }
                        },
                        {
                            "id": "anthropic:7d",
                            "label": "7 Day",
                            "amount": { "unit": "percent", "usedFraction": 0.85 },
                            "window": { "resetsAt": 1700001000000i64 }
                        }
                    ]
                },
                {
                    "provider": "anthropic",
                    "metadata": {
                        "accountId": "acc-claude-2",
                        "email": "work@company.com",
                        "planType": "Team"
                    },
                    "limits": [
                        {
                            "id": "anthropic:5h",
                            "label": "5 Hour",
                            "amount": { "unit": "percent", "used": 10.0 }
                        }
                    ]
                },
                {
                    "provider": "openai",
                    "metadata": {
                        "accountId": "acc-openai-1",
                        "planType": "Plus"
                    },
                    "limits": [
                        {
                            "id": "openai:credits",
                            "label": "Credits",
                            "amount": { "unit": "credits", "used": 15.5, "limit": 50.0 }
                        }
                    ]
                }
            ]
        });

        let resp = parse_quota_report(&raw);
        assert_eq!(resp.updated_at, Some(1700000000000));
        assert_eq!(resp.providers.len(), 2);

        // Anthropic provider
        let anthropic = &resp.providers[0];
        assert_eq!(anthropic.id, "anthropic");
        assert_eq!(anthropic.name, "Anthropic (Claude)");
        assert_eq!(anthropic.accounts.len(), 2);

        let acc1 = &anthropic.accounts[0];
        assert_eq!(acc1.id, "acc-claude-1");
        assert_eq!(acc1.email.as_deref(), Some("user@example.com"));
        assert_eq!(acc1.plan.as_deref(), Some("Pro"));
        assert_eq!(acc1.limits.len(), 2);
        assert_eq!(acc1.limits[0].name, "5 Hour");
        assert_eq!(acc1.limits[0].used, Some(40.0));
        assert_eq!(acc1.limits[0].total, Some(100.0));
        assert_eq!(acc1.limits[0].unit.as_deref(), Some("percent"));
        assert_eq!(acc1.limits[0].reset_at, Some(1700000500000));

        assert_eq!(acc1.limits[1].name, "7 Day");
        assert_eq!(acc1.limits[1].used, Some(85.0));
        assert_eq!(acc1.limits[1].total, Some(100.0));
        assert_eq!(acc1.limits[1].unit.as_deref(), Some("percent"));

        let acc2 = &anthropic.accounts[1];
        assert_eq!(acc2.id, "acc-claude-2");
        assert_eq!(acc2.email.as_deref(), Some("work@company.com"));
        assert_eq!(acc2.plan.as_deref(), Some("Team"));
        assert_eq!(acc2.limits[0].used, Some(10.0));

        // OpenAI provider
        let openai = &resp.providers[1];
        assert_eq!(openai.id, "openai");
        assert_eq!(openai.name, "OpenAI (ChatGPT)");
        assert_eq!(openai.accounts.len(), 1);
        let oacc = &openai.accounts[0];
        assert_eq!(oacc.id, "acc-openai-1");
        assert_eq!(oacc.email, None);
        assert_eq!(oacc.plan.as_deref(), Some("Plus"));
        assert_eq!(oacc.limits[0].unit.as_deref(), Some("credits"));
        assert_eq!(oacc.limits[0].used, Some(15.5));
        assert_eq!(oacc.limits[0].total, Some(50.0));
    }

    #[test]
    fn parses_empty_report() {
        let resp = parse_quota_report(&json!({}));
        assert_eq!(resp.providers.len(), 0);
        assert_eq!(resp.updated_at, None);
    }

    #[test]
    fn exposes_only_unambiguous_credential_ids_on_mobile_accounts() {
        let report = parse_quota_report(&json!({
            "reports": [
                { "provider": "anthropic", "metadata": { "credentialId": 17, "email": "same@example.com" } },
                { "provider": "anthropic", "metadata": { "credentialId": 17, "credentialIds": [17, 19] } },
                { "provider": "anthropic", "metadata": { "credentialId": 17, "credentialIds": [19] } },
                { "provider": "anthropic", "metadata": { "credentialId": "17" } },
                { "provider": "anthropic", "metadata": { "credentialId": 9_007_199_254_740_993u64 } }
            ],
            "accountsWithoutUsage": [
                { "provider": "anthropic", "email": "same@example.com" },
                { "provider": "anthropic", "credentialId": 23 }
            ]
        }));
        let accounts = serde_json::to_value(&report.providers[0].accounts).unwrap();
        assert_eq!(accounts[0]["credentialId"], 17);
        assert!(accounts[0].get("credentialIds").is_none());
        assert_eq!(accounts[1]["credentialIds"], json!([17, 19]));
        assert_eq!(accounts[2]["credentialIds"], json!([19, 17]));
        for account in &accounts.as_array().unwrap()[1..6] {
            assert!(account.get("credentialId").is_none());
        }
        assert_eq!(accounts[6]["credentialId"], 23);
    }

    #[test]
    fn keeps_explicit_account_ids_distinct_from_display_labels() {
        let report = parse_quota_report(&json!({
            "reports": [
                { "provider": "anthropic", "metadata": { "accountId": "acct-1" } },
                { "provider": "anthropic", "metadata": { "id": "label" } }
            ],
            "accountsWithoutUsage": [
                { "provider": "anthropic", "accountId": "acct-2" },
                { "provider": "anthropic", "enterpriseUrl": "team.example.com" }
            ]
        }));
        let accounts = serde_json::to_value(&report.providers[0].accounts).unwrap();
        assert_eq!(accounts[0]["accountId"], "acct-1");
        assert_eq!(accounts[1]["accountLabel"], "label");
        assert!(accounts[1].get("accountId").is_none());
        assert_eq!(accounts[2]["accountId"], "acct-2");
        assert_eq!(accounts[3]["accountLabel"], "team.example.com");
        assert!(accounts[3].get("accountId").is_none());
    }

    #[test]
    fn unreported_and_malformed_rows_keep_valid_references_without_claiming_identity() {
        let report = parse_quota_report(&json!({
            "reports": [
                { "provider": "anthropic", "metadata": { "credentialId": 23, "credentialIds": [23, null] } }
            ],
            "accountsWithoutUsage": [
                { "provider": "anthropic", "credentialIds": [23, "19", 0, 31, 9_007_199_254_740_993u64] },
                { "provider": "anthropic", "credentialId": 31, "credentialIds": [31, 37] }
            ]
        }));
        let accounts = &report.providers[0].accounts;
        assert!(accounts.iter().all(|row| row.credential_id.is_none()));
        assert_eq!(accounts[0].credential_ids, [23]);
        assert_eq!(accounts[1].credential_ids, [23, 31]);
        assert_eq!(accounts[2].credential_ids, [31, 37]);
    }

    #[test]
    fn retains_connected_accounts_and_does_not_invent_quota_values() {
        let report = parse_quota_report(&json!({
            "reports": [{
                "provider": "anthropic",
                "metadata": { "subscriptionPlan": "Max", "orgId": "org-1" },
                "limits": [
                    { "label": "5h", "amount": { "unit": "percent" }, "status": "exhausted" },
                    { "id": "credits:balance", "label": "Credits", "amount": { "unit": "credits", "remaining": 25 } }
                ],
                "resetCredits": { "availableCount": 3 }
            }, {
                "provider": "openai-codex",
                "resetCredits": { "availableCount": 0 },
                "resetOutcomeUnknown": true,
                "limits": [{
                    "label": "5h", "amount": { "unit": "percent", "used": 100, "remainingFraction": 0 },
                    "status": "exhausted", "window": { "id": "retry-after", "resetsAt": 1700000500000i64 }
                }]
            }],
            "accountsWithoutUsage": [
                { "provider": "anthropic" },
                { "provider": "github-copilot", "enterpriseUrl": "github.example.com", "usageAuthRejected": 1700000200000i64 }
            ]
        }));
        let accounts = &report.providers[0].accounts;
        assert_eq!(accounts.len(), 2);
        assert_eq!(accounts[0].plan.as_deref(), Some("Max"));
        assert_eq!(accounts[0].org_id.as_deref(), Some("org-1"));
        assert_eq!(accounts[0].limits[0].used, None);
        assert_eq!(accounts[0].limits[0].total, None);
        assert_eq!(accounts[0].limits[0].status.as_deref(), Some("exhausted"));
        assert!(accounts[0].limits[1].balance);
        assert_eq!(accounts[0].limits[1].remaining, Some(25.0));
        assert_eq!(accounts[0].limits[1].total, None);
        assert_eq!(accounts[0].reset_credits.as_ref().unwrap().redeemable_count, None);
        assert!(accounts[1].limits.is_empty());
        assert_eq!(report.providers[1].accounts[0].account_label.as_deref(), Some("github.example.com"));
        assert_eq!(report.providers[1].accounts[0].usage_auth_rejected, Some(1700000200000));
        let codex = &report.providers[2].accounts[0];
        assert_eq!(codex.reset_credits.as_ref().unwrap().available_count, Some(0));
        assert!(codex.reset_outcome_unknown);
        let signal = &report.providers[2].accounts[0].limits[0];
        assert_eq!(signal.used, None);
        assert_eq!(signal.remaining, None);
        assert_eq!(signal.status.as_deref(), Some("exhausted"));
        assert_eq!(signal.reset_at, Some(1700000500000));
        assert_eq!(signal.reset_label.as_deref(), Some("retry-after"));
    }
}
