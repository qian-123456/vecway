/**
 * Compaction / handoff dividers in the message flow. Live notices are
 * spliced into the transcript as synthetic `compaction` items right after the
 * item that was last when they started, so later turn output simply appends
 * below them. Once the transcript itself carries the persisted compaction
 * entry, the live notice yields to it.
 */
import type { TranscriptItem } from "../../lib/contracts";
import type { FlowNotice } from "../../stores/live";
import { formatTokens } from "./sessionStats";
import { tNow } from "../../stores/language";
import { isCompactionCancellation, rowSlots, type RowWindow } from "./localRows";

/** Transcript item that may stand for a live compaction/handoff notice, or a
 * persisted compaction item enriched with metadata (such as custom
 * instructions or token delta) from its matching FlowNotice. */
export type FlowItem = TranscriptItem & {
	flow?: FlowNotice;
	flowMeta?: FlowNotice;
};

const FLOW_ID_PREFIX = "flow-notice-";

export const isFlowItem = (item: TranscriptItem): item is FlowItem & { flow: FlowNotice } =>
	(item as FlowItem).flow !== undefined;

/** Return the FlowNotice associated with either a synthetic flow item or an enriched persisted compaction item. */
export const flowMetaOf = (item: TranscriptItem): FlowNotice | undefined =>
	(item as FlowItem).flow ?? (item as FlowItem).flowMeta;
/** HH:MM of an epoch-ms / ISO timestamp, "" when unparsable. */
export function clockTime(ts: number | string): string {
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return "";
	return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

const joinParts = (parts: (string | false | undefined)[]): string =>
	parts.filter((p): p is string => typeof p === "string" && p !== "").join(" · ");

/** One-row divider text of a notice: running → done/error. */
export function flowNoticeText(n: FlowNotice): string {
	const handoff = n.kind === "handoff";
	if (n.status === "running") {
		if (handoff) return tNow("chat.flow.generatingHandoff");
		return joinParts([
			tNow("chat.flow.compactingContext"),
			n.tokensBefore !== undefined ? formatTokens(n.tokensBefore) : "",
		]);
	}
	if (n.status === "error") {
		const prefix = handoff
			? tNow("chat.flow.handoffFailed")
			: n.timedOut
				? tNow("chat.flow.compactionTimedOut")
				: tNow("chat.flow.compactionFailed");
		return n.detail ? tNow("chat.flow.failedWithDetail", { prefix, detail: n.detail }) : prefix;
	}
	const time = n.endedAt ? clockTime(n.endedAt) : "";
	if (n.detail) return joinParts([n.detail, time]);
	const tokens =
		n.tokensBefore !== undefined && n.tokensAfter !== undefined
			? `${formatTokens(n.tokensBefore)} → ${formatTokens(n.tokensAfter)}`
			: n.tokensBefore !== undefined
				? tNow("chat.flow.beforeCompaction", { tokens: formatTokens(n.tokensBefore) })
				: "";
	return joinParts([handoff ? tNow("chat.flow.handedOff") : tNow("chat.flow.compacted"), time, tokens]);
}

/** Divider text of a compaction entry loaded from the transcript file. */
export function persistedCompactionText(item: TranscriptItem): string {
	const meta = (item as FlowItem).flowMeta;
	const tokens =
		meta && meta.tokensBefore !== undefined && meta.tokensAfter !== undefined
			? `${formatTokens(meta.tokensBefore)} → ${formatTokens(meta.tokensAfter)}`
			: meta && meta.tokensBefore !== undefined
				? tNow("chat.flow.beforeCompaction", { tokens: formatTokens(meta.tokensBefore) })
				: "";
	return joinParts([tNow("chat.flow.compacted"), clockTime(item.ts), tokens]);
}
function noticeItem(n: FlowNotice): FlowItem {
	return {
		id: `${FLOW_ID_PREFIX}${n.id}`,
		parentId: null,
		ts: new Date(n.startedAt).toISOString(),
		kind: "compaction",
		text: null,
		thinking: null,
		toolCalls: [],
		toolResult: null,
		usage: null,
		model: null,
		stopReason: null,
		hidden: false,
		flow: n,
	};
}

const hasPreservableMeta = (n: FlowNotice): boolean =>
	Boolean(n.instructions?.trim()) ||
	n.tokensBefore !== undefined ||
	n.tokensAfter !== undefined ||
	Boolean(n.modelLabel) ||
	n.elapsedMs !== undefined;

/** A persisted compaction owns its position; match once, within the operation's
 * lifetime, so a later unrelated compaction never inherits older instructions. */
export function withFlowNotices(
	items: TranscriptItem[],
	notices: readonly FlowNotice[],
	window?: RowWindow,
): TranscriptItem[] {
	if (notices.length === 0) return items;
	const slots = rowSlots(items, window);
	const persisted: { idx: number; ts: number }[] = [];
	items.forEach((it, idx) => {
		if (it.kind === "compaction" && !isFlowItem(it)) persisted.push({ idx, ts: Date.parse(it.ts) });
	});
	let enriched: FlowItem[] | undefined;
	const seen = new Set<string>();
	for (const n of [...notices].sort((a, b) => a.startedAt - b.startedAt)) {
		if (n.kind === "compaction" && (n.status === "running" ||
			(n.status === "error" && isCompactionCancellation(n.detail)))) continue;
		const key = `${n.kind}:${n.startedAt}:${n.endedAt}:${n.status}:${n.anchorId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (n.kind === "compaction" && n.status !== "error" && !n.detail) {
			const end = n.endedAt ?? n.startedAt + (n.elapsedMs ?? 900_000);
			const anchor = n.anchorId === null ? undefined : slots.anchors.get(n.anchorId);
			let match = -1;
			let distance = Infinity;
			for (let i = 0; i < persisted.length; i++) {
				const { idx, ts } = persisted[i];
				if (anchor !== undefined && idx <= anchor) continue;
				if (ts < n.startedAt - 5_000 || ts > end + 5_000) continue;
				const delta = Math.abs(ts - (n.endedAt ?? n.startedAt));
				if (delta < distance) {
					match = i;
					distance = delta;
				}
			}
			if (match !== -1) {
				const [{ idx }] = persisted.splice(match, 1);
				if (hasPreservableMeta(n)) {
					enriched ??= items.slice();
					enriched[idx] = { ...items[idx], flowMeta: n };
				}
				continue;
			}
		}
		const idx = slots.slot(n.startedAt, n.anchorId);
		if (idx !== undefined) slots.add(idx, n.startedAt, noticeItem(n));
	}
	return slots.merge(enriched);
}
