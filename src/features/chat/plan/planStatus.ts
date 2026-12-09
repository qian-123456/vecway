/** [B] Plan-mode state published by the bundled plan extension
 * (`extension/omp-workspace-plan.ts`) as `extension_ui_request` setStatus
 * frames under `PLAN_STATUS_KEY`, plus the `/plan-action` commands the review
 * panel sends back. */

/** setStatus key the plan extension publishes its JSON state under. */
export const PLAN_STATUS_KEY = "ompws-plan";

/** One execution model choice: an omp model role and the spec it resolves to. */
export interface PlanTier {
	role: string;
	/** `provider/model[:thinking]`. */
	spec: string;
}

export interface PlanStatus {
	enabled: boolean;
	/** "planning" until a plan file exists, then "review". */
	phase: "planning" | "review";
	/** Absolute path of the plan file. */
	planFile: string | null;
	/** Same file as the model sees it (`local://<slug>-plan.md`). */
	planUrl: string | null;
	title: string | null;
	content: string | null;
	/** Body of the previous version, when the plan was revised. */
	prevContent: string | null;
	version: number;
	/** Spec of the `plan` role used while planning. */
	planModel: string | null;
	tiers: PlanTier[];
	defaultRole: string;
	contextPercent: number | null;
	/** Context is too full to keep it while executing. */
	keepDisabled: boolean;
	/** Plan the user approved; plan mode itself is off by then (`enabled: false`). */
	approved?: ApprovedPlan | null;
}

/** handoff: runs in a fresh session; executing → completed | failed in this one. */
export type ApprovedStatus = "handoff" | "executing" | "completed" | "failed";

/** Read-only snapshot of an approved plan, persisted by the extension. */
export interface ApprovedPlan {
	planFile: string | null;
	planUrl: string | null;
	title: string | null;
	content: string;
	prevContent: string | null;
	version: number;
	status: ApprovedStatus;
	/** Stop reason when `failed`. */
	error: string | null;
	/** Present on fresh handoffs created by the desktop. */
	targetSessionId?: string | null;
	/** Only the live extension confirms this prompt was actually admitted. */
	started?: boolean;
}

export const PLAN_OFF: PlanStatus = {
	enabled: false,
	phase: "planning",
	planFile: null,
	planUrl: null,
	title: null,
	content: null,
	prevContent: null,
	version: 0,
	planModel: null,
	tiers: [],
	defaultRole: "default",
	contextPercent: null,
	keepDisabled: false,
};

const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function parseTiers(v: unknown): PlanTier[] {
	if (!Array.isArray(v)) return [];
	const out: PlanTier[] = [];
	for (const t of v) {
		if (!t || typeof t !== "object") continue;
		const { role, spec } = t as Record<string, unknown>;
		if (typeof role === "string" && typeof spec === "string") out.push({ role, spec });
	}
	return out;
}

const APPROVED_STATUSES: readonly ApprovedStatus[] = ["handoff", "executing", "completed", "failed"];

/** The approved plan an off status still carries, or null. */
function parseApproved(v: unknown): ApprovedPlan | null {
	if (!v || typeof v !== "object") return null;
	const o = v as Record<string, unknown>;
	const content = strOrNull(o.content);
	const status = APPROVED_STATUSES.find((s) => s === o.status);
	if (!content || !status) return null;
	return {
		planFile: strOrNull(o.planFile),
		planUrl: strOrNull(o.planUrl),
		title: strOrNull(o.title),
		content,
		prevContent: strOrNull(o.prevContent),
		version: typeof o.version === "number" ? o.version : 1,
		status,
		error: strOrNull(o.error),
		targetSessionId: status === "handoff" ? strOrNull(o.targetSessionId) : null,
		started: status === "executing" && o.started === true,
	};
}
/** Parse the extension's status text; null when it is not a plan status. */
export function parsePlanStatus(text: unknown): PlanStatus | null {
	if (typeof text !== "string") return null;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	if (o.v !== 1) return null;
	if (o.enabled !== true) {
		const approved = parseApproved(o.approved);
		return approved ? { ...PLAN_OFF, approved } : PLAN_OFF;
	}
	return {
		enabled: true,
		phase: o.phase === "review" ? "review" : "planning",
		planFile: strOrNull(o.planFile),
		planUrl: strOrNull(o.planUrl),
		title: strOrNull(o.title),
		content: strOrNull(o.content),
		prevContent: strOrNull(o.prevContent),
		version: typeof o.version === "number" ? o.version : 0,
		planModel: strOrNull(o.planModel),
		tiers: parseTiers(o.tiers),
		defaultRole: strOrNull(o.defaultRole) ?? "default",
		contextPercent: typeof o.contextPercent === "number" ? o.contextPercent : null,
		keepDisabled: o.keepDisabled === true,
	};
}

/** How an approved plan runs: fresh session, compacted history, or as-is. */
export type PlanExecMode = "execute" | "compact" | "keep";

/** "keep" is refused once context is nearly full; fall back to compaction. */
export function effectiveExecMode(mode: PlanExecMode, status: Pick<PlanStatus, "keepDisabled">): PlanExecMode {
	return mode === "keep" && status.keepDisabled ? "compact" : mode;
}

export interface PlanSection {
	title: string;
	/** Source range of the heading, including its line's quote/list prefix. */
	from: number;
	to: number;
}

type Container = { kind: "quote" } | { kind: "list"; contentCol: number };

interface FenceState {
	char: "`" | "~";
	len: number;
	containerDepth: number;
}

interface LineCursor {
	pos: number;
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

function peekLeadingSpaces(line: string, cursor: LineCursor): { cols: number; nextPos: number; nextCol: number } {
	let pos = cursor.pos;
	let col = cursor.col + cursor.virtualSpaces;
	let cols = cursor.virtualSpaces;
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
	return { cols, nextPos: pos, nextCol: col };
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

/** Strip Markdown inline delimiters and link targets to keep visible heading text. */
function stripInlineMarkdown(input: string): string {
	let out = "";
	let i = 0;
	while (i < input.length) {
		const ch = input[i];
		// Backslash escape of ASCII punctuation.
		if (ch === "\\" && i + 1 < input.length && isAsciiPunctuation(input.charCodeAt(i + 1))) {
			out += input[i + 1];
			i += 2;
			continue;
		}
		// Inline code span: preserve inner text verbatim without delimiters.
		if (ch === "`") {
			let openEnd = i + 1;
			while (openEnd < input.length && input[openEnd] === "`") openEnd += 1;
			const ticks = openEnd - i;
			let j = openEnd;
			let closeStart = -1;
			let closeEnd = -1;
			while (j < input.length) {
				if (input[j] === "`") {
					let runEnd = j + 1;
					while (runEnd < input.length && input[runEnd] === "`") runEnd += 1;
					if (runEnd - j === ticks) {
						closeStart = j;
						closeEnd = runEnd;
						break;
					}
					j = runEnd;
				} else {
					j += 1;
				}
			}
			if (closeEnd !== -1) {
				let inner = input.slice(openEnd, closeStart);
				if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && /[^ ]/.test(inner)) {
					inner = inner.slice(1, -1);
				}
				out += inner;
				i = closeEnd;
				continue;
			}
			out += input.slice(i, openEnd);
			i = openEnd;
			continue;
		}
		// Image or inline link: ![alt](url) / [text](url)
		if (ch === "[" || (ch === "!" && input[i + 1] === "[")) {
			const labelStart = ch === "!" ? i + 2 : i + 1;
			let depth = 1;
			let j = labelStart;
			while (j < input.length && depth > 0) {
				if (input[j] === "\\" && j + 1 < input.length) {
					j += 2;
					continue;
				}
				if (input[j] === "`") {
					let end = j + 1;
					while (end < input.length && input[end] === "`") end += 1;
					const ticks = end - j;
					let k = end;
					while (k < input.length) {
						if (input[k] === "`") {
							let r = k + 1;
							while (r < input.length && input[r] === "`") r += 1;
							if (r - k === ticks) {
								k = r;
								break;
							}
							k = r;
						} else {
							k += 1;
						}
					}
					j = k;
					continue;
				}
				if (input[j] === "[") depth += 1;
				else if (input[j] === "]") depth -= 1;
				j += 1;
			}
			if (depth === 0) {
				const labelEnd = j - 1;
				if (input[j] === "(") {
					let parenDepth = 1;
					let k = j + 1;
					while (k < input.length && parenDepth > 0) {
						if (input[k] === "\\" && k + 1 < input.length) {
							k += 2;
							continue;
						}
						if (input[k] === "(") parenDepth += 1;
						else if (input[k] === ")") parenDepth -= 1;
						k += 1;
					}
					if (parenDepth === 0) {
						out += stripInlineMarkdown(input.slice(labelStart, labelEnd));
						i = k;
						continue;
					}
				}
			}
		}
		// Inline HTML tag.
		if (ch === "<") {
			const tagMatch = input.slice(i).match(/^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>|^<!--[\s\S]*?-->/);
			if (tagMatch) {
				i += tagMatch[0].length;
				continue;
			}
		}
		// Emphasis delimiters (* or non-intraword _).
		if (ch === "*" || ch === "_") {
			let runEnd = i + 1;
			while (runEnd < input.length && input[runEnd] === ch) runEnd += 1;
			const prev = i > 0 ? input[i - 1] : "";
			const next = runEnd < input.length ? input[runEnd] : "";
			const intrawordUnderscore = ch === "_" && /\w/.test(prev) && /\w/.test(next);
			const isolated = (!prev || /\s/.test(prev)) && (!next || /\s/.test(next));
			if (!intrawordUnderscore && !isolated) {
				i = runEnd;
				continue;
			}
			out += input.slice(i, runEnd);
			i = runEnd;
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
}

function stripAtxClosingHashes(raw: string): string {
	const trimmed = raw.replace(/[ \t]+$/, "");
	const match = trimmed.match(/^(.*?)(?:^|[ \t])#+$/);
	if (match) return match[1];
	return trimmed;
}

/** Rendered level-two headings, in document order, with their source positions. */
export function planSections(md: string): PlanSection[] {
	const out: PlanSection[] = [];
	const containers: Container[] = [];
	let fence: FenceState | null = null;
	let inIndentedCode = false;
	let paraDepth = -1;
	let paraStart = -1;
	let paraParts: string[] = [];

	const resetPara = () => {
		paraDepth = -1;
		paraStart = -1;
		paraParts = [];
	};

	let lineStart = 0;
	while (lineStart <= md.length) {
		const nlIdx = md.indexOf("\n", lineStart);
		const rawEnd = nlIdx === -1 ? md.length : nlIdx;
		const lineEnd = rawEnd > lineStart && md.charCodeAt(rawEnd - 1) === 0x0d ? rawEnd - 1 : rawEnd;
		const nextStart = nlIdx === -1 ? md.length + 1 : nlIdx + 1;
		const line = md.slice(lineStart, lineEnd);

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

		if (fence && matched < fence.containerDepth) {
			fence = null;
		}
		if (matched < containers.length) {
			containers.length = matched;
			inIndentedCode = false;
			if (paraDepth > matched) resetPara();
		}

		if (fence) {
			const peek = peekLeadingSpaces(line, cursor);
			if (peek.cols <= 3 && peek.nextPos < line.length && isClosingFence(line, peek.nextPos, fence)) {
				fence = null;
			}
		} else {
			while (true) {
				if (isBlankFrom(line, cursor)) {
					resetPara();
					break;
				}
				const peek = peekLeadingSpaces(line, cursor);
				const inParagraph = paraParts.length > 0 && paraDepth === containers.length;
				if (peek.cols >= 4) {
					if (!inParagraph) {
						inIndentedCode = true;
						resetPara();
					} else {
						paraParts.push(line.slice(peek.nextPos));
					}
					break;
				}
				inIndentedCode = false;
				const rest = line.slice(peek.nextPos);

				// Setext underline for an active paragraph at the exact same container depth.
				if (inParagraph) {
					if (/^-+[ \t]*$/.test(rest)) {
						out.push({
							title: stripInlineMarkdown(paraParts.join(" ")).trim().replace(/\s+/g, " "),
							from: paraStart,
							to: lineEnd,
						});
						resetPara();
						break;
					}
					if (/^=+[ \t]*$/.test(rest)) {
						resetPara();
						break;
					}
				}

				if (rest[0] === ">") {
					containers.push({ kind: "quote" });
					cursor.pos = peek.nextPos + 1;
					cursor.col = peek.nextCol + 1;
					cursor.virtualSpaces = 0;
					advanceSpaces(line, cursor, 1);
					resetPara();
					continue;
				}

				const openedFence = matchOpeningFence(line, peek.nextPos);
				if (openedFence) {
					fence = { ...openedFence, containerDepth: containers.length };
					resetPara();
					break;
				}

				const atxMatch = rest.match(/^(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/);
				if (atxMatch) {
					resetPara();
					if (atxMatch[1].length === 2) {
						const rawTitle = stripAtxClosingHashes(atxMatch[2] ?? "");
						out.push({
							title: stripInlineMarkdown(rawTitle).trim().replace(/\s+/g, " "),
							from: lineStart,
							to: lineEnd,
						});
					}
					break;
				}

				if (/^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(rest)) {
					resetPara();
					break;
				}

				const list = matchListMarker(line, peek.nextPos, peek.nextCol, peek.cols, inParagraph);
				if (list) {
					containers.push({ kind: "list", contentCol: list.contentCol });
					cursor.pos = list.nextCursor.pos;
					cursor.col = list.nextCursor.col;
					cursor.virtualSpaces = list.nextCursor.virtualSpaces;
					resetPara();
					continue;
				}

				if (!inIndentedCode) {
					if (paraParts.length === 0 || paraDepth !== containers.length) {
						paraDepth = containers.length;
						paraStart = lineStart;
						paraParts = [rest];
					} else {
						paraParts.push(rest);
					}
				}
				break;
			}
		}

		if (nlIdx === -1) break;
		lineStart = nextStart;
	}
	return out;
}

/** Plan body without its leading `# title` line (the panel header shows it). */
export function planBody(md: string): string {
	return md.replace(/^\s*#\s+[^\n]*\n?/, "");
}

export interface DiffLine {
	kind: "same" | "add" | "del";
	text: string;
}

/** Line diff (LCS) from the previous plan version to the current one. */
export function diffPlanLines(before: string, after: string): DiffLine[] {
	const a = before.split("\n");
	const b = after.split("\n");
	const n = a.length;
	const m = b.length;
	const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			out.push({ kind: "same", text: a[i] });
			i++;
			j++;
		} else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ kind: "del", text: a[i++] });
		else out.push({ kind: "add", text: b[j++] });
	}
	while (i < n) out.push({ kind: "del", text: a[i++] });
	while (j < m) out.push({ kind: "add", text: b[j++] });
	return out;
}
