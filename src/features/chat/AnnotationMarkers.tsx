/** [B] Numbered markers in the message stream: one round badge per message quote
 * annotation, sitting just above the first character of the quoted text. Numbers
 * come from `textAnnotationsOf`, the same numbering as the outgoing `[n]` blocks. */

import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	sideChatAnnKey,
	useComposer,
	type Annotation,
} from "../../stores/composer";
import { textAnnotationsOf } from "./annotations";
import { type Anchor } from "../../components/FloatingLayer";
import { AnnotationHoverCard, AnnotationNotePopover } from "./AnnotationNotePopover";
import { tNow, useT } from "../../stores/language";
import {
	collectTextSegments,
	locateQuote,
	messageQuoteRoot,
	normalizeWithMap,
	segmentRange,
	type NormalizedText,
	type TextSegment,
} from "./annotationAnchor";
import { type HighlightRect, RangeHighlightOverlay } from "./rangeHighlightGeometry";

const MARKER_PX = 20;
/** How far the badge dips into the quote's first line (it sits on the line, not
 *  floating a full line above it). */
const LINE_OVERLAP_PX = 4;
/** Keeps the marker off the scrollbar / container edge. */
const EDGE_PX = 4;
const TITLE_SNIPPET_CHARS = 60;
/** Dwell before a hover card appears. */
const HOVER_DELAY_MS = 300;

/** Which annotation list a marker belongs to: main composer or the side chat. */
type MarkerKind = "main" | "sidechat";


/** Round badge colours: main = theme accent, side chat = accent-strong. */
const KIND_CLASS: Record<MarkerKind, string> = {
	main: "bg-[var(--accent)]",
	sidechat: "bg-[var(--accent-strong)]",
};

interface MarkerSource {
    id: string;
    n: number;
    itemId?: string;
    docFile?: string;
    quote: string;
    occurrence?: number;
    answerPart?: number;
    title: string;
    kind: MarkerKind;
}

interface MarkerPos extends MarkerSource {
	top: number;
	left: number;
}

const EMPTY_ANNOTATIONS: Annotation[] = [];

function quoteSnippet(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > TITLE_SNIPPET_CHARS
		? `${flat.slice(0, TITLE_SNIPPET_CHARS)}…`
		: flat;
}

/** Message-quote annotations that have an item to anchor to, with their `[n]` number. */
function messageMarkerSources(
	list: readonly Annotation[],
	kind: MarkerKind,
): MarkerSource[] {
	const out: MarkerSource[] = [];
	textAnnotationsOf(list).forEach((a, i) => {
		if (a.source !== "message" || !a.itemId) return;
		const n = i + 1;
		const label = a.comment?.trim() ? quoteSnippet(a.comment) : quoteSnippet(a.text);
		out.push({
			id: a.id,
			n,
			itemId: a.itemId,
			quote: a.text,
			occurrence: a.occurrence,
			answerPart: a.answerPart,
			title:
				kind === "main"
					? tNow("chat.annotation.mainMarkerTitle", { n, label })
					: tNow("chat.annotation.sidechatMarkerTitle", { n, label }),
			kind,
		});
	});
	return out;
}

function docMarkerSources(
    list: readonly Annotation[],
    kind: MarkerKind,
    docFile: string,
): MarkerSource[] {
    const out: MarkerSource[] = [];
    textAnnotationsOf(list).forEach((a, i) => {
        if (a.source !== "doc" || a.file !== docFile) return;
        const n = i + 1;
        const label = a.comment?.trim() ? quoteSnippet(a.comment) : quoteSnippet(a.text);
        out.push({
            id: a.id,
            n,
            docFile,
            quote: a.text,
            title:
                kind === "main"
                    ? tNow("chat.annotation.mainMarkerTitle", { n, label })
                    : tNow("chat.annotation.sidechatMarkerTitle", { n, label }),
            kind,
        });
    });
    return out;
}

/**
 * Markers for a session's main annotations plus the side-chat annotations staged
 * under `sideChatAnnKey(sessionId)`. Each list keeps its own `[n]` numbering —
 * the same one `formatWithAnnotations` writes into the outgoing message.
 */
export function markerSources(
	main: readonly Annotation[],
	sidechat: readonly Annotation[],
	docFile?: string,
): MarkerSource[] {
	if (docFile) {
		return [
			...docMarkerSources(main, "main", docFile),
			...docMarkerSources(sidechat, "sidechat", docFile),
		];
	}
	return [
		...messageMarkerSources(main, "main"),
		...messageMarkerSources(sidechat, "sidechat"),
	];
}

interface ItemText {
	el: HTMLElement;
	text: string;
	normalized: NormalizedText;
	segments: TextSegment<Text>[];
}

interface ClipInfo {
	clipsX: boolean;
	clipsY: boolean;
	box: DOMRect | null;
}

/** Intersects a text fragment with its scroll/clip ancestors, up to `stop`. */
function visibleRectWithin(
	range: Range,
	rect: DOMRect,
	stop: HTMLElement,
	clipCache: Map<Element, ClipInfo>,
): DOMRect | null {
	let { left, right, top, bottom } = rect;
	const start = range.startContainer;
	let el: Element | null = start instanceof Element ? start : start.parentElement;
	for (; el && el !== stop; el = el.parentElement) {
		let info = clipCache.get(el);
		if (!info) {
			const style = getComputedStyle(el);
			const clipsY = style.overflowY !== "" && style.overflowY !== "visible";
			const clipsX = style.overflowX !== "" && style.overflowX !== "visible";
			info = {
				clipsX,
				clipsY,
				box: clipsX || clipsY ? el.getBoundingClientRect() : null,
			};
			clipCache.set(el, info);
		}
		if (!info.box) continue;
		if (info.clipsY) {
			top = Math.max(top, info.box.top);
			bottom = Math.min(bottom, info.box.bottom);
		}
		if (info.clipsX) {
			left = Math.max(left, info.box.left);
			right = Math.min(right, info.box.right);
		}
		if (right <= left || bottom <= top) return null;
	}
	return new DOMRect(left, top, right - left, bottom - top);
}

/**
 * Lays out every marker against the current DOM. Items not rendered (virtualized
 * out), quotes not found, and quotes whose text is hidden (collapsed content)
 * produce no marker.
 */
export function measureMarkers(
	container: HTMLElement,
	sources: readonly MarkerSource[],
	ranges: Range[],
	hitRects?: HighlightRect[][],
): MarkerPos[] {
	const cRect = container.getBoundingClientRect();
	const { scrollTop, scrollLeft, clientWidth } = container;
	const maxLeft = scrollLeft + Math.max(0, clientWidth - MARKER_PX - EDGE_PX);
	const itemTexts = new Map<string, ItemText | null>();
	const clipCache = new Map<Element, ClipInfo>();
	const out: MarkerPos[] = [];

	for (const src of sources) {
		const key = `${src.itemId ?? ""}\0${src.answerPart ?? ""}\0${src.docFile ?? ""}`;
		let item = itemTexts.get(key);
		if (item === undefined) {
			const el = src.docFile
				? container
				: src.itemId
					? messageQuoteRoot(src.itemId, src.answerPart)
					: null;
			if (el && container.contains(el)) {
				const collected = collectTextSegments(el);
				item = { el, ...collected, normalized: normalizeWithMap(collected.text) };
			} else {
				item = null;
			}
			itemTexts.set(key, item);
		}
		if (!item) continue;

		const hit = locateQuote(item.normalized, src.quote, src.occurrence);
		if (!hit) continue;
		const range = segmentRange(item.segments, hit.start, hit.end);
		if (!range) continue;
		// Syntax-highlighted lines have a rect per token: their first token can
		// be scrolled out while the rest of the quote is still visible. Anchor to
		// the first visible fragment, clipped to the nested scroller, but retain
		// the full range for highlighting. Fully collapsed quotes stay hidden.
		const rawRects = range.getClientRects();
		const rects: DOMRect[] = [];
		for (let i = 0; i < rawRects.length; i++) {
			const r = rawRects[i];
			if (r.width > 0 && r.height > 0) rects.push(r);
		}
		if (rects.length === 0) rects.push(range.getBoundingClientRect());
		let first: DOMRect | null = null;
		for (const rect of rects) {
			if (rect.width === 0 && rect.height === 0) continue;
			first = visibleRectWithin(range, rect, item.el, clipCache);
			if (first) break;
		}
		if (!first) continue;
		ranges.push(range);
		if (hitRects) {
			hitRects.push(
				rects.map((r) => ({
					left: r.left - cRect.left + scrollLeft,
					top: r.top - cRect.top + scrollTop,
					width: r.width,
					height: r.height,
				})),
			);
		}

		// Centered over the quote's first character, just above its line, and
		// clamped so it never leaves the container.
		const left = Math.min(
			Math.max(
				first.left - cRect.left + scrollLeft - MARKER_PX / 2,
				scrollLeft + EDGE_PX,
			),
			maxLeft,
		);
		const top = Math.max(
			first.top - cRect.top + scrollTop - MARKER_PX + LINE_OVERLAP_PX,
			0,
		);
		out.push({ ...src, top, left });
	}
	return out;
}

function sameMarkerPositions(a: readonly MarkerPos[], b: readonly MarkerPos[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const m = a[i];
		const o = b[i];
		if (
			m.id !== o.id ||
			m.kind !== o.kind ||
			m.itemId !== o.itemId ||
			m.top !== o.top ||
			m.left !== o.left
		) {
			return false;
		}
	}
	return true;
}

function sameRanges(a: readonly Range[], b: readonly Range[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (
			a[i].startContainer !== b[i].startContainer ||
			a[i].startOffset !== b[i].startOffset ||
			a[i].endContainer !== b[i].endContainer ||
			a[i].endOffset !== b[i].endOffset
		) {
			return false;
		}
	}
	return true;
}

function isIgnoredMutationTarget(node: Node, layer: HTMLElement | null): boolean {
	if (layer && layer.contains(node)) return true;
	const el = node instanceof Element ? node : node.parentElement;
	return Boolean(el?.closest("[data-annotation-overlay]"));
}

function isIgnoredMutationRecord(r: MutationRecord, layer: HTMLElement | null): boolean {
	if (isIgnoredMutationTarget(r.target, layer)) return true;
	if (r.type === "childList" && (r.addedNodes.length > 0 || r.removedNodes.length > 0)) {
		const allOverlay = (nodes: NodeList) => {
			for (let i = 0; i < nodes.length; i++) {
				const n = nodes[i];
				if (!(n instanceof Element) || !n.hasAttribute("data-annotation-overlay")) return false;
			}
			return true;
		};
		if (allOverlay(r.addedNodes) && allOverlay(r.removedNodes)) return true;
	}
	return false;
}

function MarkerLayer({
	sessionId,
	containerRef,
	sources,
}: {
	sessionId: string;
	containerRef: RefObject<HTMLElement | null>;
	sources: MarkerSource[];
}) {
	const layerRef = useRef<HTMLDivElement>(null);
	const [markers, setMarkers] = useState<MarkerPos[]>([]);
	const [savedRanges, setSavedRanges] = useState<Range[]>([]);
	const hitRectsRef = useRef<HighlightRect[][]>([]);
	const containerRectRef = useRef<DOMRect | null>(null);
	const markersRef = useRef<MarkerPos[]>([]);
	const sourcesRef = useRef<MarkerSource[]>(sources);
	sourcesRef.current = sources;
	// Decouple geometry measurement from comment/title/locale edits: only re-measure
	// when anchor identity or quote location changes, never when a note's text is edited.
	const anchorKey = useMemo(
		() =>
			sources
				.map(
					(s) =>
						`${s.id}\0${s.kind}\0${s.itemId ?? ""}\0${s.answerPart ?? ""}\0${s.docFile ?? ""}\0${s.occurrence ?? ""}\0${s.quote}`,
				)
				.join("\x1f"),
		[sources],
	);
	const sourceById = useMemo(() => {
		const map = new Map<string, MarkerSource>();
		for (const s of sources) map.set(s.id, s);
		return map;
	}, [sources]);
	const scheduleRef = useRef<() => void>(() => {});
	const main = useComposer((s) => s.annotations[sessionId] ?? EMPTY_ANNOTATIONS);
	const side = useComposer((s) => s.annotations[sideChatAnnKey(sessionId)] ?? EMPTY_ANNOTATIONS);
	const storeKeyOf = (kind: MarkerKind) => (kind === "main" ? sessionId : sideChatAnnKey(sessionId));
	const [active, setActive] = useState<{ id: string; anchor: Anchor } | null>(null);
	// The popover closes on pointerdown; the click that follows on the same
	// marker/text must not reopen it (re-click = toggle closed).
	const closedAt = useRef<{ id: string; at: number } | null>(null);
	const pressClosed = useCallback((id: string) => {
		const c = closedAt.current;
		closedAt.current = null;
		return !!c && c.id === id && performance.now() - c.at < 600;
	}, []);
	const [hover, setHover] = useState<{ id: string; anchor: Anchor } | null>(null);
	const hoverTimer = useRef<number | undefined>(undefined);
	const pendingHover = useRef<string | null>(null);
	/** Targets a hover card at `id` (null = none); it shows after a short dwell. */
	const aim = useCallback((id: string | null, anchor?: Anchor) => {
		if (pendingHover.current === id) return;
		pendingHover.current = id;
		window.clearTimeout(hoverTimer.current);
		setHover(null);
		if (id && anchor) {
			hoverTimer.current = window.setTimeout(() => setHover({ id, anchor }), HOVER_DELAY_MS);
		}
	}, []);

	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		const layer = layerRef.current;
		let frame = 0;
		let disposed = false;

		const measure = () => {
			frame = 0;
			if (disposed) return;
			const ranges: Range[] = [];
			const hitRects: HighlightRect[][] = [];
			const next = measureMarkers(container, sourcesRef.current, ranges, hitRects);
			containerRectRef.current = container.getBoundingClientRect();
			const positionsSame = sameMarkerPositions(markersRef.current, next);
			hitRectsRef.current = hitRects;
			markersRef.current = next;
			setSavedRanges((prev) => (positionsSame && sameRanges(prev, ranges) ? prev : ranges));
			setMarkers((prev) => (sameMarkerPositions(prev, next) ? prev : next));
		};
		// Coalesce bursts of DOM/resize/nested-scroll events into one measurement per frame.
		const schedule = () => {
			if (frame === 0) frame = requestAnimationFrame(measure);
		};
		scheduleRef.current = schedule;

		const resizeObserver = new ResizeObserver(() => {
			containerRectRef.current = null;
			schedule();
		});
		resizeObserver.observe(container);
		const mutationObserver = new MutationObserver((records) => {
			// Ignore our own marker layer and any RangeHighlightOverlay (saved, native,
			// or pending) so selection/highlight DOM updates never cascade into measure().
			if (records.every((r) => isIgnoredMutationRecord(r, layer))) return;
			schedule();
		});
		mutationObserver.observe(container, {
			childList: true,
			subtree: true,
			characterData: true,
			// Virtualized rows move via inline `transform`; without this the markers
			// drift when rows above them are re-measured.
			attributes: true,
			attributeFilter: ["style", "class"],
		});
		window.addEventListener("resize", schedule);
		// Nested scrollers (code blocks, tables) move the quoted text without any
		// DOM mutation. `scroll` does not bubble, so listen in the capture phase;
		// the container's own scroll carries the markers with it and needs no work.
		const onNestedScroll = (e: Event) => {
			if (e.target === container) return;
			schedule();
		};
		container.addEventListener("scroll", onNestedScroll, { capture: true, passive: true });
		schedule();

		return () => {
			disposed = true;
			scheduleRef.current = () => {};
			if (frame !== 0) cancelAnimationFrame(frame);
			resizeObserver.disconnect();
			mutationObserver.disconnect();
			window.removeEventListener("resize", schedule);
			container.removeEventListener("scroll", onNestedScroll, { capture: true });
		};
	}, [containerRef]);

	// Re-measure when anchored sources are added, removed, or moved (without tearing
	// down observers or flashing saved highlights).
	useEffect(() => {
		scheduleRef.current();
	}, [anchorKey]);

	// Highlights have no DOM, so hover/click on annotated text hit-tests the
	// cached scroll-space geometry rects against the pointer position.
	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		let frame = 0;
		let point = { x: 0, y: 0 };
		const invalidateRect = () => {
			containerRectRef.current = null;
		};
		const getContainerRect = () => {
			if (!containerRectRef.current) {
				containerRectRef.current = container.getBoundingClientRect();
			}
			return containerRectRef.current;
		};
		const hit = (x: number, y: number) => {
			const rectGroups = hitRectsRef.current;
			if (rectGroups.length === 0) return null;
			const cRect = getContainerRect();
			const scrollLeft = container.scrollLeft;
			const scrollTop = container.scrollTop;
			const cx = x - cRect.left + scrollLeft;
			const cy = y - cRect.top + scrollTop;
			for (let i = 0; i < rectGroups.length; i++) {
				const rects = rectGroups[i];
				for (let j = 0; j < rects.length; j++) {
					const r = rects[j];
					if (cx >= r.left && cx <= r.left + r.width && cy >= r.top && cy <= r.top + r.height) {
						const m = markersRef.current[i];
						if (m) {
							return {
								m,
								rect: new DOMRect(
									r.left + cRect.left - scrollLeft,
									r.top + cRect.top - scrollTop,
									r.width,
									r.height,
								),
							};
						}
					}
				}
			}
			return null;
		};
		const selecting = () => {
			const sel = window.getSelection();
			return !!sel && !sel.isCollapsed;
		};
		const onMove = (e: MouseEvent) => {
			if (hitRectsRef.current.length === 0) return;
			if (layerRef.current?.contains(e.target as Node)) return;
			if (e.buttons !== 0 || selecting()) {
				aim(null);
				return;
			}
			point = { x: e.clientX, y: e.clientY };
			if (frame !== 0) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				const h = hit(point.x, point.y);
				aim(h?.m.id ?? null, h?.rect);
			});
		};
		const onLeave = () => {
			containerRectRef.current = null;
			aim(null);
		};
		const onClick = (e: MouseEvent) => {
			const t = e.target as Element;
			if (layerRef.current?.contains(t) || t.closest("a,button,input,textarea")) return;
			if (selecting()) return;
			containerRectRef.current = null;
			const h = hit(e.clientX, e.clientY);
			if (!h) return;
			aim(null);
			if (pressClosed(h.m.id)) return;
			setActive({ id: h.m.id, anchor: h.rect });
		};
		container.addEventListener("mousemove", onMove);
		container.addEventListener("mouseleave", onLeave);
		container.addEventListener("click", onClick);
		window.addEventListener("resize", invalidateRect);
		return () => {
			if (frame !== 0) cancelAnimationFrame(frame);
			container.removeEventListener("mousemove", onMove);
			container.removeEventListener("mouseleave", onLeave);
			container.removeEventListener("click", onClick);
			window.removeEventListener("resize", invalidateRect);
		};
	}, [containerRef, aim, pressClosed]);

	// Session switch: drop any open popover / pending hover.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset keyed on the session
	useEffect(() => {
		setActive(null);
		aim(null);
	}, [sessionId, aim]);
	useEffect(() => () => window.clearTimeout(hoverTimer.current), []);

	const lookup = (id: string, kind: MarkerKind) => {
		const list = kind === "main" ? main : side;
		return list.find((a) => a.id === id);
	};
	const activeMarker = active ? markers.find((m) => m.id === active.id) : undefined;
	const activeSource = activeMarker ? sourceById.get(activeMarker.id) ?? activeMarker : undefined;
	const activeAnn = activeSource ? lookup(activeSource.id, activeSource.kind) : undefined;
	const hoverMarker = hover && !active ? markers.find((m) => m.id === hover.id) : undefined;
	const hoverSource = hoverMarker ? sourceById.get(hoverMarker.id) ?? hoverMarker : undefined;
	const hoverAnn = hoverSource ? lookup(hoverSource.id, hoverSource.kind) : undefined;

	return (
		<>
			<RangeHighlightOverlay rootRef={containerRef} ranges={savedRanges} tone="saved" />
			<div
				ref={layerRef}
				className="pointer-events-none absolute left-0 top-0 h-0 w-full"
			>
				{markers.map((m) => {
					const latest = sourceById.get(m.id);
					if (!latest) return null;
					return (
						<button
							key={m.id}
							type="button"
							aria-label={latest.title}
							onClick={(e) => {
								aim(null);
								if (pressClosed(m.id)) return;
								setActive({ id: m.id, anchor: e.currentTarget });
							}}
							onMouseEnter={(e) => aim(m.id, e.currentTarget)}
							onMouseLeave={() => aim(null)}
							style={{ top: m.top, left: m.left }}
							className={`pointer-events-auto absolute z-10 flex h-5 w-5 items-center justify-center rounded-full ${KIND_CLASS[latest.kind]} text-[11px] leading-none text-[var(--accent-fg)] shadow-sm transition-transform hover:scale-110`}
						>
							{latest.n}
						</button>
					);
				})}
			</div>
			{active && activeSource && activeAnn && (
				<AnnotationNotePopover
					key={active.id}
					anchor={active.anchor}
					storeKey={storeKeyOf(activeSource.kind)}
					annotation={activeAnn}
					n={activeSource.n}
					scrollTarget={containerRef.current}
					onClose={() => {
						closedAt.current = { id: active.id, at: performance.now() };
						setActive(null);
					}}
				/>
			)}
			{hover && hoverSource && hoverAnn && (
				<AnnotationHoverCard anchor={hover.anchor} annotation={hoverAnn} n={hoverSource.n} />
			)}
		</>
	);
}

/** Mounts inside the message scroll container. Renders nothing (and attaches no
 * observers) unless the session has message quotes. */
export function AnnotationMarkers({
    sessionId,
    containerRef,
    docFile,
}: {
    sessionId: string;
    containerRef: RefObject<HTMLElement | null>;
    docFile?: string;
}) {
	const { locale } = useT();
	const annotations = useComposer(
		(s) => s.annotations[sessionId] ?? EMPTY_ANNOTATIONS,
	);
	// Side-chat annotations staged for this session live under a sibling key;
	// they show as the same numbered markers in a different colour.
	const sideChatAnnotations = useComposer(
		(s) => s.annotations[sideChatAnnKey(sessionId)] ?? EMPTY_ANNOTATIONS,
	);
	// `locale` re-derives the titles (built via tNow) when the language changes.
	const sources = useMemo(
        () => markerSources(annotations, sideChatAnnotations, docFile),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [annotations, sideChatAnnotations, docFile, locale],
	);
	if (sources.length === 0) return null;
	return (
		<MarkerLayer
			sessionId={sessionId}
			containerRef={containerRef}
			sources={sources}
		/>
	);
}
