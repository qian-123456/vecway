/**
 * Locates a quoted annotation inside a rendered message so its numbered marker
 * can sit next to the quoted text. The search itself is pure string work
 * (`normalizeWithMap` / `locateQuote` / `segmentRange`); only `collectTextSegments`
 * and `segmentRange`'s Range construction touch the DOM.
 */

/** Stable DOM anchor for an answer slice; part zero keeps the message anchor. */
export function answerPartAnchorId(itemId: string, answerPart?: number): string {
	return answerPart ? `msg-${itemId}-answer-part-${answerPart}` : `msg-${itemId}`;
}

/** Never fall back to another slice: its repeated quotes are different anchors. */
export function messageQuoteRoot(itemId: string, answerPart?: number): HTMLElement | null {
	return document.getElementById(answerPartAnchorId(itemId, answerPart));
}

/** Whitespace-normalised text plus, per normalised char, its raw index. */
export interface NormalizedText {
	text: string;
	/** `map[i]` = raw index of normalised char `i`; `map[text.length]` = raw length. */
	map: number[];
}

const SPACE_RE = /\s/;

function isSpaceChar(raw: string, i: number): boolean {
	const code = raw.charCodeAt(i);
	if (code === 32 || (code >= 9 && code <= 13)) return true;
	return code > 127 && SPACE_RE.test(raw[i]);
}

/**
 * Collapses every whitespace run to one space and trims both ends, keeping an
 * offset map back into the raw string so matches can be mapped to raw offsets.
 */
export function normalizeWithMap(raw: string): NormalizedText {
	const parts: string[] = [];
	const map: number[] = [];
	let pendingSpace = -1;
	for (let i = 0; i < raw.length; i++) {
		if (isSpaceChar(raw, i)) {
			// Leading whitespace is dropped; runs collapse to the first index.
			if (parts.length > 0 && pendingSpace < 0) pendingSpace = i;
			continue;
		}
		if (pendingSpace >= 0) {
			parts.push(" ");
			map.push(pendingSpace);
			pendingSpace = -1;
		}
		parts.push(raw[i]);
		map.push(i);
	}
	map.push(raw.length);
	return { text: parts.join(""), map };
}

/** Longest-first search strings for a quote: its first non-empty line, then prefixes. */
export function quoteNeedles(quote: string): string[] {
	const firstLine = quote
		.split(/\r?\n/)
		.map((line) => normalizeWithMap(line).text)
		.find((line) => line.length > 0);
	if (!firstLine) return [];
	const needles = [firstLine];
	for (const len of [80, 40, 20]) {
		if (firstLine.length <= len) continue;
		const prefix = firstLine.slice(0, len).trimEnd();
		if (prefix.length > 0 && !needles.includes(prefix)) needles.push(prefix);
	}
	return needles;
}

/** Normalised-text start index of every match, including overlapping repeats. */
function needleMatches(hayText: string, needle: string): number[] {
	const out: number[] = [];
	for (let i = hayText.indexOf(needle); i >= 0; i = hayText.indexOf(needle, i + 1)) {
		out.push(i);
	}
	return out;
}

/**
 * Finds `quote` inside `haystack` ignoring whitespace differences (newlines vs
 * spaces, runs of spaces, leading/trailing space). Tries the full first line
 * first, then shorter prefixes. Returns raw `[start, end)` offsets into
 * `haystack`, or null when nothing matches. `occurrence` (0-based, recorded
 * when the quote was captured) picks among repeated matches; annotations saved
 * without it, or whose message no longer has that many matches, use the first.
 */
export function locateQuote(
	haystack: string | NormalizedText,
	quote: string,
	occurrence?: number,
): { start: number; end: number } | null {
	const needles = quoteNeedles(quote);
	if (needles.length === 0) return null;
	const hay = typeof haystack === "string" ? normalizeWithMap(haystack) : haystack;
	const full = normalizeWithMap(quote).text;
	for (const needle of needles) {
		const matches = needleMatches(hay.text, needle);
		if (matches.length === 0) continue;
		const idx = matches[occurrence !== undefined && occurrence < matches.length ? occurrence : 0];
		// A multi-line quote is anchored by its first line but must be covered in
		// full: extend over as much of the quote as the text really continues with.
		let len = needle.length;
		while (len < full.length && idx + len < hay.text.length && hay.text[idx + len] === full[len]) {
			len++;
		}
		while (len > needle.length && full[len - 1] === " ") len--;
		return {
			start: hay.map[idx],
			// The last matched char is non-whitespace, so +1 is its exact raw end.
			end: hay.map[idx + len - 1] + 1,
		};
	}
	return null;
}

/** Saved highlights require the whole quote; a prefix is only a navigation hint. */
export function locateExactQuote(hay: NormalizedText, quote: string, occurrence?: number) {
	const full = normalizeWithMap(quote).text;
	if (!full) return null;
	let start: number;
	if (occurrence === undefined) {
		start = hay.text.indexOf(full);
	} else {
		const firstLine = quoteNeedles(quote)[0];
		start = hay.text.indexOf(firstLine);
		for (let i = 0; i < occurrence && start !== -1; i++) {
			start = hay.text.indexOf(firstLine, start + 1);
		}
	}
	if (start < 0 || !hay.text.startsWith(full, start)) return null;
	return { start: hay.map[start], end: hay.map[start + full.length - 1] + 1 };
}

/**
 * Which repeated match of `quote` the user selected: the number of earlier
 * matches before raw offset `rawStart` of `text`. Undefined when the quote
 * occurs at most once (nothing to disambiguate).
 */
export function quoteOccurrence(text: string, quote: string, rawStart: number): number | undefined {
	const needle = quoteNeedles(quote)[0];
	if (!needle) return undefined;
	const hay = normalizeWithMap(text);
	const matches = needleMatches(hay.text, needle);
	if (matches.length < 2) return undefined;
	// A selection may begin on whitespace before the first quoted character.
	let start = rawStart;
	while (start < text.length && SPACE_RE.test(text[start])) start++;
	let before = 0;
	for (const idx of matches) {
		if (hay.map[idx] < start) before++;
	}
	return Math.min(before, matches.length - 1);
}

/** Raw offset of a DOM boundary inside the concatenated segment text, or null. */
export function segmentOffset(
	segments: readonly TextSegment<Text>[],
	node: Node,
	offset: number,
	end = false,
): number | null {
	const seg = segments.find((s) => s.node === node);
	if (seg) return seg.start + offset;
	if (node.nodeType === Node.ELEMENT_NODE) {
		// A selection boundary can sit after an inline element or between blocks.
		const boundary = document.createRange();
		boundary.setStart(node, offset);
		boundary.collapse(true);
		if (end) {
			for (let i = segments.length - 1; i >= 0; i--) {
				const segment = segments[i];
				if (boundary.comparePoint(segment.node, segment.length) <= 0) return segment.start + segment.length;
			}
			return null;
		}
		return segments.find((s) => boundary.comparePoint(s.node, 0) >= 0)?.start ?? null;
	}
	return null;
}

/** A text node's slice of the concatenated text: `[start, start + length)`. */
export interface TextSegment<T> {
	node: T;
	start: number;
	length: number;
}

/** Start/end of a raw `[start, end)` match expressed as node + offset pairs. */
export interface SegmentEndpoints<T> {
	startNode: T;
	startOffset: number;
	endNode: T;
	endOffset: number;
}

/** Maps a raw `[start, end)` range over concatenated text back onto text nodes. */
export function segmentEndpoints<T>(
	segments: readonly TextSegment<T>[],
	start: number,
	end: number,
): SegmentEndpoints<T> | null {
	if (end <= start) return null;
	const first = segments.find(
		(s) => start >= s.start && start < s.start + s.length,
	);
	const last = segments.find(
		(s) => end - 1 >= s.start && end - 1 < s.start + s.length,
	);
	if (!first || !last) return null;
	return {
		startNode: first.node,
		startOffset: start - first.start,
		endNode: last.node,
		endOffset: end - last.start,
	};
}

/** Text nodes that never appear in a user's selection (or duplicate visible text). */
const SKIPPED_ANCESTOR = "script, style, .katex-mathml, [data-annotation-overlay]";
const BLOCK_SELECTOR = "p, li, td, th, pre, blockquote, h1, h2, h3, h4, h5, h6, div";

/**
 * Concatenates visible text in document order, separating rendered blocks and
 * table cells with whitespace, just as a browser selection does. Inline markup
 * stays contiguous; segment offsets include the synthetic separators.
 */
export function collectTextSegments(root: Element): {
	text: string;
	segments: TextSegment<Text>[];
} {
	if (root.closest(SKIPPED_ANCESTOR)) return { text: "", segments: [] };
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
		acceptNode(node) {
			if (node.nodeType === Node.ELEMENT_NODE) {
				const el = node as Element;
				if (el.matches(SKIPPED_ANCESTOR)) return NodeFilter.FILTER_REJECT;
				return el.tagName === "BR" ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
			}
			return NodeFilter.FILTER_ACCEPT;
		},
	});
	const segments: TextSegment<Text>[] = [];
	const parts: string[] = [];
	const blockCache = new Map<Element, Element | null>();
	let offset = 0;
	let lastBlock: Element | null = null;
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (node.nodeType === Node.ELEMENT_NODE) {
			parts.push("\n");
			offset += 1;
			continue;
		}
		const data = (node as Text).data;
		if (data.length === 0) continue;
		const parent = node.parentElement;
		let block: Element | null = null;
		if (parent) {
			const cached = blockCache.get(parent);
			if (cached !== undefined) {
				block = cached;
			} else {
				block = parent.closest(BLOCK_SELECTOR);
				blockCache.set(parent, block);
			}
		}
		if (lastBlock !== null && block !== lastBlock) {
			parts.push("\n");
			offset += 1;
		}
		segments.push({ node: node as Text, start: offset, length: data.length });
		parts.push(data);
		offset += data.length;
		lastBlock = block;
	}
	return { text: parts.join(""), segments };
}
/** DOM Range covering a raw `[start, end)` match, or null if it cannot be built. */
export function segmentRange<T extends Node>(
	segments: readonly TextSegment<T>[],
	start: number,
	end: number,
): Range | null {
	const ends = segmentEndpoints(segments, start, end);
	if (!ends) return null;
	const range = document.createRange();
	range.setStart(ends.startNode, ends.startOffset);
	range.setEnd(ends.endNode, ends.endOffset);
	return range;
}

export interface AnnotationQuoteAnchor {
	quote: string;
	itemId?: string;
	answerPart?: number;
	annotationTurnId?: string;
	docFile?: string;
	occurrence?: number;
}

/** Reuses collected text within one measurement of the mounted stream. */
export function annotationRangeResolver(container: HTMLElement) {
	const items = new Map<HTMLElement, { normalized: NormalizedText; segments: TextSegment<Text>[] }>();
	let turnRoots: NodeListOf<HTMLElement> | undefined;
	const quoteIn = (root: HTMLElement, source: AnnotationQuoteAnchor) => {
		let item = items.get(root);
		if (!item) {
			const { text, segments } = collectTextSegments(root);
			item = { segments, normalized: normalizeWithMap(text) };
			items.set(root, item);
		}
		const hit = locateExactQuote(item.normalized, source.quote, source.occurrence);
		const range = hit && segmentRange(item.segments, hit.start, hit.end);
		return range ? { root, range } : null;
	};
	return (source: AnnotationQuoteAnchor) => {
		if (source.docFile) return quoteIn(container, source);
		if (source.itemId) {
			const id = answerPartAnchorId(source.itemId, source.answerPart);
			const first = container.ownerDocument.getElementById(id);
			if (first && container.contains(first)) return quoteIn(first, source);
			if (!first && container.isConnected) return null;
			// A parallel pane can own the first occurrence of the DOM id.
			for (const root of container.querySelectorAll<HTMLElement>("[id]")) {
				if (root.id === id) return quoteIn(root, source);
			}
			return null;
		}
		if (!source.annotationTurnId) return null;
		turnRoots ??= container.querySelectorAll<HTMLElement>("[data-annotation-turn-id]");
		let match: { root: HTMLElement; range: Range } | null = null;
		for (const root of turnRoots) {
			if (root.dataset.annotationTurnId !== source.annotationTurnId) continue;
			const candidate = quoteIn(root, source);
			if (!candidate) continue;
			if (match) return null;
			match = candidate;
		}
		return match;
	};
}

export function sameRangeEndpoints(a: Range, b: Range): boolean {
	return a.startContainer === b.startContainer && a.startOffset === b.startOffset &&
		a.endContainer === b.endContainer && a.endOffset === b.endOffset;
}
