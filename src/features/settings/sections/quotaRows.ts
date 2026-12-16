/**
 * Turns the raw per-account `omp usage` limits of one provider into uniform
 * display rows. Every provider, single or pooled, goes through the same path so
 * rows always read "label · 已用 N% · reset caption".
 */
import type { OmpUsageLimit, OmpUsageProviderReport } from "../../../lib/contracts";
import { limitUsedPct } from "./QuotaAccountSheet";
import { dedupeLimits, formatHumanWindowName, formatLimitStatus, limitIsExhausted, localizeQuotaLabel, quotaLimitKey, quotaWindowDuration } from "./quotaHelpers";
import { tNow } from "../../../stores/language";

export interface QuotaRow {
	key: string;
	label: string;
	usedPct: number;
	/** Right-aligned value: "已用 49.0%" or "已用 120 / 2500". */
	statusText: string;
	/** Muted line under the bar: reset countdown and account count. */
	caption: string | null;
	tone: "rose" | "amber" | "neutral";
	title: string;
}

/** Earliest still-future reset among the limits, else null. */
function earliestReset(limits: OmpUsageLimit[], now: number): number | null {
	let best: number | null = null;
	for (const l of limits) {
		const at = l.window?.resetsAt;
		if (at && at > now && (best === null || at < best)) best = at;
	}
	return best;
}

export function buildQuotaRows(reports: OmpUsageProviderReport[], now: number): QuotaRow[] {
	const groups = new Map<string, { duration: number | undefined; members: OmpUsageLimit[] }>();
	for (const r of reports) {
		for (const lim of dedupeLimits(r.limits ?? [])) {
			const key = quotaLimitKey(lim);
			const group = groups.get(key);
			if (group) group.members.push(lim);
			else groups.set(key, { duration: quotaWindowDuration(lim), members: [lim] });
		}
	}

	const entries = Array.from(groups.entries()).sort(([, a], [, b]) =>
		(a.duration ?? Number.MAX_VALUE) - (b.duration ?? Number.MAX_VALUE));
	const labelCount = new Map<string, number>();
	for (const [, { members }] of entries) {
		const l = members[0].label;
		labelCount.set(l, (labelCount.get(l) ?? 0) + 1);
	}

	return entries.map(([key, { members }]) => {
		const first = members[0];
		const n = members.length;
		const absolute = first.amount.unit !== "percent" && members.every(
			(m) => m.amount.unit === first.amount.unit && (m.amount.limit ?? 0) > 0,
		);
		let usedPct: number;
		let usedText: string | null = null;
		let totalPct = 0;
		let exhausted = true;
		for (const member of members) {
			const pct = limitUsedPct(member);
			totalPct += pct;
			exhausted &&= limitIsExhausted(member, pct);
		}
		if (!absolute) {
			usedPct = totalPct / n;
		} else {
			const used = members.reduce((s, m) => s + (m.amount.used ?? 0), 0);
			const limit = members.reduce((s, m) => s + (m.amount.limit ?? 0), 0);
			usedPct = limit > 0 ? Math.min(100, (used / limit) * 100) : 0;
			usedText = tNow("quota.helpers.usedRatio", {
				used: used.toFixed(Number.isInteger(used) ? 0 : 1),
				limit: limit.toFixed(Number.isInteger(limit) ? 0 : 1),
			});
		}
		const resetsAt = earliestReset(members, now);
		const status = formatLimitStatus(usedPct, resetsAt, now, exhausted);

		// Identical labels (e.g. "Gemini" 5h vs weekly) need the window to be told apart.
		const windowId = first.scope?.windowId ?? first.window?.id;
		const label =
			(labelCount.get(first.label) ?? 0) > 1 && windowId
				? `${localizeQuotaLabel(first.label)} · ${formatHumanWindowName(windowId)}`
				: localizeQuotaLabel(first.label);

		const accountCaption = n > 1
			? tNow(absolute ? "quota.sheet.accountTotalCaption" : "quota.sheet.accountAverageCaption", { count: n })
			: reports.length > 1 ? tNow("quota.sheet.singleAccountCaption") : null;
		const caption = [status.resetText, accountCaption].filter(Boolean).join(" · ");
		const accountInfo = n > 1
			? tNow(absolute ? "quota.sheet.accountTotalInfo" : "quota.sheet.accountAverageInfo", { count: n })
			: "";
		const reset = status.resetText ? tNow("quota.sheet.resetSuffix", { text: status.resetText }) : "";
		const title = !absolute
			? tNow("quota.sheet.titlePercent", {
					used: usedPct.toFixed(1),
					remaining: (100 - usedPct).toFixed(1),
					accountInfo,
					reset,
				})
			: tNow("quota.sheet.titleNonPercent", {
					usedText: usedText ?? "",
					accountInfo,
					reset,
				});

		return {
			key,
			label,
			usedPct,
			statusText: status.isExhausted || usedText === null ? status.usedText : usedText,
			caption: caption || null,
			tone: status.color,
			title,
		};
	});
}
