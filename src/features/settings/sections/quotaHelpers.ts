/**
 * Helpers for Quota & Subscription dashboard (formatting, deduplication, metadata).
 */
import type { OmpUsageAccountWithoutUsage, OmpUsageLimit, OmpUsageProviderReport } from "../../../lib/contracts";
import { tNow, useLanguageStore } from "../../../stores/language";

export interface ProviderBrandConfig {
	name: string;
	badge: string;
	color: string;
	borderLClass: string;
	badgeClass: string;
	headerBgClass: string;
	progressColor: string;
	iconType: string;
}

const ANTIGRAVITY_BRAND: ProviderBrandConfig = {
	name: "Google Antigravity",
	badge: "Gemini / Claude / GPT",
	color: "#3B82F6",
	borderLClass: "border-l-[#3B82F6]",
	badgeClass: "bg-[#3186FF]/10 text-[#3186FF] border border-[#3186FF]/30",
	headerBgClass: "bg-[#3186FF]/[0.06] border-b border-[#3186FF]/15",
	progressColor: "#3186FF",
	iconType: "antigravity",
};

export const KNOWN_BRAND_CONFIGS: Record<string, ProviderBrandConfig> = {
	anthropic: {
		name: "Anthropic Claude",
		badge: "Claude",
		color: "#D97757",
		borderLClass: "border-l-[#D97757]",
		badgeClass: "bg-[#D97757]/10 text-[#D97757] border border-[#D97757]/30",
		headerBgClass: "bg-[#D97757]/[0.06] border-b border-[#D97757]/15",
		progressColor: "#D97757",
		iconType: "anthropic",
	},
	"openai-codex": {
		name: "OpenAI Codex",
		badge: "ChatGPT",
		color: "#10A37F",
		borderLClass: "border-l-[#10A37F]",
		badgeClass: "bg-[#10A37F]/10 text-[#10A37F] border border-[#10A37F]/30",
		headerBgClass: "bg-[#10A37F]/[0.06] border-b border-[#10A37F]/15",
		progressColor: "#10A37F",
		iconType: "openai",
	},
	openai: {
		name: "OpenAI",
		badge: "OpenAI API",
		color: "#10A37F",
		borderLClass: "border-l-[#10A37F]",
		badgeClass: "bg-[#10A37F]/10 text-[#10A37F] border border-[#10A37F]/30",
		headerBgClass: "bg-[#10A37F]/[0.06] border-b border-[#10A37F]/15",
		progressColor: "#10A37F",
		iconType: "openai",
	},
	zai: {
		name: "Z.AI (GLM Coding Plan)",
		badge: "GLM Coding Plan",
		color: "#6366F1",
		borderLClass: "border-l-indigo-500",
		badgeClass: "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border border-indigo-500/25",
		headerBgClass: "bg-indigo-500/[0.06] border-b border-indigo-500/15",
		progressColor: "#6366F1",
		iconType: "zai",
	},
	"zai-coding-plan": {
		name: "Z.AI (GLM Coding Plan)",
		badge: "Coding Plan",
		color: "#6366F1",
		borderLClass: "border-l-indigo-500",
		badgeClass: "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border border-indigo-500/25",
		headerBgClass: "bg-indigo-500/[0.06] border-b border-indigo-500/15",
		progressColor: "#6366F1",
		iconType: "zai",
	},
	codegeex: {
		name: "CodeGeeX (智谱)",
		badge: "Coding Plan",
		color: "#0D9488",
		borderLClass: "border-l-teal-600 dark:border-l-[#00E7E7]",
		badgeClass: "bg-teal-500/10 text-teal-700 dark:bg-[#00E7E7]/10 dark:text-[#00E7E7] border border-teal-500/25 dark:border-[#00E7E7]/30",
		headerBgClass: "bg-teal-500/[0.06] border-b border-teal-500/15 dark:bg-[#00E7E7]/[0.06] dark:border-b dark:border-[#00E7E7]/15",
		progressColor: "#0D9488",
		iconType: "codegeex",
	},
	"zhipu-coding-plan": {
		name: "智谱 CodeGeeX",
		badge: "Coding Plan",
		color: "#0D9488",
		borderLClass: "border-l-teal-600 dark:border-l-[#00E7E7]",
		badgeClass: "bg-teal-500/10 text-teal-700 dark:bg-[#00E7E7]/10 dark:text-[#00E7E7] border border-teal-500/25 dark:border-[#00E7E7]/30",
		headerBgClass: "bg-teal-500/[0.06] border-b border-teal-500/15 dark:bg-[#00E7E7]/[0.06] dark:border-b dark:border-[#00E7E7]/15",
		progressColor: "#0D9488",
		iconType: "codegeex",
	},
	"google-antigravity": ANTIGRAVITY_BRAND,
	"antigravity-cli": ANTIGRAVITY_BRAND,
	google: {
		name: "Google Gemini",
		badge: "Gemini Code Assist",
		color: "#3B82F6",
		borderLClass: "border-l-[#3B82F6]",
		badgeClass: "bg-[#4285F4]/10 text-[#4285F4] border border-[#4285F4]/30",
		headerBgClass: "bg-[#4285F4]/[0.06] border-b border-[#4285F4]/15",
		progressColor: "#4285F4",
		iconType: "google",
	},
	devin: {
		name: "Devin AI",
		badge: "Cognition Devin",
		color: "#10B981",
		borderLClass: "border-l-[#10B981]",
		badgeClass: "bg-[#10B981]/10 text-[#10B981] border border-[#10B981]/30",
		headerBgClass: "bg-[#10B981]/[0.06] border-b border-[#10B981]/15",
		progressColor: "#10B981",
		iconType: "devin",
	},
	"github-copilot": {
		name: "GitHub Copilot",
		badge: "Copilot Business/Individual",
		color: "#6366F1",
		borderLClass: "border-l-[#6366F1]",
		badgeClass: "bg-[#6366F1]/10 text-[#6366F1] border border-[#6366F1]/30",
		headerBgClass: "bg-[#6366F1]/[0.06] border-b border-[#6366F1]/15",
		progressColor: "#6366F1",
		iconType: "copilot",
	},
	cursor: {
		name: "Cursor",
		badge: "Cursor Pro/Business",
		color: "#8B5CF6",
		borderLClass: "border-l-[#8B5CF6]",
		badgeClass: "bg-[#8B5CF6]/10 text-[#8B5CF6] border border-[#8B5CF6]/30",
		headerBgClass: "bg-[#8B5CF6]/[0.06] border-b border-[#8B5CF6]/15",
		progressColor: "#8B5CF6",
		iconType: "cursor",
	},
	"kimi-code": {
		name: "Kimi (月之暗面)",
		badge: "Kimi Coding Plan",
		color: "#14B8A6",
		borderLClass: "border-l-[#14B8A6]",
		badgeClass: "bg-[#14B8A6]/10 text-[#14B8A6] border border-[#14B8A6]/30",
		headerBgClass: "bg-[#14B8A6]/[0.06] border-b border-[#14B8A6]/15",
		progressColor: "#14B8A6",
		iconType: "kimi",
	},
	"minimax-code": {
		name: "MiniMax (名之梦)",
		badge: "Token Plan",
		color: "#E2167E",
		borderLClass: "border-l-[#E2167E]",
		badgeClass: "bg-[#E2167E]/10 text-[#E2167E] border border-[#E2167E]/30",
		headerBgClass: "bg-[#E2167E]/[0.06] border-b border-[#E2167E]/15",
		progressColor: "#E2167E",
		iconType: "minimax",
	},
	"alibaba-token-plan": {
		name: "阿里百炼 / Qwen",
		badge: "Token Plan",
		color: "#1677FF",
		borderLClass: "border-l-[#1677FF]",
		badgeClass: "bg-[#1677FF]/10 text-[#1677FF] border border-[#1677FF]/30",
		headerBgClass: "bg-[#1677FF]/[0.06] border-b border-[#1677FF]/15",
		progressColor: "#1677FF",
		iconType: "bailian",
	},
	"opencode-go": {
		name: "OpenCode",
		badge: "OpenCode Go",
		color: "#10B981",
		borderLClass: "border-l-[#10B981]",
		badgeClass: "bg-[#10B981]/10 text-[#10B981] border border-[#10B981]/30",
		headerBgClass: "bg-[#10B981]/[0.06] border-b border-[#10B981]/15",
		progressColor: "#10B981",
		iconType: "opencode-go",
	},
	deepseek: {
		name: "DeepSeek",
		badge: "DeepSeek API",
		color: "#4D6BFE",
		borderLClass: "border-l-[#4D6BFE]",
		badgeClass: "bg-[#4D6BFE]/10 text-[#4D6BFE] border border-[#4D6BFE]/30",
		headerBgClass: "bg-[#4D6BFE]/[0.06] border-b border-[#4D6BFE]/15",
		progressColor: "#4D6BFE",
		iconType: "deepseek",
	},
	openrouter: {
		name: "OpenRouter",
		badge: "Routing Plan",
		color: "#7624F4",
		borderLClass: "border-l-[#7624F4]",
		badgeClass: "bg-[#7624F4]/10 text-[#7624F4] border border-[#7624F4]/30",
		headerBgClass: "bg-[#7624F4]/[0.06] border-b border-[#7624F4]/15",
		progressColor: "#7624F4",
		iconType: "openrouter",
	},
	"alibaba-coding-plan": {
		name: "阿里百炼 / Qwen",
		badge: "Coding Plan",
		color: "#1677FF",
		borderLClass: "border-l-[#1677FF]",
		badgeClass: "bg-[#1677FF]/10 text-[#1677FF] border border-[#1677FF]/30",
		headerBgClass: "bg-[#1677FF]/[0.06] border-b border-[#1677FF]/15",
		progressColor: "#1677FF",
		iconType: "qwen",
	},
};

export function resolveBrandConfig(providerId: string): ProviderBrandConfig {
	if (KNOWN_BRAND_CONFIGS[providerId]) {
		return KNOWN_BRAND_CONFIGS[providerId];
	}
	if (providerId.startsWith("antigravity-")) return ANTIGRAVITY_BRAND;
	const clean = providerId
		.replace(/[-_]/g, " ")
		.replace(/\b\w/g, (c) => c.toUpperCase());
	return {
		name: clean,
		badge: tNow("quota.helpers.defaultBadge"),
		color: "var(--accent)",
		borderLClass: "border-l-[var(--accent)]",
		badgeClass: "bg-[var(--well-bg)] text-neutral-300 border border-[var(--border-divider)]",
		headerBgClass: "bg-[var(--well-bg)] border-b border-[var(--border-divider)]",
		progressColor: "var(--accent)",
		iconType: providerId,
	};
}

export function resolveProviderMeta(providerId: string): { name: string; badge: string } {
	const brand = resolveBrandConfig(providerId);
	return { name: brand.name, badge: brand.badge };
}

/** Codex primary/secondary identify slots, which can change with the plan. */
export function quotaLimitKey(limit: OmpUsageLimit): string {
	const duration = quotaWindowDuration(limit);
	const meter = limit.scope?.sharedGroup || (duration === undefined ? limit.id
		: limit.id.replace(/^(openai-codex(?::.+)?):(?:primary|secondary)$/, "$1"));
	return JSON.stringify([meter, duration ?? (limit.window?.id || limit.scope?.windowId || "")]);
}

export function dedupeLimits(limits: OmpUsageLimit[]): OmpUsageLimit[] {
	const seen = new Set<string>();
	const res: OmpUsageLimit[] = [];
	for (const lim of limits) {
		const groupKey = quotaLimitKey(lim);
		if (seen.has(groupKey)) continue;
		seen.add(groupKey);
		res.push(lim);
	}
	return res;
}

export function formatHumanWindowName(id: string): string {
	switch (windowDurationFromName(id)) {
		case 5 * HOUR_MS: return tNow("quota.helpers.window5h");
		case DAY_MS: return tNow("quota.helpers.window1d");
		case 7 * DAY_MS: return tNow("quota.helpers.window7d");
		case 30 * DAY_MS: return tNow("quota.helpers.window30d");
		default: return id;
	}
}

export function formatRelativeTime(timestamp: number, now: number): string {
	const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
	if (diffSec < 60) return tNow("quota.helpers.syncedJustNow");
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return tNow("quota.helpers.syncedMinutesAgo", { count: diffMin });
	const diffHour = Math.floor(diffMin / 60);
	if (diffHour < 24) return tNow("quota.helpers.syncedHoursAgo", { count: diffHour });
	return tNow("quota.helpers.syncedDaysAgo", { count: Math.floor(diffHour / 24) });
}

/** "2 天 8 小时" / "4 小时 49 分" / "45 分钟" / "12 秒"; a zero trailing unit is dropped ("1 小时"). */
function formatCountdownCompact(ms: number, short: boolean): string {
	const totalSec = Math.max(1, Math.floor(ms / 1000));
	const days = Math.floor(totalSec / 86400);
	const hours = Math.floor((totalSec % 86400) / 3600);
	const minutes = Math.floor((totalSec % 3600) / 60);
	if (short) {
		if (days > 0) return `${days}d${hours ? ` ${hours}h` : ""}`;
		if (hours > 0) return `${hours}h${minutes ? ` ${minutes}m` : ""}`;
		return minutes > 0 ? `${minutes}m` : `${totalSec}s`;
	}
	if (days >= 1) return hours > 0 ? tNow("quota.helpers.timeDaysHours", { days, hours }) : tNow("quota.helpers.timeDays", { days });
	if (hours >= 1) return minutes > 0 ? tNow("quota.helpers.timeHoursMinutes", { hours, minutes }) : tNow("quota.helpers.timeHours", { hours });
	if (minutes >= 1) return tNow("quota.helpers.timeMinutes", { minutes });
	return tNow("quota.helpers.timeSeconds", { seconds: totalSec });
}

const QUOTA_LABEL_KEYS: Record<string, string> = {
	"credit balance": "creditBalance",
	"prompt credits": "promptCredits",
	"flow credits": "flowCredits",
	"daily quota": "dailyQuota",
	"weekly quota": "weeklyQuota",
	"monthly quota": "monthlyQuota",
	"claude 5 hour": "claude5Hour",
	"claude 7 day": "claude7Day",
	"claude 7 day (opus)": "claude7DayOpus",
	"claude 7 day (sonnet)": "claude7DaySonnet",
};

/** Chinese display name for an English quota label reported by `omp usage`. */
export function localizeQuotaLabel(label: string): string {
	const key = QUOTA_LABEL_KEYS[label.trim().toLowerCase()];
	if (key) return tNow(`quota.helpers.labelMap.${key}`);
	return label
		.replace(/\s*\(shared\)/gi, tNow("quota.helpers.sharedSuffix"))
		.replace(/\b(\d+)[\s-]*hours?\b/gi, (_, h) => tNow("quota.helpers.hoursPattern", { hours: h }))
		.replace(/\b(\d+)[\s-]*days?\b/gi, (_, d) => tNow("quota.helpers.daysPattern", { days: d }))
		.replace(/\bcredits?\b/gi, tNow("quota.helpers.credits"))
		.replace(/\bdaily\b/gi, tNow("quota.helpers.daily"))
		.replace(/\bweekly\b/gi, tNow("quota.helpers.weekly"))
		.replace(/\bmonthly\b/gi, tNow("quota.helpers.monthly"));
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function windowDurationFromName(name: string | undefined): number | undefined {
	const key = name?.trim().toLowerCase();
	if (!key) return undefined;
	if (key === "daily" || key === "day") return DAY_MS;
	if (key === "weekly" || key === "week") return 7 * DAY_MS;
	if (key === "monthly" || key === "month") return 30 * DAY_MS;
	const match = /^(\d+)\s*-?\s*(mo(?:nths?)?|m(?:in(?:utes?)?)?|h(?:ours?)?|d(?:ays?)?|w(?:eeks?)?)$/.exec(key);
	if (!match) return undefined;
	const [, count, unit] = match;
	const scale = unit.startsWith("mo") ? 30 * DAY_MS
		: unit.startsWith("m") ? 60_000
		: unit.startsWith("h") ? HOUR_MS
		: unit.startsWith("w") ? 7 * DAY_MS
		: DAY_MS;
	return Number(count) * scale;
}

export function quotaWindowDuration(limit: OmpUsageLimit): number | undefined {
	const duration = limit.window?.durationMs;
	if (duration && duration > 0) return duration;
	return windowDurationFromName(limit.window?.id) ?? windowDurationFromName(limit.scope?.windowId)
		?? windowDurationFromName(limit.window?.label) ?? windowDurationFromName(limit.id.slice(limit.id.lastIndexOf(":") + 1));
}

function nonnegative(value: number | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Raw percentage, including overage. Clamp the track, not the provider's number. */
export function limitUsedPct({ amount, window }: OmpUsageLimit): number | null {
	if (window?.id === "retry-after") return null;
	const { unit, usedFraction, remainingFraction, used, limit, remaining } = amount;
	if (nonnegative(usedFraction)) return usedFraction * 100;
	if (nonnegative(used) && nonnegative(limit) && limit > 0) return (used / limit) * 100;
	if (unit === "percent" && nonnegative(used)) return used;
	if (nonnegative(remainingFraction) && remainingFraction <= 1) return (1 - remainingFraction) * 100;
	if (nonnegative(remaining)) {
		if (nonnegative(limit) && limit > 0 && remaining <= limit) return (1 - remaining / limit) * 100;
		if (unit === "percent" && remaining <= 100) return 100 - remaining;
	}
	return null;
}

export function limitIsExhausted(limit: OmpUsageLimit, usedPct: number | null): boolean {
	if (limit.status === "exhausted") return true;
	if (limit.status === "ok" || limit.status === "warning") return false;
	return usedPct !== null && usedPct >= 100;
}

function quotaNumber(value: number, minimumFractionDigits = 0): string {
	const digits = value !== 0 && Math.abs(value) < 0.1 ? 6 : Math.max(2, minimumFractionDigits);
	const locale = useLanguageStore.getState().locale;
	if (value !== 0 && Math.abs(value) < 0.000001) {
		return value.toLocaleString(locale, { maximumSignificantDigits: 3, notation: "scientific" });
	}
	return value.toLocaleString(locale, { minimumFractionDigits, maximumFractionDigits: digits });
}

const UNIT_KEYS: Record<string, string> = {
	tokens: "tokens", requests: "requests", credits: "amountCredits", minutes: "minutes", bytes: "bytes",
};

function formatAmount(value: number, unit: string): string {
	if (unit === "usd") {
		return value.toLocaleString(useLanguageStore.getState().locale, { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol" });
	}
	const count = quotaNumber(value);
	const key = UNIT_KEYS[unit];
	if (key) return tNow(`quota.helpers.${key}`, { count });
	return unit && unit !== "unknown" ? `${count} ${unit}` : count;
}

export function quotaBalance(value: number | undefined): string | null {
	return typeof value === "number" && Number.isFinite(value)
		? tNow("quota.helpers.overageBalance", { amount: formatAmount(value, "usd") })
		: null;
}

export function quotaAmounts(limit: OmpUsageLimit) {
	const { amount, scope } = limit;
	// OMP uses 0/1 for the absence/presence of a throttle, not consumption.
	if (limit.window?.id === "retry-after") {
		return {
			usedPct: null,
			statusText: tNow(limit.status === "exhausted" ? "quota.helpers.rateLimited" : "quota.helpers.noActiveThrottle"),
			remainingText: null,
		};
	}
	const { unit } = amount;
	// A prepaid balance is not remaining headroom under a quota. Even a real zero
	// balance must not imply a used percentage, reset, or authorization failure.
	const isBalance = scope?.windowId === "balance" || limit.window?.id === "balance";
	if (isBalance) {
		return {
			usedPct: null,
			statusText: typeof amount.remaining === "number" && Number.isFinite(amount.remaining)
				? formatAmount(amount.remaining, unit)
				: null,
			remainingText: null,
		};
	}
	const usedPct = limitUsedPct(limit);
	if (unit === "percent") {
		const remaining = usedPct !== null ? null : nonnegative(amount.remaining) ? amount.remaining
			: nonnegative(amount.remainingFraction) ? amount.remainingFraction * 100
			: null;
		return {
			usedPct,
			statusText: usedPct === null ? null : tNow("quota.helpers.usedPct", { percent: quotaNumber(usedPct, 1) }),
			remainingText: remaining === null ? null : tNow("quota.helpers.remainingPct", { percent: quotaNumber(remaining, 1) }),
		};
	}
	const total = nonnegative(amount.limit) ? amount.limit : null;
	const used = nonnegative(amount.used) ? amount.used
		: total !== null && nonnegative(amount.remaining) && amount.remaining <= total ? total - amount.remaining
		: null;
	const remaining = nonnegative(amount.remaining) ? amount.remaining
		: used !== null && total !== null ? Math.max(0, total - used) : null;
	const statusText = used !== null && total !== null
		? tNow("quota.helpers.usedRatio", { used: formatAmount(used, unit), limit: formatAmount(total, unit) })
		: used !== null ? tNow("quota.helpers.usedAmount", { amount: formatAmount(used, unit) })
		: total !== null ? tNow("quota.helpers.totalAmount", { amount: formatAmount(total, unit) })
		: usedPct === null ? null : tNow("quota.helpers.usedPct", { percent: quotaNumber(usedPct, 1) });
	return {
		usedPct,
		statusText,
		remainingText: remaining === null ? null : tNow("quota.helpers.remainingAmount", { amount: formatAmount(remaining, unit) }),
	};
}

export function quotaResetText(window: OmpUsageLimit["window"], now: number, exhausted: boolean, short = false): string | null {
	const at = window?.resetsAt;
	if (!at || at <= now) return null;
	const time = formatCountdownCompact(at - now, short);
	// Chinese suffixes normally join the duration directly; separate compact Latin units.
	const countdown = { time: short && useLanguageStore.getState().locale === "zh-CN" ? `${time} ` : time };
	const verb = window?.resetLabel?.trim();
	if (window?.id === "retry-after") return tNow("quota.helpers.retryAfter", countdown);
	if (!verb) return tNow(exhausted ? "quota.helpers.exhaustedResetCountdown" : "quota.helpers.resetsAfter", countdown);
	switch (verb.toLowerCase()) {
		case "reset": case "resets":
			return tNow(exhausted ? "quota.helpers.exhaustedResetCountdown" : "quota.helpers.resetsAfter", countdown);
		case "regen": case "regens": case "regenerate": case "regenerates":
			return tNow("quota.helpers.regeneratesAfter", countdown);
		case "tick": case "ticks":
			return tNow("quota.helpers.ticksAfter", countdown);
		default:
			return tNow("quota.helpers.providerEventAfter", { ...countdown, event: verb });
	}
}

type AccountMetadata = OmpUsageProviderReport["metadata"];
export type QuotaAccountIdentity = Pick<OmpUsageAccountWithoutUsage, "email" | "accountId" | "projectId" | "enterpriseUrl" | "orgId" | "orgName" | "type">;

export function quotaAccountIdentity(report: OmpUsageProviderReport): QuotaAccountIdentity {
	const meta = report.metadata;
	// Scope ids can describe a model/organization or another account; use a
	// scope fallback only if every supplied value agrees.
	const scopeIdentity = (key: "accountId" | "projectId" | "orgId") => {
		let value: string | undefined;
		for (const limit of report.limits ?? []) {
			const scoped = limit.scope?.[key];
			if (scoped && value && scoped !== value) return undefined;
			if (scoped) value = scoped;
		}
		return value;
	};
	return {
		email: meta?.email,
		accountId: meta?.accountId ?? scopeIdentity("accountId"),
		projectId: meta?.projectId ?? scopeIdentity("projectId"),
		orgId: meta?.orgId ?? scopeIdentity("orgId"),
		orgName: meta?.orgName,
	};
}

function accountQualifier(
	codex: boolean,
	identity: QuotaAccountIdentity,
	organization: string | undefined,
	group?: { identities: readonly QuotaAccountIdentity[]; index: number },
): string | undefined {
	const namedOrg = organization && tNow("quota.sheet.organizationName", { name: organization });
	const email = identity.email?.trim().toLowerCase();
	if (!email || !group || group.identities.length < 2) return namedOrg;

	const accountScope = (codex ? undefined : identity.orgName?.trim()) || identity.orgId?.trim() || undefined;
	const accountDetail = identity.accountId?.trim() || identity.projectId?.trim();
	let emailMatches = 0;
	let scopeMatches = 0;
	let detailMatches = 0;
	for (const peer of group.identities) {
		if (peer.email?.trim().toLowerCase() !== email) continue;
		emailMatches++;
		const peerScope = (codex ? undefined : peer.orgName?.trim()) || peer.orgId?.trim() || undefined;
		if (peerScope === accountScope) scopeMatches++;
		if ((peer.accountId?.trim() || peer.projectId?.trim()) === accountDetail) detailMatches++;
	}
	if (emailMatches < 2) return namedOrg;

	const id = identity.orgId?.trim();
	const scopeLabel = namedOrg || (id && tNow(codex ? "quota.sheet.workspaceId" : "quota.sheet.organizationId", { id }));
	if (scopeLabel && scopeMatches === 1) return scopeLabel;
	const fallback = accountDetail && detailMatches === 1 && accountDetail !== id
		? accountDetail
		: tNow("quota.sheet.numberedAccount", { number: group.index + 1 });
	return scopeLabel ? `${scopeLabel} · ${fallback}` : fallback;
}

/** Codex `orgName` is its login-time plan; only `orgId` identifies a workspace. */
export function quotaAccountDetails(
	provider: string,
	identity: QuotaAccountIdentity,
	meta?: AccountMetadata,
	group?: { identities: readonly QuotaAccountIdentity[]; index: number },
) {
	const { email, accountId, projectId, enterpriseUrl, orgId, orgName, type } = identity;
	const codex = provider === "openai-codex";
	const reportedOrgName = orgName?.trim();
	const workspace = codex ? orgId?.trim() : undefined;
	const account = accountId?.trim();
	const project = projectId?.trim();
	const label = type === "api_key" ? tNow("quota.sheet.apiKey")
		: email?.trim() || (account !== workspace && account) || (project !== workspace && project) || enterpriseUrl?.trim();
	const observedPlan = meta?.planType?.trim();
	const planType = provider === "opencode-go" && observedPlan === "OpenCode Go" ? undefined : observedPlan;
	const namedPlan = meta?.plan?.trim();
	const plan = meta?.subscriptionPlan?.trim() || (
		provider === "github-copilot" || provider === "umans" ? namedPlan || planType
			: provider === "muse-code" ? meta?.tier?.trim() || planType : planType
	) || namedPlan;
	const organization = !codex && reportedOrgName && reportedOrgName.toLowerCase() !== label?.toLowerCase()
		? reportedOrgName : undefined;
	return {
		label,
		plan: plan || (codex ? reportedOrgName : undefined),
		planAtLogin: !plan && codex && Boolean(reportedOrgName),
		qualifier: accountQualifier(codex, identity, organization, group),
	};
}
