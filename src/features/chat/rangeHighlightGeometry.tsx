import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface HighlightRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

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

interface ClipInfo {
	x: boolean;
	y: boolean;
	box: DOMRect | null;
}

function clipTextRect(text: Text, rect: DOMRect, root: HTMLElement, cache: Map<Element, ClipInfo>) {
	let { left, right, top, bottom } = rect;
	for (let el = text.parentElement; el && el !== root; el = el.parentElement) {
		let clip = cache.get(el);
		if (!clip) {
			const { overflowX, overflowY } = getComputedStyle(el);
			const x = overflowX !== "" && overflowX !== "visible";
			const y = overflowY !== "" && overflowY !== "visible";
			clip = { x, y, box: x || y ? el.getBoundingClientRect() : null };
			cache.set(el, clip);
		}
		if (!clip.box) continue;
		if (clip.x) {
			left = Math.max(left, clip.box.left);
			right = Math.min(right, clip.box.right);
		}
		if (clip.y) {
			top = Math.max(top, clip.box.top);
			bottom = Math.min(bottom, clip.box.bottom);
		}
		if (right <= left || bottom <= top) return null;
	}
	if (left === rect.left && top === rect.top && right === rect.right && bottom === rect.bottom) return rect;
	return new DOMRect(left, top, right - left, bottom - top);
}

/** Element range rects include full-width paragraphs/lists; measure clipped text runs instead. */
export function rangeHighlightRects(
	range: Range,
	root: HTMLElement,
	cachedRootRect?: DOMRect,
	clipCache = new Map<Element, ClipInfo>(),
): HighlightRect[] {
	const ancestor = range.commonAncestorContainer;
	if (range.collapsed || !root.contains(ancestor)) return [];
	const rootRect = cachedRootRect ?? root.getBoundingClientRect();
	const offsetLeft = root.scrollLeft - rootRect.left;
	const offsetTop = root.scrollTop - rootRect.top;
	const raw: HighlightRect[] = [];
	const textRange = ancestor.nodeType === Node.TEXT_NODE ? range : document.createRange();

	const measureText = (text: Text) => {
		const start = range.startContainer === text ? range.startOffset : 0;
		const end = range.endContainer === text ? range.endOffset : text.length;
		if (end <= start) return;
		if (textRange !== range) {
			textRange.setStart(text, start);
			textRange.setEnd(text, end);
		}
		const fragments = textRange.getClientRects();
		for (let i = 0; i < fragments.length; i++) {
			const rect = fragments[i];
			if (rect.width <= 0 || rect.height <= 0) continue;
			const visible = clipTextRect(text, rect, root, clipCache);
			if (!visible) continue;
			raw.push({
				left: visible.left + offsetLeft,
				top: visible.top + offsetTop,
				width: visible.width,
				height: visible.height,
			});
		}
	};

	if (ancestor.nodeType === Node.TEXT_NODE) {
		measureText(ancestor as Text);
		return raw;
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
	return raw;
}

export const RangeHighlightOverlay = memo(function RangeHighlightOverlay({
	rootRef,
	ranges,
	tone,
}: {
	rootRef: RefObject<HTMLElement | null>;
	ranges: readonly Range[];
	tone: "pending" | "saved";
}) {
	const registry = typeof CSS !== "undefined" && typeof Highlight !== "undefined" ? CSS.highlights : undefined;
	useLayoutEffect(() => {
		if (!registry || ranges.length === 0) return;
		const name = `annotation-${tone}`;
		const highlight = registry.get(name) ?? new Highlight();
		for (const range of ranges) highlight.add(range);
		registry.set(name, highlight);
		return () => {
			for (const range of ranges) highlight.delete(range);
			if (highlight.size === 0 && registry.get(name) === highlight) registry.delete(name);
		};
	}, [ranges, registry, tone]);

	return registry ? null : <RangeHighlightFallback rootRef={rootRef} ranges={ranges} tone={tone} />;
});

/** Older desktop WebViews do not implement CSS Custom Highlight. */
function RangeHighlightFallback({ rootRef, ranges, tone }: {
	rootRef: RefObject<HTMLElement | null>;
	ranges: readonly Range[];
	tone: "pending" | "saved";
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
		const clipCache = new Map<Element, ClipInfo>();
		for (const range of currentRanges) {
			const part = rangeHighlightRects(range, root, rootRect, clipCache);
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
		root.addEventListener("scroll", schedule, { capture: true, passive: true });
		return () => {
			if (raf) cancelAnimationFrame(raf);
			resize.disconnect();
			root.removeEventListener("scroll", schedule, true);
		};
	}, [rootRef, hasRanges, measure]);

	if (rects.length === 0) return null;
	const backgroundColor = `var(--annotation-${tone}-bg)`;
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
}
