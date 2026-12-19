import type { ReadingPosition } from "../../stores/readingPosition";
import { answerPartAnchorId, collectTextSegments, segmentRange } from "./annotationAnchor";
import type { HistoryRow } from "./turnGrouping";
import { captureReadingAnchor, type ReadingAnchor } from "./useScrollRetention";

/** The surrounding characters are used only during a live-to-history transition. */
export type Bookmark = { position: ReadingPosition; anchor?: ReadingAnchor; context?: string; inset?: number };

export function captureBookmark(el: HTMLDivElement): Bookmark {
	const position: ReadingPosition = {
		atBottom: false,
		distanceFromBottom: Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight),
	};
	const anchor = captureReadingAnchor(el, true);
	if (!anchor) return { position };
	const element = anchor.node instanceof Element ? anchor.node : anchor.node.parentElement;
	const row = element?.closest<HTMLElement>("[data-row-key]");
	const message = element?.closest<HTMLElement>("[id^='msg-']");
	const root = message ?? row;
	if (!root) return { position };
	const liveAnswer = message?.id === "msg-live-answer";
	position.anchorItemId = message?.dataset.messageItemId ?? message?.dataset.annotationTurnId ??
		row?.dataset.turnId?.replace(/^turn-/, "") ?? null;
	const text = anchor.identity;
	position.point = {
		rowKey: row?.dataset.rowKey ?? null,
		messageId: message?.id ?? null,
		top: root.getBoundingClientRect().top - el.getBoundingClientRect().top,
		start: text?.start,
		end: text?.end,
		dy: anchor.dy,
	};
	return liveAnswer && text
		? { position, anchor, context: text.context, inset: text.start - text.contextStart }
		: { position, anchor };
}

/** Resolve the actual slice, not the first mounted row sharing the same turn id. */
export function resolveBookmark(bookmark: Bookmark, rows: readonly HistoryRow[], indexes: ReadonlyMap<string, number>) {
	const { point, anchorItemId } = bookmark.position;
	if (!point) return;
	if (point.messageId !== "msg-live-answer" || !anchorItemId) {
		let index = point.rowKey ? indexes.get(point.rowKey) : undefined;
		if (index === undefined && point.messageId && anchorItemId) {
			const exact = rows.findIndex(row => row.type === "turn" && row.answerItem?.id === anchorItemId &&
				answerPartAnchorId(anchorItemId, row.answerSliceIndex) === point.messageId);
			if (exact >= 0) index = exact;
		}
		return { index, point };
	}
	// A live answer is a single markdown surface. Its durable representation
	// is split into independently virtualized slices, including on cold reopen.
	let remaining = point.start ?? 0;
	let match: { index: number; point: typeof point } | undefined;
	let bestDistance = Infinity;
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index];
		if (row.type !== "turn" || !row.answerItem || row.turn.userItem?.id !== anchorItemId) continue;
		// Text segments separate adjacent paragraphs with one newline. The
		// splitter leaves Markdown blank lines at the edges of each slice.
		const slice = (row.answerSlice ?? row.answerItem.text ?? "").replace(/^\n+|\n+$/g, "").replace(/\n{2,}/g, "\n");
		let start = Math.max(0, remaining);
		let distance = Infinity;
		if (bookmark.context) {
			for (let at = slice.indexOf(bookmark.context); at >= 0; at = slice.indexOf(bookmark.context, at + 1)) {
				const candidate = at + (bookmark.inset ?? 0);
				if (Math.abs(candidate - remaining) < distance) {
					start = candidate;
					distance = Math.abs(start - remaining);
				}
			}
		}
		if (distance < bestDistance || (bestDistance === Infinity && remaining >= 0)) {
			bestDistance = distance;
			match = { index, point: {
				...point, rowKey: row.id, messageId: answerPartAnchorId(row.answerItem.id, row.answerSliceIndex),
				start, end: start + ((point.end ?? 1) - (point.start ?? 0)), top: row.answerSliceIndex ? 0 : point.top,
			} };
		}
		if (bestDistance === 0) break;
		remaining -= slice.length + 1;
	}
	return match ?? { index: undefined, point };
}

/** Compute a single absolute scroll write after measuring the real mounted content. */
export function bookmarkTop(el: HTMLDivElement, point: NonNullable<ReadingPosition["point"]>, context?: string, inset = 0): number | undefined {
	const root = point.messageId ? el.querySelector<HTMLElement>(`#${CSS.escape(point.messageId)}`)
		: point.rowKey ? el.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(point.rowKey)}"]`) : null;
	if (!root) return;
	const box = root.getBoundingClientRect();
	if (!box.height) return;
	const viewport = el.getBoundingClientRect();
	if (point.start !== undefined && point.end !== undefined) {
		const { text, segments } = collectTextSegments(root);
		const found = context ? text.indexOf(context, Math.max(0, point.start - inset - 128)) : -1;
		const start = found < 0 ? point.start : found + inset;
		const range = segmentRange(segments, start, start + point.end - point.start);
		const char = range?.getClientRects()[0];
		if (char?.height) return el.scrollTop + char.top - viewport.top - viewport.height / 2 - point.dy;
	}
	return el.scrollTop + box.top - viewport.top - point.top;
}
