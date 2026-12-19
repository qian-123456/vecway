// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../../lib/contracts";
import { readingPosition, saveReadingPosition } from "../../stores/readingPosition";
import { answerPartAnchorId, collectTextSegments } from "./annotationAnchor";
import { buildHistoryRows } from "./historyRows";
import { bookmarkTop, captureBookmark, resolveBookmark } from "./readingBookmark";
import type { HistoryTurnRow, TurnBlock } from "./turnGrouping";


interface Fixture {
	paragraphs: string[];
	rows: HistoryTurnRow[];
	target: HistoryTurnRow;
	paragraph: string;
	answer: TranscriptItem;
}

const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const item = (id: string, kind: TranscriptItem["kind"], text: string): TranscriptItem => ({
	id, kind, text, parentId: null, ts: "2026-01-01T00:00:00Z", thinking: null,
	toolCalls: [], toolResult: null, usage: null, model: null, stopReason: null, hidden: false,
});

function fixture(id = "u1"): Fixture {
	const paragraphs = Array.from({ length: 60 }, (_, i) =>
		`Paragraph ${String(i).padStart(2, "0")} contains a distinct reading location. ${"Long reply content for wrapping. ".repeat(10)}`);
	const answer = item(`${id}-answer`, "assistant", paragraphs.join("\n\n"));
	const user = item(id, "user", "Please explain in detail");
	const turn: TurnBlock = {
		type: "turn", id: `turn-${id}`, userItem: user, answerItem: answer,
		intermediateSteps: [], allItemIds: [user.id, answer.id], stepCount: 0,
	};
	const rows = buildHistoryRows([turn]).filter((row): row is HistoryTurnRow => row.type === "turn");
	const target = rows[Math.floor(rows.length / 2)];
	const paragraph = target.answerSlice!.trim().split(/\n\n+/)[0];
	return { paragraphs, rows, target, paragraph, answer };
}

function scroller() {
	const el = document.createElement("div");
	document.body.append(el);
	el.scrollTop = 900;
	Object.defineProperties(el, {
		scrollHeight: { configurable: true, value: 4000 },
		clientHeight: { configurable: true, value: 600 },
	});
	el.getBoundingClientRect = () => new DOMRect(0, 100, 800, 600);
	return el;
}

function surface(el: HTMLDivElement, id: string, rowKey: string, turnId: string, paragraphs: string[]) {
	const row = document.createElement("div");
	row.dataset.rowKey = rowKey;
	row.dataset.turnId = turnId;
	const message = document.createElement("article");
	message.id = id;
	message.getBoundingClientRect = () => new DOMRect(0, 150, 800, 1200);
	for (const text of paragraphs) {
		const p = document.createElement("p");
		p.textContent = text;
		message.append(p);
	}
	row.append(message);
	el.replaceChildren(row);
	return message;
}

function textNode(root: Element, paragraph: string): Text {
	return Array.from(root.querySelectorAll("p")).find((p) => p.textContent === paragraph)!.firstChild as Text;
}

// Give each range a deterministic visual position without replacing text selection logic.
function measureText(node: Text, offset: number, documentY: () => number, el: HTMLDivElement) {
	Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: function (this: Range) {
		const top = this.startContainer === node && this.startOffset === offset
			? documentY() - el.scrollTop : 40;
		return [new DOMRect(0, top, 8, 18)] as unknown as DOMRectList;
	} });
}

function captureLive(f: Fixture, el: HTMLDivElement) {
	const root = surface(el, "msg-live-answer", "live-row", "turn-u1", f.paragraphs);
	const node = textNode(root, f.paragraph);
	const offset = 28;
	const caret = document.createRange();
	caret.setStart(node, offset);
	caret.collapse(true);
	Object.defineProperty(document, "caretRangeFromPoint", { configurable: true, value: () => caret });
	measureText(node, offset, () => 1304, el);
	return captureBookmark(el);
}

beforeEach(() => vi.stubGlobal("CSS", { ...globalThis.CSS, escape: (value: string) => value }));
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	if (rangeRects) Object.defineProperty(Range.prototype, "getClientRects", rangeRects);
	else Reflect.deleteProperty(Range.prototype, "getClientRects");
	Reflect.deleteProperty(document, "caretRangeFromPoint");
	document.body.replaceChildren();
	saveReadingPosition("reading-bookmark-test", null);
});

describe("reading bookmarks across virtualized answer slices", () => {
	it("captures a detached reader in the middle of a streamed reply and resolves the corresponding history slice", () => {
		const f = fixture();
		expect(f.rows.length).toBeGreaterThan(3);
		const el = scroller();
		const bookmark = captureLive(f, el);
		expect(bookmark.position).toMatchObject({ atBottom: false, distanceFromBottom: 2500, anchorItemId: "u1" });
		expect(bookmark.context).toContain(f.paragraph.slice(20, 36));
		const indexes = new Map(f.rows.map((row, i) => [row.id, i]));
		const resolved = resolveBookmark(bookmark, f.rows, indexes)!;
		expect(resolved.index).toBe(f.rows.indexOf(f.target));
		expect(resolved.point.rowKey).toBe(f.target.id);
		expect(resolved.point.messageId).toBe(answerPartAnchorId(f.answer.id, f.target.answerSliceIndex));
		expect(f.target.answerSlice!.slice(resolved.point.start!, resolved.point.end)).toBe(f.paragraph[28]);
	});

	it("does not choose the first row of the same turn or another turn with similar content", () => {
		const f = fixture();
		const other = fixture("other");
		const rows = [...other.rows, ...f.rows];
		const indexes = new Map(rows.map((row, i) => [row.id, i]));
		const bookmark = captureLive(f, scroller());
		const resolved = resolveBookmark(bookmark, rows, indexes)!;
		expect(resolved.index).toBe(rows.indexOf(f.target));
		expect(resolved.point.rowKey).not.toBe(f.rows[0].id);
		expect(resolved.point.messageId).toBe(answerPartAnchorId(f.answer.id, f.target.answerSliceIndex));
	});

	it("cold-restores a saved live position without transient quoted context", () => {
		const f = fixture();
		const bookmark = captureLive(f, scroller());
		saveReadingPosition("reading-bookmark-test", { ...bookmark.position, savedAt: Date.now() });
		const restored = readingPosition("reading-bookmark-test")!;
		expect(JSON.stringify(restored)).not.toContain(bookmark.context!);
		const resolved = resolveBookmark({ position: restored }, f.rows, new Map(f.rows.map((row, i) => [row.id, i])))!;
		expect(resolved.index).toBe(f.rows.indexOf(f.target));
		const el = scroller();
		const root = surface(el, resolved.point.messageId!, f.target.id, "turn-u1", f.target.answerSlice!.trim().split(/\n\n+/));
		const { text } = collectTextSegments(root);
		expect(text.slice(resolved.point.start! - 12, resolved.point.start! + 13)).toBe(f.paragraph.slice(16, 41));
	});

	it("keeps the same character at its relative viewport position after slice layout changes", () => {
		const f = fixture();
		const el = scroller();
		const bookmark = captureLive(f, el);
		const resolved = resolveBookmark(bookmark, f.rows, new Map(f.rows.map((row, i) => [row.id, i])))!;
		const root = surface(el, resolved.point.messageId!, f.target.id, "turn-u1", f.target.answerSlice!.trim().split(/\n\n+/));
		const node = textNode(root, f.paragraph);
		vi.restoreAllMocks();
		let documentY = 1654;
		measureText(node, 28, () => documentY, el);
		const top = bookmarkTop(el, resolved.point, bookmark.context, bookmark.inset);
		expect(top).toBe(1250);
		el.scrollTop = top!;
		expect(documentY - el.scrollTop - 400).toBe(bookmark.position.point!.dy);
		documentY += 120;
		const reflowed = bookmarkTop(el, resolved.point, bookmark.context, bookmark.inset);
		expect(reflowed).toBe(1370);
		el.scrollTop = reflowed!;
		expect(documentY - el.scrollTop - 400).toBe(bookmark.position.point!.dy);
	});
});
