/**
 * Normalized quota contracts and display helpers for mobile /quota page.
 */

import type { ResetStock } from "../../../src/lib/quotaResets";

export interface QuotaLimit {
	name: string;
	used?: number;
	total?: number;
	remaining?: number;
	usedFraction?: number;
	remainingFraction?: number;
	unit?: string;
	resetAt?: number;
	resetLabel?: string;
	status?: string;
	balance?: boolean;
}

export interface QuotaAccount {
	id: string;
	credentialId?: number;
	credentialIds?: number[];
	accountId?: string;
	email?: string | null;
	plan?: string | null;
	accountLabel?: string;
	orgName?: string;
	orgId?: string;
	planEnd?: number;
	projectId?: string;
	overageBalanceUsd?: number;
	fetchedAt?: number;
	usageAuthRejected?: number;
	resetCredits?: ResetStock;
	resetOutcomeUnknown?: boolean;
	limits: QuotaLimit[];
}

export interface QuotaProvider {
	id: string;
	name: string;
	accounts: QuotaAccount[];
}

export interface QuotaResponse {
	providers: QuotaProvider[];
	updatedAt?: number;
}

export interface ProviderBrandStyle {
	name: string;
	badge?: string;
}

const ANTIGRAVITY_BRAND: ProviderBrandStyle = { name: "Google Antigravity" };

export const KNOWN_BRANDS: Record<string, ProviderBrandStyle> = {
	anthropic: { name: "Anthropic Claude" },
	"openai-codex": { name: "Codex" },
	openai: { name: "OpenAI / ChatGPT" },
	"google-antigravity": ANTIGRAVITY_BRAND,
	"antigravity-cli": ANTIGRAVITY_BRAND,
	google: { name: "Google Gemini" },
	zai: { name: "Z.AI" },
	"zai-coding-plan": { name: "Z.AI Coding Plan" },
	codegeex: { name: "CodeGeeX (智谱)" },
	"zhipu-coding-plan": { name: "智谱 Coding Plan" },
	devin: { name: "Devin AI" },
	"github-copilot": { name: "GitHub Copilot" },
	deepseek: { name: "DeepSeek" },
	moonshot: { name: "Moonshot (Kimi)" },
	stencil: { name: "OMP Pass" },
};

export function resolveBrand(id: string, name?: string): ProviderBrandStyle {
	const lower = id.toLowerCase();
	if (Object.prototype.hasOwnProperty.call(KNOWN_BRANDS, lower)) return KNOWN_BRANDS[lower];
	if (lower.startsWith("antigravity-")) return ANTIGRAVITY_BRAND;
	return { name: name || id };
}

export function formatWindowLabel(name: string): string {
	const lower = name.trim().toLowerCase();
	if (/^(?:5\s*h|5[- ]hours?)(?: (?:rolling|window|limit))*$/.test(lower)) return "5 小时滚动限额";
	if (/^(?:7\s*d|7[- ]days?|weekly)(?: (?:window|limit))*$/.test(lower)) return "7 天周期限额";
	if (/^(?:1\s*d|daily)(?: (?:window|limit))*$/.test(lower)) return "每日限额";
	if (/^(?:30\s*d|monthly)(?: (?:window|limit))*$/.test(lower)) return "每月限额";
	if (lower === "primary") return "主要额度窗口";
	if (lower === "secondary") return "次要额度窗口";
	return name;
}

function measuredPercentage(value: number | undefined, fraction: number | undefined, total: number | undefined) {
	const pct = fraction !== undefined ? fraction * 100
		: value !== undefined && total !== undefined && total > 0
			? (total === 100 ? value : (value / total) * 100)
			: undefined;
	return pct !== undefined && Number.isFinite(pct) ? pct : undefined;
}

export function computePercentage({ used, total, remaining, unit, usedFraction, remainingFraction, balance }: QuotaLimit) {
	const denominator = unit === "percent" ? 100 : balance ? undefined : total;
	const reportedUsedPct = measuredPercentage(used, usedFraction, denominator);
	const remainingPct = measuredPercentage(remaining, remainingFraction, denominator);
	// A known 0–100 share of a quota can be expressed as used; a balance cannot.
	const usedPct = balance ? undefined : reportedUsedPct ?? (
		remainingPct !== undefined && remainingPct >= 0 && remainingPct <= 100 ? 100 - remainingPct : undefined
	);
	// An independently reported remainder may include adjustments and need not be the complement.
	return {
		usedPct,
		remainingPct: usedPct !== undefined && remainingPct !== undefined && Math.abs(usedPct + remainingPct - 100) < 1e-9
			? undefined : remainingPct,
	};
}

const quantityFormatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });
const usdFormatter = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const QUANTITY_UNITS: Record<string, string> = { credits: "积分", requests: "次请求", minutes: "分钟", bytes: "字节" };

export function formatQuotaQuantity(value: number, unit?: string): string {
	if (unit === "usd") return usdFormatter.format(value);
	const suffix = unit === "unknown" ? undefined : (unit && Object.prototype.hasOwnProperty.call(QUANTITY_UNITS, unit) ? QUANTITY_UNITS[unit] : unit);
	return quantityFormatter.format(value) + (suffix ? ` ${suffix}` : "");
}

export function formatQuotaDate(value: number | string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date.toLocaleString() : undefined;
}

export function formatCountdown(resetAt: number | null | undefined, now: number, resetLabel?: string): string | null {
	if (!resetAt) return null;
	const ending = resetLabel === "tick" || resetLabel === "regen" ? "回补"
		: resetLabel === "expires" ? "到期"
			: resetLabel === "retry-after" ? "可再尝试" : "重置";
	const diff = resetAt - now;
	if (diff <= 0) return resetLabel === "expires" ? "到期时间已过" : `预定${ending}时间已过 · 请刷新确认`;
	const seconds = Math.max(1, Math.floor(diff / 1000));
	const days = Math.floor(seconds / 86_400);
	const hours = Math.floor((seconds % 86_400) / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const duration = days ? `${days}d${hours ? ` ${hours}h` : ""}`
		: hours ? `${hours}h${minutes ? ` ${minutes}m` : ""}`
			: minutes ? `${minutes}m` : `${seconds}s`;
	return `${duration} 后${ending}`;
}

export function formatRelativeTime(ts: number | undefined, now: number): string {
	if (!ts) return "";
	const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
	if (diffSec < 60) return "刚刚更新";
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin} 分钟前更新`;
	const diffHour = Math.floor(diffMin / 60);
	if (diffHour < 24) return `${diffHour} 小时前更新`;
	return `${Math.floor(diffHour / 24)} 天前更新`;
}

type JsonObject = Record<string, unknown>;
const record = (value: unknown): JsonObject =>
	value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const records = (value: unknown): JsonObject[] => Array.isArray(value) ? value.map(record) : [];
const text = (value: unknown): string | undefined => typeof value === "string" ? value.trim() || undefined : undefined;
const finite = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const count = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function quotaCredentials(account: JsonObject, metadata: JsonObject, projected: boolean) {
	const ids = new Set<number>();
	let ambiguous = false;
	const add = (value: unknown) => {
		if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) ids.add(value);
		else ambiguous = true;
	};
	for (const source of metadata === account ? [account] : [account, metadata]) {
		if (source.credentialId != null) add(source.credentialId);
		if (source.credentialIds == null) continue;
		if (!Array.isArray(source.credentialIds)) {
			ambiguous = true;
			continue;
		}
		if (source.credentialIds.length > 1) ambiguous = true;
		for (const value of source.credentialIds) add(value);
	}
	// The mobile DTO omits credentialId for ambiguous rows, even when only one valid member remains.
	const credentialId = !ambiguous && ids.size === 1 && (projected ? account.credentialId != null : metadata.credentialId != null)
		? ids.values().next().value : undefined;
	return { credentialId, credentialIds: credentialId === undefined && ids.size > 0 ? [...ids] : undefined };
}

export function quotaOrganization(provider: string, name?: string, id?: string): string | undefined {
	// Codex's orgName is its login-time plan and orgId is a workspace identifier.
	return provider === "openai-codex" ? undefined : name ?? id;
}

function normalizeLimit(limit: JsonObject, reportSignalOnly: boolean): QuotaLimit {
	const amount = limit.amount === undefined ? limit : record(limit.amount);
	const scope = record(limit.scope);
	const window = record(limit.window);
	const signalOnly = reportSignalOnly || window.id === "retry-after" || limit.resetLabel === "retry-after";
	const name = text(limit.label) ?? text(limit.name) ?? text(window.label) ?? text(window.id) ?? text(limit.id) ?? "限额";
	return {
		name,
		used: signalOnly ? undefined : finite(amount.used),
		total: signalOnly ? undefined : finite(amount.total) ?? finite(amount.limit),
		remaining: signalOnly ? undefined : finite(amount.remaining),
		usedFraction: signalOnly ? undefined : finite(amount.usedFraction),
		remainingFraction: signalOnly ? undefined : finite(amount.remainingFraction),
		unit: text(amount.unit),
		resetAt: finite(window.resetsAt) ?? finite(limit.resetAt) ?? finite(limit.resetsAt),
		resetLabel: signalOnly ? "retry-after" : text(window.resetLabel) ?? text(limit.resetLabel),
		status: text(limit.status),
		balance: limit.balance === true || scope.windowId === "balance" || /balance/i.test(name) || /balance/i.test(text(limit.id) ?? ""),
	};
}

function normalizeAccount(account: JsonObject, provider: string, fallbackId: string, source: "projected" | "report" | "connected"): QuotaAccount {
	const metadata = account.metadata === undefined ? account : record(account.metadata);
	const connectedOnly = source === "connected";
	const observedPlan = text(metadata.planType);
	const planType = provider === "opencode-go" && observedPlan === "OpenCode Go" ? undefined : observedPlan;
	const plan = connectedOnly ? undefined : text(metadata.subscriptionPlan) ?? (
		provider === "github-copilot" || provider === "umans" ? text(metadata.plan) ?? planType
			: provider === "muse-code" ? text(metadata.tier) ?? planType : planType
	) ?? text(metadata.plan);
	const reset = record(account.resetCredits);
	const availability = count(reset.availableCount);
	const redeemable = count(reset.redeemableCount);
	const accountId = text(metadata.accountId);
	const signalOnly = metadata.source === "retry-after";
	return {
		id: text(account.id) ?? accountId ?? fallbackId,
		...quotaCredentials(account, metadata, source === "projected"),
		accountId,
		email: text(metadata.email),
		plan,
		accountLabel: text(account.accountLabel) ?? accountId ?? (connectedOnly ? text(account.enterpriseUrl) : undefined),
		orgName: text(metadata.orgName),
		orgId: text(metadata.orgId),
		projectId: text(metadata.projectId),
		planEnd: finite(metadata.planEnd),
		overageBalanceUsd: finite(metadata.overageBalanceUsd),
		fetchedAt: finite(account.fetchedAt),
		usageAuthRejected: finite(account.usageAuthRejected),
		resetCredits: availability === undefined && redeemable === undefined
			? undefined : { availableCount: availability, redeemableCount: redeemable },
		resetOutcomeUnknown: account.resetOutcomeUnknown === true,
		limits: records(account.limits).map((limit) => normalizeLimit(limit, signalOnly)),
	};
}

/** Accept both the mobile endpoint and older callers passing raw CLI reports. */
export function normalizeQuotaData(raw: unknown): QuotaResponse {
	const data = record(raw);
	const updatedAt = finite(data.updatedAt) ?? finite(data.generatedAt);
	if (Array.isArray(data.providers)) {
		return {
			providers: records(data.providers).map((p) => {
				const id = text(p.id) ?? text(p.provider) ?? "unknown";
				const name = id === "openai-codex" ? resolveBrand(id).name : text(p.name) ?? resolveBrand(id).name;
				return { id, name, accounts: records(p.accounts).map((a, idx) => normalizeAccount(a, id, `${id}-${idx}`, "projected")) };
			}),
			updatedAt,
		};
	}

	const providers = new Map<string, QuotaProvider>();
	const add = (account: JsonObject, index: number, connectedOnly: boolean) => {
		const id = text(account.provider);
		if (!id) return;
		let provider = providers.get(id);
		if (!provider) {
			provider = { id, name: resolveBrand(id).name, accounts: [] };
			providers.set(id, provider);
		}
		provider.accounts.push(normalizeAccount(account, id, `${connectedOnly ? "connected" : "report"}-${index}`, connectedOnly ? "connected" : "report"));
	};
	records(data.reports).forEach((account, index) => add(account, index, false));
	records(data.accountsWithoutUsage).forEach((account, index) => add(account, index, true));
	return { providers: [...providers.values()], updatedAt };
}

