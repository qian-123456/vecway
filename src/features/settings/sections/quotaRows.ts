/** Present one provider's usage meters; pool only comparable absolute amounts. */
import type { OmpUsageAccountWithoutUsage, OmpUsageLimit, OmpUsageProviderReport } from "../../../lib/contracts";
import {
	type QuotaAccountIdentity,
	dedupeLimits,
	formatHumanWindowName,
	limitIsExhausted,
	limitUsedPct,
	localizeQuotaLabel,
	quotaAccountDetails,
	quotaAccountIdentity,
	quotaAmounts,
	quotaLimitKey,
	quotaResetText,
	quotaWindowDuration,
} from "./quotaHelpers";
import { tNow } from "../../../stores/language";

export interface QuotaRow {
	key: string;
	label: string;
	usedPct: number | null;
	statusText: string;
	caption: string | null;
	tone: "rose" | "amber" | "neutral";
}

type QuotaMember = { limit: OmpUsageLimit; reportIndex: number; accountId?: string };
type KnownQuotaMember = QuotaMember & { usedPct: number };

function meterScope({ scope, window }: OmpUsageLimit) {
	if (scope?.windowId === "balance" || window?.id === "balance") return "balance";
	if (scope?.projectId) return "project";
	if (scope?.orgId) return "organization";
	// For example, Codex marks plan windows `shared` within each credential's
	// report. It is not evidence that credentials share an allowance.
	if (scope?.shared || scope?.sharedGroup) return "shared";
	return "account";
}

function knownUsage(members: QuotaMember[], reports: OmpUsageProviderReport[]) {
	const sources = new Map<string | number, KnownQuotaMember>();
	for (const member of members) {
		const usedPct = limitUsedPct(member.limit);
		if (usedPct === null || !Number.isFinite(usedPct)) continue;
		const key = member.accountId || member.reportIndex;
		const previous = sources.get(key);
		if (previous && reports[previous.reportIndex].fetchedAt >= reports[member.reportIndex].fetchedAt) continue;
		sources.set(key, { ...member, usedPct });
	}
	return sources;
}

function averageUsage(sources: Iterable<KnownQuotaMember>) {
	let count = 0;
	let usedPct = 0;
	let exhausted = true;
	for (const source of sources) {
		count++;
		usedPct += (source.usedPct - usedPct) / count;
		exhausted &&= limitIsExhausted(source.limit, source.usedPct);
	}
	return { usedPct, exhausted };
}

function poolAmounts(members: QuotaMember[]): OmpUsageLimit["amount"] | null {
	const { unit } = members[0].limit.amount;
	if (!["tokens", "requests", "credits", "usd", "minutes", "bytes"].includes(unit)) return null;
	let used = 0;
	let limit = 0;
	let remaining = 0;
	const accountIds = new Set<string>();
	for (const { limit: { amount }, accountId } of members) {
		if (accountId) {
			if (accountIds.has(accountId)) return null;
			accountIds.add(accountId);
		}
		if (amount.unit !== unit || typeof amount.used !== "number" || !Number.isFinite(amount.used) || amount.used < 0 ||
			typeof amount.limit !== "number" || !Number.isFinite(amount.limit) || amount.limit <= 0) return null;
		used += amount.used;
		limit += amount.limit;
		remaining += amount.remaining ?? Math.max(0, amount.limit - amount.used);
	}
	return { unit, used, limit, remaining };
}

/** Use a plain countdown only when all accounts are known to reset together. */
function nextReset(members: Iterable<QuotaMember>, now: number, exhausted: boolean, synchronized: boolean): string | null {
	let earliest: OmpUsageLimit["window"];
	let earliestAt = Infinity;
	for (const { limit: { window } } of members) {
		const at = window?.resetsAt;
		if (at === undefined || !Number.isFinite(at) || at <= now) {
			synchronized = false;
			continue;
		}
		if (earliest && (at !== earliestAt || window?.resetLabel !== earliest.resetLabel)) synchronized = false;
		if (at < earliestAt) {
			earliest = window;
			earliestAt = at;
		}
	}
	const text = quotaResetText(earliest, now, exhausted);
	return text && !synchronized ? tNow("quota.sheet.nextAccountEvent", { text }) : text;
}

export function buildQuotaRows(
	reports: OmpUsageProviderReport[],
	now: number,
	unmetered: OmpUsageAccountWithoutUsage[] = [],
): QuotaRow[] {
	const totalAccounts = reports.length + unmetered.length;
	let identities: QuotaAccountIdentity[] | undefined;
	const sourceLabel = (index: number) => {
		identities ??= [...reports.map(quotaAccountIdentity), ...unmetered];
		const { provider, metadata } = reports[index];
		const identity = quotaAccountDetails(provider, identities[index], metadata, { identities, index });
		const label = identity.label || tNow("quota.sheet.numberedAccount", { number: index + 1 });
		return identity.qualifier ? `${label} · ${identity.qualifier}` : label;
	};
	const groups = new Map<string, { duration: number | undefined; members: QuotaMember[] }>();
	for (const [reportIndex, r] of reports.entries()) {
		for (const limit of dedupeLimits(r.limits ?? [])) {
			const meter = quotaLimitKey(limit);
			const retry = limit.window?.id === "retry-after";
			const key = retry
				? JSON.stringify(["retry-after", reportIndex, meter])
				: JSON.stringify([meterScope(limit), meter]);
			const member = { limit, reportIndex, accountId: limit.scope?.accountId ?? r.metadata?.accountId };
			const group = groups.get(key);
			if (group) group.members.push(member);
			else groups.set(key, { duration: retry ? undefined : quotaWindowDuration(limit), members: [member] });
		}
	}

	const entries = Array.from(groups.entries()).sort(([, a], [, b]) =>
		(a.duration ?? Number.MAX_VALUE) - (b.duration ?? Number.MAX_VALUE));
	const labelCount = new Map<string, number>();
	for (const [, { members }] of entries) {
		const l = members[0].limit.label;
		labelCount.set(l, (labelCount.get(l) ?? 0) + 1);
	}

	return entries.map(([key, { members }]) => {
		const first = members[0].limit;
		const n = members.length;
		const scope = meterScope(first);
		const retry = first.window?.id === "retry-after";
		const amounts = n > 1 && scope === "account" ? poolAmounts(members) : null;
		const sources = n > 1 && !amounts && scope !== "balance" ? knownUsage(members, reports) : null;
		const average = sources && sources.size > 1 ? averageUsage(sources.values()) : null;
		const single = n === 1 ? members[0] : sources?.size === 1 ? sources.values().next().value : undefined;
		const display = single ? quotaAmounts(single.limit)
			: amounts ? quotaAmounts({ ...first, amount: amounts })
			: average ? quotaAmounts({ ...first, amount: { unit: "percent", used: average.usedPct } })
			: null;
		const usedPct = display?.usedPct ?? null;
		const exhausted = single ? limitIsExhausted(single.limit, usedPct)
			: amounts ? members.every(({ limit }) => limitIsExhausted(limit, limitUsedPct(limit)))
			: Boolean(average?.exhausted && sources?.size === totalAccounts);
		const warning = (usedPct !== null && usedPct >= 80) || single?.limit.status === "warning";
		const resetText = single ? quotaResetText(single.limit.window, now, exhausted)
			: amounts ? nextReset(members, now, exhausted, n === totalAccounts)
			: sources && average ? nextReset(sources.values(), now, exhausted, sources.size === totalAccounts)
			: null;

		// Identical labels (e.g. "Gemini" 5h vs weekly) need the window to be told apart.
		const windowId = first.scope?.windowId ?? first.window?.id;
		const label =
			!retry && (labelCount.get(first.label) ?? 0) > 1 && windowId
				? `${localizeQuotaLabel(first.label)} · ${formatHumanWindowName(windowId)}`
				: localizeQuotaLabel(first.label);

		const caption = [
			display?.remainingText,
			resetText,
			amounts ? tNow("quota.sheet.accountTotalCaption", { count: n }) : null,
			sources && average ? tNow("quota.sheet.accountAverageCaption", { count: sources.size }) : null,
			scope === "balance" && totalAccounts > 1 ? tNow("quota.dashboard.prepaidBalance") : null,
			single && totalAccounts > 1 ? sourceLabel(single.reportIndex) : null,
		].filter(Boolean).join(" · ");
		const usage = display?.statusText ??
			(sources || (display && !display.remainingText) ? tNow("quota.sheet.noUsageData") : null);
		const statusText = [
			usage,
			exhausted && !retry ? tNow(single || amounts ? "quota.helpers.exhaustedBadge" : "quota.dashboard.allExhausted") : null,
		].filter(Boolean).join(" · ");

		return {
			key,
			label,
			usedPct,
			statusText,
			caption: caption || null,
			tone: exhausted ? "rose" : warning ? "amber" : "neutral",
		};
	});
}
