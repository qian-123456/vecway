import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface HighlightRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

const INLINE_GAP = 12;
const RECT_EPSILON = 0.05;

function rectsEqual(a: readonly HighlightRect[], b: readonly HighlightRect[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (
			Math.abs(a[i].left - b[i].left) > RECT_EPSILON ||
			Math.abs(a[i].top - b[i].top) > RECT_EPSILON ||
			Math.abs(a[i].width - b[i].width) > RECT_EPSILON ||
			Math.abs(a[i].height - b[i].height) > RECT_EPSILON
		) {
			return false;
		}
	}
	return true;
}

function firstNodeAtStart(range: Range, ancestor: Node): Node | null {
	const { startContainer, startOffset } = range;
	if (startContainer.nodeType === Node.TEXT_NODE) return startContainer;
	const child = startContainer.childNodes[startOffset];
	if (child) return child;
	let cur: Node | null = startContainer;
	while (cur && cur !== ancestor) {
		if (cur.nextSibling) return cur.nextSibling;
		cur = cur.parentNode;
	}
	return null;
}

function isPastEnd(node: Node, endContainer: Node, endStopNode: Node | null): boolean {
	if (endStopNode) {
		if (node === endStopNode) return true;
		const pos = endStopNode.compareDocumentPosition(node);
		return (pos & (Node.DOCUMENT_POSITION_CONTAINED_BY | Node.DOCUMENT_POSITION_FOLLOWING)) !== 0;
	}
	if (endContainer.contains(node)) return false;
	return (endContainer.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

/** Merge glyph/padding rectangles into non-overlapping selected visual line segments. */
export function mergeHighlightRects(rects: readonly HighlightRect[]): HighlightRect[] {
	const sorted = rects
		.filter((rect) => rect.width > 0 && rect.height > 0)
		.sort((a, b) => a.top - b.top || a.left - b.left);
	const lines: HighlightRect[][] = [];
	for (const rect of sorted) {
		const line = lines[lines.length - 1];
		const anchor = line?.[0];
		const overlap = anchor
			? Math.min(anchor.top + anchor.height, rect.top + rect.height) - Math.max(anchor.top, rect.top)
			: 0;
		if (anchor && overlap >= Math.min(anchor.height, rect.height) / 2) line.push(rect);
		else lines.push([rect]);
	}
	const out: HighlightRect[] = [];
	for (const line of lines) {
		line.sort((a, b) => a.left - b.left);
		let previous: HighlightRect | undefined;
		for (const rect of line) {
			if (previous && rect.left <= previous.left + previous.width + INLINE_GAP) {
				const right = Math.max(previous.left + previous.width, rect.left + rect.width);
				const bottom = Math.max(previous.top + previous.height, rect.top + rect.height);
				previous.top = Math.min(previous.top, rect.top);
				previous.width = right - previous.left;
				previous.height = bottom - previous.top;
			} else {
				previous = { ...rect };
				out.push(previous);
			}
		}
	}
	return out;
}

/** Element range rects include full-width paragraphs/lists; measure clipped text runs instead. */
export function rangeHighlightRects(
	range: Range,
	root: HTMLElement,
	cachedRootRect?: DOMRect,
): HighlightRect[] {
	const ancestor = range.commonAncestorContainer;
	if (range.collapsed || !root.contains(ancestor)) return [];
	const rootRect = cachedRootRect ?? root.getBoundingClientRect();
	const offsetLeft = root.scrollLeft - rootRect.left;
	const offsetTop = root.scrollTop - rootRect.top;
	const raw: HighlightRect[] = [];
	const textRange = document.createRange();

	const measureText = (text: Text) => {
		const start = range.startContainer === text ? range.startOffset : 0;
		const end = range.endContainer === text ? range.endOffset : text.length;
		if (end <= start) return;
		textRange.setStart(text, start);
		textRange.setEnd(text, end);
		const fragments = textRange.getClientRects();
		if (fragments.length === 0) return;
		const visible: DOMRect[] = [];
		for (let i = 0; i < fragments.length; i++) {
			const r = fragments[i];
			if (r.width > 0 && r.height > 0) visible.push(r);
		}
		if (visible.length === 0) return;
		const parent = text.parentElement;
		const style = parent?.matches("a,code,strong") ? getComputedStyle(parent) : null;
		const leftPadding = start === 0 && style ? Number.parseFloat(style.paddingLeft) || 0 : 0;
		const rightPadding = end === text.length && style ? Number.parseFloat(style.paddingRight) || 0 : 0;
		const fullText = start === 0 && end === text.length;
		for (let index = 0; index < visible.length; index++) {
			const rect = visible[index];
			const left = fullText || index === 0 ? leftPadding : 0;
			const right = fullText || index === visible.length - 1 ? rightPadding : 0;
			raw.push({
				left: rect.left + offsetLeft - left,
				top: rect.top + offsetTop,
				width: rect.width + left + right,
				height: rect.height,
			});
		}
	};

	if (ancestor.nodeType === Node.TEXT_NODE) {
		measureText(ancestor as Text);
		return mergeHighlightRects(raw);
	}

	const startNode = firstNodeAtStart(range, ancestor);
	if (!startNode) return [];

	const walker = document.createTreeWalker(ancestor, NodeFilter.SHOW_TEXT);
	walker.currentNode = startNode;
	const endIsText = range.endContainer.nodeType === Node.TEXT_NODE;
	const endStopNode = endIsText ? null : (range.endContainer.childNodes[range.endOffset] ?? null);

	for (
		let node: Node | null = startNode.nodeType === Node.TEXT_NODE ? startNode : walker.nextNode();
		node;
		node = walker.nextNode()
	) {
		if (!endIsText && isPastEnd(node, range.endContainer, endStopNode)) break;
		const text = node as Text;
		if (range.intersectsNode(text)) {
			measureText(text);
		}
		if (endIsText && text === range.endContainer) break;
	}
	return mergeHighlightRects(raw);
}

export const RangeHighlightOverlay = memo(function RangeHighlightOverlay({
	rootRef,
	ranges,
	tone,
}: {
	rootRef: RefObject<HTMLElement | null>;
	ranges: readonly Range[];
	tone: "native" | "pending" | "saved";
}) {
	const [rects, setRects] = useState<HighlightRect[]>([]);
	const rangesRef = useRef(ranges);
	rangesRef.current = ranges;
	const hasRanges = ranges.length > 0;

	const measure = useCallback(() => {
		const currentRanges = rangesRef.current;
		if (currentRanges.length === 0) {
			setRects((prev) => (prev.length === 0 ? prev : []));
			return;
		}
		const root = rootRef.current;
		if (!root) {
			setRects((prev) => (prev.length === 0 ? prev : []));
			return;
		}
		const rootRect = root.getBoundingClientRect();
		const next: HighlightRect[] = [];
		for (const range of currentRanges) {
			const part = rangeHighlightRects(range, root, rootRect);
			for (let i = 0; i < part.length; i++) next.push(part[i]);
		}
		setRects((prev) => (rectsEqual(prev, next) ? prev : next));
	}, [rootRef]);

	// Re-measure synchronously when the range set changes (no observer teardown).
	useLayoutEffect(() => {
		measure();
	}, [measure, ranges]);

	// Attach ResizeObserver + rAF-coalesced scroll listener only while ranges exist.
	useEffect(() => {
		if (!hasRanges) return;
		const root = rootRef.current;
		if (!root) return;
		let raf = 0;
		const schedule = () => {
			if (raf) return;
			raf = requestAnimationFrame(() => {
				raf = 0;
				measure();
			});
		};
		const resize = new ResizeObserver(schedule);
		resize.observe(root);
		root.addEventListener("scroll", schedule, { passive: true });
		return () => {
			if (raf) cancelAnimationFrame(raf);
			resize.disconnect();
			root.removeEventListener("scroll", schedule);
		};
	}, [rootRef, hasRanges, measure]);

	if (rects.length === 0) return null;
	const backgroundColor =
		tone === "native"
			? "rgba(56, 189, 248, 0.32)"
			: tone === "pending"
				? "rgba(56, 189, 248, 0.32)"
				: "rgba(251, 191, 36, 0.3)";
	return (
		<div
			aria-hidden
			data-annotation-overlay={tone}
			className="pointer-events-none absolute inset-0 z-0"
		>
			{rects.map((rect, index) => (
				<span
					key={`${tone}-${index}`}
					style={{
						position: "absolute",
						left: rect.left,
						top: rect.top,
						width: rect.width,
						height: rect.height,
						backgroundColor,
					}}
				/>
			))}
		</div>
	);
});
