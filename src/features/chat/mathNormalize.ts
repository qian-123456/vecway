/**
 * Makes `$$…$$` safe for remark-math. LLMs write display math inline
 * (`$$\begin{aligned} … \end{aligned}$$` with the closing `$$` at the end of a
 * content line). remark-math only closes a block on a line of its own, so such
 * input would otherwise swallow the rest of the message.
 *
 * - balanced `$$…$$` (no blank line inside) → fenced block on its own lines
 * - a lone `$$` (unclosed, e.g. mid-stream) → escaped, shown as text
 * - CommonMark code blocks (including nested/indented ones) and code spans stay byte-for-byte intact
 * - single-dollar spans follow the pandoc rule — opening `$` not followed by
 *   whitespace, closing `$` not preceded by whitespace and not followed by a
 *   digit — and become inline `$$…$$` (`$1 + 1 = 2$`, `$\to$`). Single-dollar
 *   math is off globally so `$5 and $6` / `$5-$10` stay prose.
 */

const MATH_RE = /\$\$((?:(?!\n[ \t]*\n)[\s\S])+?)\$\$|\$\$/g;
const INLINE_RE = /(?<![$\\])\$(?![\s$])((?:\\.|[^$\n\\])+?)(?<![\s\\])\$(?![$\d])/g;

type Container = { kind: "quote" } | { kind: "list"; contentCol: number };

interface FenceState {
	char: "`" | "~";
	len: number;
	containerDepth: number;
}

interface LineCursor {
	pos: number;
	/** Virtual spaces remaining from a partially consumed tab stop. */
	virtualSpaces: number;
	col: number;
}

function advanceSpaces(line: string, cursor: LineCursor, maxCols: number): number {
	let consumed = 0;
	while (consumed < maxCols) {
		if (cursor.virtualSpaces > 0) {
			const take = Math.min(cursor.virtualSpaces, maxCols - consumed);
			cursor.virtualSpaces -= take;
			cursor.col += take;
			consumed += take;
			continue;
		}
		if (cursor.pos >= line.length) break;
		const ch = line.charCodeAt(cursor.pos);
		if (ch === 0x20) {
			cursor.pos += 1;
			cursor.col += 1;
			consumed += 1;
		} else if (ch === 0x09) {
			const tabWidth = 4 - (cursor.col % 4);
			cursor.pos += 1;
			const take = Math.min(tabWidth, maxCols - consumed);
			cursor.col += take;
			cursor.virtualSpaces = tabWidth - take;
			consumed += take;
		} else {
			break;
		}
	}
	return consumed;
}

function peekLeadingSpaces(line: string, cursor: LineCursor): { cols: number; nextPos: number; nextCol: number; virtualSpaces: number } {
	let pos = cursor.pos;
	let col = cursor.col;
	let cols = cursor.virtualSpaces;
	col += cursor.virtualSpaces;
	while (pos < line.length) {
		const ch = line.charCodeAt(pos);
		if (ch === 0x20) {
			pos += 1;
			col += 1;
			cols += 1;
		} else if (ch === 0x09) {
			const tabWidth = 4 - (col % 4);
			pos += 1;
			col += tabWidth;
			cols += tabWidth;
		} else {
			break;
		}
	}
	return { cols, nextPos: pos, nextCol: col, virtualSpaces: 0 };
}

function isBlankFrom(line: string, cursor: LineCursor): boolean {
	for (let i = cursor.pos; i < line.length; i++) {
		const ch = line.charCodeAt(i);
		if (ch !== 0x20 && ch !== 0x09) return false;
	}
	return true;
}

function matchOpeningFence(line: string, start: number): { char: "`" | "~"; len: number } | null {
	const ch = line[start];
	if (ch !== "`" && ch !== "~") return null;
	let end = start;
	while (end < line.length && line[end] === ch) end += 1;
	const len = end - start;
	if (len < 3) return null;
	if (ch === "`" && line.indexOf("`", end) !== -1) return null;
	return { char: ch, len };
}

function isClosingFence(line: string, start: number, fence: FenceState): boolean {
	if (line[start] !== fence.char) return false;
	let end = start;
	while (end < line.length && line[end] === fence.char) end += 1;
	if (end - start < fence.len) return false;
	for (let i = end; i < line.length; i++) {
		const ch = line.charCodeAt(i);
		if (ch !== 0x20 && ch !== 0x09) return false;
	}
	return true;
}

function matchListMarker(
	line: string,
	start: number,
	colAfterIndent: number,
	indentCols: number,
	inParagraph: boolean,
): { nextCursor: LineCursor; contentCol: number } | null {
	const ch = line[start];
	let markerEnd = start;
	if (ch === "-" || ch === "+" || ch === "*") {
		markerEnd = start + 1;
	} else if (ch >= "0" && ch <= "9") {
		let digits = start;
		while (digits < line.length && line[digits] >= "0" && line[digits] <= "9" && digits - start < 9) {
			digits += 1;
		}
		if (digits === start || (line[digits] !== "." && line[digits] !== ")")) return null;
		// CommonMark: an ordered list interrupting a paragraph must start at 1.
		if (inParagraph && line.slice(start, digits) !== "1") return null;
		markerEnd = digits + 1;
	} else {
		return null;
	}
	const markerWidth = markerEnd - start;
	const afterMarker: LineCursor = {
		pos: markerEnd,
		virtualSpaces: 0,
		col: colAfterIndent + markerWidth,
	};
	if (markerEnd === line.length) {
		if (inParagraph) return null;
		return { nextCursor: afterMarker, contentCol: indentCols + markerWidth + 1 };
	}
	const nextCh = line.charCodeAt(markerEnd);
	if (nextCh !== 0x20 && nextCh !== 0x09) return null;
	const ws = peekLeadingSpaces(line, afterMarker);
	if (ws.nextPos >= line.length) {
		if (inParagraph) return null;
		return { nextCursor: afterMarker, contentCol: indentCols + markerWidth + 1 };
	}
	// If 5+ spaces follow the marker, only 1 space belongs to the list marker (rest may be indented code).
	const sepCols = ws.cols >= 5 ? 1 : ws.cols;
	advanceSpaces(line, afterMarker, sepCols);
	return { nextCursor: afterMarker, contentCol: indentCols + markerWidth + sepCols };
}

function isAsciiPunctuation(code: number): boolean {
	return (
		(code >= 0x21 && code <= 0x2f) ||
		(code >= 0x3a && code <= 0x40) ||
		(code >= 0x5b && code <= 0x60) ||
		(code >= 0x7b && code <= 0x7e)
	);
}

/**
 * Transform prose segments outside CommonMark inline code spans while keeping
 * every matched code span byte-for-byte intact. Code spans cannot cross blank
 * lines (paragraph boundaries).
 */
function transformProseSkippingInlineCode(segment: string, transformProse: (prose: string) => string): string {
	if (!segment.includes("`")) return transformProse(segment);
	const parts = segment.split(/(\r?\n[ \t]*\r?\n)/);
	if (parts.length > 1) {
		return parts
			.map((part, idx) => (idx % 2 === 1 ? part : transformProseSkippingInlineCode(part, transformProse)))
			.join("");
	}
	let out = "";
	let cursor = 0;
	let i = 0;
	while (i < segment.length) {
		const ch = segment.charCodeAt(i);
		if (ch === 0x5c && i + 1 < segment.length && isAsciiPunctuation(segment.charCodeAt(i + 1))) {
			i += 2;
			continue;
		}
		if (ch === 0x60) {
			let openEnd = i + 1;
			while (openEnd < segment.length && segment.charCodeAt(openEnd) === 0x60) openEnd += 1;
			const ticks = openEnd - i;
			let j = openEnd;
			let closeEnd = -1;
			while (j < segment.length) {
				if (segment.charCodeAt(j) === 0x60) {
					let runEnd = j + 1;
					while (runEnd < segment.length && segment.charCodeAt(runEnd) === 0x60) runEnd += 1;
					if (runEnd - j === ticks) {
						closeEnd = runEnd;
						break;
					}
					j = runEnd;
				} else {
					j += 1;
				}
			}
			if (closeEnd !== -1) {
				out += transformProse(segment.slice(cursor, i));
				out += segment.slice(i, closeEnd);
				cursor = closeEnd;
				i = closeEnd;
			} else {
				i = openEnd;
			}
			continue;
		}
		i += 1;
	}
	return out + transformProse(segment.slice(cursor));
}

/**
 * Apply `transformProse` to all Markdown prose outside CommonMark fenced code
 * blocks, indented code blocks (including inside quotes/lists), and inline
 * code spans, leaving protected code byte-for-byte intact.
 */
export function transformMarkdownProse(text: string, transformProse: (prose: string) => string): string {
	const protectedRanges: [number, number][] = [];
	const containers: Container[] = [];
	let fence: FenceState | null = null;
	let inParagraph = false;
	let inIndentedCode = false;

	let lineStart = 0;
	while (lineStart <= text.length) {
		const nlIdx = text.indexOf("\n", lineStart);
		const rawEnd = nlIdx === -1 ? text.length : nlIdx;
		const lineEnd = rawEnd > lineStart && text.charCodeAt(rawEnd - 1) === 0x0d ? rawEnd - 1 : rawEnd;
		const nextStart = nlIdx === -1 ? text.length + 1 : nlIdx + 1;
		const line = text.slice(lineStart, lineEnd);

		const cursor: LineCursor = { pos: 0, virtualSpaces: 0, col: 0 };
		let matched = 0;
		for (const c of containers) {
			if (c.kind === "quote") {
				const peek = peekLeadingSpaces(line, cursor);
				if (peek.cols <= 3 && peek.nextPos < line.length && line[peek.nextPos] === ">") {
					cursor.pos = peek.nextPos + 1;
					cursor.col = peek.nextCol + 1;
					cursor.virtualSpaces = 0;
					advanceSpaces(line, cursor, 1);
					matched += 1;
				} else {
					break;
				}
			} else {
				if (isBlankFrom(line, cursor)) {
					matched += 1;
				} else {
					const peek = peekLeadingSpaces(line, cursor);
					if (peek.cols >= c.contentCol) {
						advanceSpaces(line, cursor, c.contentCol);
						matched += 1;
					} else {
						break;
					}
				}
			}
		}

		// Close any active fence if its parent container closed on this line.
		if (fence && matched < fence.containerDepth) {
			fence = null;
		}
		if (matched < containers.length) {
			containers.length = matched;
			inIndentedCode = false;
		}

		let lineProtected = false;
		if (fence) {
			lineProtected = true;
			const peek = peekLeadingSpaces(line, cursor);
			if (peek.cols <= 3 && peek.nextPos < line.length && isClosingFence(line, peek.nextPos, fence)) {
				fence = null;
			}
		} else {
			// Open new nested containers or detect block-level code on this line.
			while (true) {
				if (isBlankFrom(line, cursor)) {
					inParagraph = false;
					if (inIndentedCode) lineProtected = true;
					break;
				}
				const peek = peekLeadingSpaces(line, cursor);
				if (peek.cols >= 4) {
					if (!inParagraph) {
						inIndentedCode = true;
						lineProtected = true;
					}
					break;
				}
				inIndentedCode = false;
				const ch = line[peek.nextPos];
				if (ch === ">") {
					containers.push({ kind: "quote" });
					cursor.pos = peek.nextPos + 1;
					cursor.col = peek.nextCol + 1;
					cursor.virtualSpaces = 0;
					advanceSpaces(line, cursor, 1);
					inParagraph = false;
					continue;
				}
				const openedFence = matchOpeningFence(line, peek.nextPos);
				if (openedFence) {
					fence = { ...openedFence, containerDepth: containers.length };
					lineProtected = true;
					inParagraph = false;
					break;
				}
				// ATX heading / thematic break cannot be interrupted or treated as paragraph.
				const rest = line.slice(peek.nextPos);
				if (/^#{1,6}(?:[ \t]|$)/.test(rest) || /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(rest)) {
					inParagraph = false;
					break;
				}
				const list = matchListMarker(line, peek.nextPos, peek.nextCol, peek.cols, inParagraph);
				if (list) {
					containers.push({ kind: "list", contentCol: list.contentCol });
					cursor.pos = list.nextCursor.pos;
					cursor.col = list.nextCursor.col;
					cursor.virtualSpaces = list.nextCursor.virtualSpaces;
					inParagraph = false;
					continue;
				}
				inParagraph = true;
				break;
			}
		}

		if (lineProtected) {
			const rangeEnd = nlIdx === -1 ? text.length : nlIdx + 1;
			const prev = protectedRanges[protectedRanges.length - 1];
			if (prev && prev[1] === lineStart) {
				prev[1] = rangeEnd;
			} else {
				protectedRanges.push([lineStart, rangeEnd]);
			}
		}

		if (nlIdx === -1) break;
		lineStart = nextStart;
	}

	if (protectedRanges.length === 0) {
		return transformProseSkippingInlineCode(text, transformProse);
	}

	let out = "";
	let cursor = 0;
	for (const [from, to] of protectedRanges) {
		if (from > cursor) {
			out += transformProseSkippingInlineCode(text.slice(cursor, from), transformProse);
		}
		out += text.slice(from, to);
		cursor = to;
	}
	if (cursor < text.length) {
		out += transformProseSkippingInlineCode(text.slice(cursor), transformProse);
	}
	return out;
}

function normalizeSegment(segment: string): string {
	if (!segment.includes("$")) return segment;
	const display = segment.replace(MATH_RE, (match, body: string | undefined) => {
		if (body !== undefined) return `\n\n$$\n${body.trim()}\n$$\n\n`;
		return match.startsWith("$$") ? "\\$\\$" : match;
	});
	return display.replace(INLINE_RE, (match, body: string | undefined) =>
		body !== undefined ? `$$${body}$$` : match,
	);
}

export function normalizeMath(text: string): string {
	if (!text.includes("$")) return text;
	// Without a code delimiter, tab, or four spaces, CommonMark cannot contain code.
	if (!/[`~\t]| {4}/.test(text)) return normalizeSegment(text);
	return transformMarkdownProse(text, normalizeSegment);
}
