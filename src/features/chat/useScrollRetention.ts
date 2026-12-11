import { useLayoutEffect, useRef, type RefObject } from "react";
import { collectTextSegments, segmentOffset, segmentRange } from "./annotationAnchor";

type TextIdentity = {
	selector: string;
	start: number;
	end: number;
	context: string;
	contextStart: number;
};

export type ReadingAnchor = {
	node: Text | Element;
	offset: number;
	endOffset?: number;
	/** Distance from the viewport midpoint before reflow. */
	dy: number;
	identity?: TextIdentity;
	row?: { selector: string; dy: number };
};

type CaretDocument = Document & {
	caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
	caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

// The desktop webview supports grapheme segmentation, though our TS lib predates it.
const { Segmenter } = Intl as typeof Intl & {
	Segmenter?: new () => { segment(text: string): { containing(index: number): { index: number; segment: string } | undefined } };
};
const graphemeSegmenter = Segmenter ? new Segmenter() : null;

function textRange(text: Text, offset: number, endOffset?: number): Range | null {
	if (text.length === 0) return null;
	const index = Math.max(0, Math.min(offset, text.length - 1));
	const grapheme = endOffset === undefined ? graphemeSegmenter?.segment(text.data).containing(index) : undefined;
	const start = grapheme?.index ?? index;
	const range = text.ownerDocument.createRange();
	range.setStart(text, start);
	range.setEnd(text, Math.min(text.length, Math.max(start + 1, endOffset ?? start + (grapheme?.segment.length ?? 1))));
	return range;
}

function stableSelector(element: Element | null): string | null {
	if (element?.id) return `#${CSS.escape(element.id)}`;
	const key = element?.getAttribute("data-row-key");
	return key ? `[data-row-key="${CSS.escape(key)}"]` : null;
}

function closestReadingRoot(element: Element | null): Element | null {
	return element?.closest("[id^='msg-'], [data-row-key]") ?? null;
}

export function captureReadingAnchor(scroller: HTMLDivElement, stable = false): ReadingAnchor | null {
	const rect = scroller.getBoundingClientRect();
	const x = rect.left + rect.width / 2;
	const y = rect.top + rect.height / 2;
	const doc = scroller.ownerDocument as CaretDocument;
	const at = (left: number, top: number) => {
		const caret = doc.caretPositionFromPoint?.(left, top);
		const fallback = caret ? null : doc.caretRangeFromPoint?.(left, top);
		const node = caret?.offsetNode ?? fallback?.startContainer;
		const offset = caret?.offset ?? fallback?.startOffset ?? 0;
		if (node?.nodeType !== Node.TEXT_NODE || !scroller.contains(node)) return null;
		const range = textRange(node as Text, offset);
		const box = range?.getClientRects()[0];
		if (!range || !box) return null;
		if (stable && (box.bottom <= rect.top || box.top >= rect.bottom || !box.height)) return null;
		return { node: node as Text, range, box };
	};

	let text = at(x, y);
	if (stable && (!text || y < text.box.top || y > text.box.bottom)) {
		// The center can fall in a paragraph gap, on the trace, or beside a user bubble.
		for (const offsetY of [0, -16, 16, -36, 36, -72, 72]) {
			const probeY = y + offsetY;
			if (probeY <= rect.top || probeY >= rect.bottom) continue;
			for (const ratio of [0.5, 0.3, 0.7]) {
				const nearby = at(rect.left + rect.width * ratio, probeY);
				if (!nearby) continue;
				const distance = (box: DOMRect) => Math.max(0, box.top - y, y - box.bottom);
				if (!text || distance(nearby.box) < distance(text.box)) text = nearby;
			}
			if (text && text.box.top <= y && text.box.bottom >= y) break;
		}
	}
	const elementAtCenter = () => {
		const element = doc.elementFromPoint?.(x, y);
		return element && element !== scroller && scroller.contains(element) ? element : null;
	};
	if (!text) {
		const hit = elementAtCenter();
		const element = stable
			? closestReadingRoot(hit) ?? Array.from(scroller.querySelectorAll("[data-row-key]")).find((row) => {
				const bounds = row.getBoundingClientRect();
				return bounds.height > 0 && bounds.bottom > y && bounds.top < rect.bottom;
			})
			: hit;
		if (!element) return null;
		const dy = element.getBoundingClientRect().top - y;
		const selector = stableSelector(element);
		return { node: element, offset: 0, dy, row: selector ? { selector, dy } : undefined };
	}

	const { node, range, box } = text;
	const anchor: ReadingAnchor = {
		node,
		offset: range.startOffset,
		endOffset: range.endOffset,
		dy: box.top - y,
	};
	if (!stable) return anchor;
	const root = closestReadingRoot(node.parentElement);
	const selector = stableSelector(root);
	if (root && selector) {
		const { text: contents, segments } = collectTextSegments(root);
		const start = segmentOffset(segments, node, range.startOffset);
		const end = segmentOffset(segments, node, range.endOffset);
		if (start !== null && end !== null) {
			const contextStart = Math.max(0, start - 12);
			anchor.identity = { selector, start, end, contextStart, context: contents.slice(contextStart, end + 12) };
		}
		anchor.row = { selector, dy: root.getBoundingClientRect().top - y };
	}
	return anchor;
}

export function restoreReadingAnchor(scroller: HTMLDivElement, anchor: ReadingAnchor): boolean {
	const rect = scroller.getBoundingClientRect();
	const midpoint = rect.top + rect.height / 2;
	let top: number | undefined;
	let dy = anchor.dy;
	if (scroller.contains(anchor.node)) {
		top = anchor.node.nodeType === Node.TEXT_NODE
			? textRange(anchor.node as Text, anchor.offset, anchor.endOffset)?.getClientRects()[0]?.top
			: (anchor.node as Element).getBoundingClientRect().top;
	}
	if (top === undefined && anchor.identity) {
		const { selector, start, end, contextStart, context } = anchor.identity;
		const root = scroller.querySelector(selector);
		if (root) {
			const { text, segments } = collectTextSegments(root);
			if (text.slice(contextStart, contextStart + context.length) === context) {
				top = segmentRange(segments, start, end)?.getClientRects()[0]?.top;
			}
		}
	}
	if (top === undefined && anchor.row) {
		top = scroller.querySelector(anchor.row.selector)?.getBoundingClientRect().top;
		dy = anchor.row.dy;
	}
	if (top === undefined) return false;
	const delta = top - midpoint - dy;
	if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
	return true;
}

/** Preserve the character being read, not the message top or scroll percentage. */
export function useScrollRetention(
	scrollRef: RefObject<HTMLDivElement | null>,
	sessionId: string,
	shouldPreserve: () => boolean,
): void {
	const preserveRef = useRef(shouldPreserve);
	preserveRef.current = shouldPreserve;
	useLayoutEffect(() => {
		const scroller = scrollRef.current;
		if (!scroller) return;
		let width = scroller.clientWidth;
		let height = scroller.clientHeight;
		let anchor: ReadingAnchor | null = null;
		let settlingFrame = 0;

		const capture = () => {
			if (!preserveRef.current()) {
				anchor = null;
				return;
			}
			// A resize-triggered scroll is not a new reading position. Keep the
			// pre-reflow character until ResizeObserver has restored it.
			if (settlingFrame || scroller.clientWidth !== width || scroller.clientHeight !== height) return;
			anchor = captureReadingAnchor(scroller);
		};
		const restore = () => {
			if (anchor && preserveRef.current()) restoreReadingAnchor(scroller, anchor);
		};
		const observer = new ResizeObserver(() => {
			const nextWidth = scroller.clientWidth;
			const nextHeight = scroller.clientHeight;
			if (nextWidth === width && nextHeight === height) return;
			width = nextWidth;
			height = nextHeight;
			restore();
			cancelAnimationFrame(settlingFrame);
			// Virtualized rows can measure in the next frame; reapply the same
			// character anchor after that compensation, then resume normal capture.
			settlingFrame = requestAnimationFrame(() => {
				restore();
				settlingFrame = 0;
				capture();
			});
		});
		const onInput = () => {
			cancelAnimationFrame(settlingFrame);
			settlingFrame = 0;
			capture();
		};
		capture();
		observer.observe(scroller);
		scroller.addEventListener("scroll", capture, { passive: true });
		window.addEventListener("pointerdown", onInput, true);
		window.addEventListener("keydown", onInput, true);
		scroller.addEventListener("wheel", onInput, { passive: true });
		scroller.addEventListener("touchstart", onInput, { passive: true });
		return () => {
			observer.disconnect();
			cancelAnimationFrame(settlingFrame);
			scroller.removeEventListener("scroll", capture);
			window.removeEventListener("pointerdown", onInput, true);
			window.removeEventListener("keydown", onInput, true);
			scroller.removeEventListener("wheel", onInput);
			scroller.removeEventListener("touchstart", onInput);
		};
	}, [scrollRef, sessionId]);
}
