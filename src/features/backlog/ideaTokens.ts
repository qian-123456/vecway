import type { BacklogRef } from "../../lib/contracts";

// Pure token <-> text logic for ideas with inline image placeholders.
//
// Stored form (BacklogItem.text): images live inline as `[图片: path]` tags, which
// `ideaImages` / the dispatch prompt already understand. Legacy items keep images in
// `refs` (kind "image") with no tag in the text.
// Editable form: each image is a `🖼️ #N` token (N = 1-based index into `images`),
// the same inline token the chat composer uses.

export interface TokenDoc {
	text: string;
	images: string[];
	files?: string[];
}

const STORED_TAG = /\[图片:\s*([^\]]+?)\s*\]/g;
const STORED_FILE_TAG = /\[(?:文件|File)(?:\s*#\d+)?:\s*([^\]]+?)\s*\]/gu;
const DOC_TOKEN = /🖼️\s*#(\d+)/gu;

export const imageToken = (n: number): string => `🖼️ #${n}`;

/** Pattern matching one editable image token (fresh instance; has the `g` flag). */
export const imageTokenRegex = (): RegExp => new RegExp(DOC_TOKEN.source, "gu");

export const fileToken = (n: number): string => `📎 #${n}`;
export const fileTokenRegex = (): RegExp => /📎\s*#(\d+)/gu;

export type TokenSegment = { kind: "text"; value: string } | { kind: "image" | "file"; index: number; raw: string };

/** Split editable text into plain-text and image-token segments. */
export function splitTokens(text: string): TokenSegment[] {
	const out: TokenSegment[] = [];
	let last = 0;
	for (const m of text.matchAll(/(🖼️|📎)\s*#(\d+)/gu)) {
		const at = m.index ?? 0;
		if (at > last) out.push({ kind: "text", value: text.slice(last, at) });
		out.push({ kind: m[1] === "📎" ? "file" : "image", index: Number(m[2]), raw: m[0] });
		last = at + m[0].length;
	}
	if (last < text.length) out.push({ kind: "text", value: text.slice(last) });
	return out;
}

/**
 * Stored text (+ legacy image refs) → editable doc. Inline tags become tokens in order of
 * first appearance; ref images without a tag get tokens appended at the end.
 */
export function storedToDoc(stored: string, refImages: readonly string[] = []): TokenDoc {
	const images: string[] = [];
	const indexOf = (p: string) => {
		let i = images.indexOf(p);
		if (i < 0) {
			images.push(p);
			i = images.length - 1;
		}
		return i + 1;
	};
	let text = stored.replace(STORED_TAG, (_m, p: string) => imageToken(indexOf(p)));
	const extra = refImages.filter((p) => !images.includes(p));
	if (extra.length > 0) {
		const tokens = extra.map((p) => imageToken(indexOf(p))).join(" ");
		text = text.trim().length > 0 ? `${text.trimEnd()} ${tokens}` : tokens;
	}
	const files: string[] = [];
	text = text.replace(STORED_FILE_TAG, (_m, path: string) => {
		let i = files.indexOf(path);
		if (i < 0) { files.push(path); i = files.length - 1; }
		return fileToken(i + 1);
	});
	return { text, images, ...(files.length ? { files } : {}) };
}

/** Editable doc → stored text with inline `[图片: path]` tags. Tokens pointing nowhere are dropped. */
export function docToStored(doc: TokenDoc): string {
	return doc.text
		.replace(imageTokenRegex(), (_m, n: string) => {
			const p = doc.images[Number(n) - 1];
			return p ? `[图片: ${p}]` : "";
		})
		.replace(fileTokenRegex(), (_m, n: string) => {
			const path = doc.files?.[Number(n) - 1];
			return path ? `[文件: ${path}]` : "";
		})
		.trim();
}

/**
 * After a text edit: drop images whose token vanished, drop tokens that point nowhere,
 * and renumber the survivors so `#N` always equals position + 1.
 */
export function reconcileDoc(doc: TokenDoc): TokenDoc {
	let text = doc.text;
	const compact = (paths: string[], regex: RegExp, token: (n: number) => string) => {
		const used = new Set([...text.matchAll(regex)].map((m) => Number(m[1])).filter((n) => n >= 1 && n <= paths.length));
		const keep = [...used].sort((a, b) => a - b);
		const remap = new Map(keep.map((n, i) => [n, i + 1]));
		text = text.replace(regex, (_m, n: string) => { const next = remap.get(Number(n)); return next ? token(next) : ""; });
		return keep.map((n) => paths[n - 1]);
	};
	const images = compact(doc.images, imageTokenRegex(), imageToken);
	const files = compact(doc.files ?? [], fileTokenRegex(), fileToken);
	return { text, images, ...(doc.files ? { files } : {}) };
}

/** Remove image `n` (1-based): delete its tokens, then renumber the rest. */
export function removeImage(doc: TokenDoc, n: number): TokenDoc {
	const text = doc.text.replace(imageTokenRegex(), (m, k: string) => (Number(k) === n ? "" : m));
	return reconcileDoc({ ...doc, text });
}

export function removeFile(doc: TokenDoc, n: number): TokenDoc {
	return reconcileDoc({ ...doc, text: doc.text.replace(fileTokenRegex(), (m, k: string) => Number(k) === n ? "" : m) });
}

/** Paths of `image` refs (legacy storage), in order. */
export const refImagePaths = (refs: readonly BacklogRef[]): string[] =>
	refs.flatMap((r) => (r.kind === "image" && r.path ? [r.path] : []));

/** Append tokens for images that no token references (legacy drafts / buffers). */
export function ensureTokens(doc: TokenDoc): TokenDoc {
	const present = new Set([...doc.text.matchAll(imageTokenRegex())].map((m) => Number(m[1])));
	const filePresent = new Set([...doc.text.matchAll(fileTokenRegex())].map((m) => Number(m[1])));
	const missingFiles = (doc.files ?? []).flatMap((_p, i) => filePresent.has(i + 1) ? [] : [fileToken(i + 1)]);
	const missing = doc.images.flatMap((_p, i) => (present.has(i + 1) ? [] : [imageToken(i + 1)])).concat(missingFiles);
	if (missing.length === 0) return doc;
	const tokens = missing.join(" ");
	return { ...doc, text: doc.text.trim().length > 0 ? `${doc.text.trimEnd()} ${tokens}` : tokens };
}

/**
 * Insert tokens for `paths` at `caret` (already attached images are reused). Returns the new
 * doc and the caret position right after the inserted tokens.
 */
export function insertImages(doc: TokenDoc, caret: number, paths: readonly string[]): { doc: TokenDoc; caret: number } {
	return insertAttachments(doc, caret, { images: paths });
}

export function insertFiles(doc: TokenDoc, caret: number, paths: readonly string[]): { doc: TokenDoc; caret: number } {
	return insertAttachments(doc, caret, { files: paths });
}

export function insertAttachments(doc: TokenDoc, caret: number, added: { images?: readonly string[]; files?: readonly string[] }): { doc: TokenDoc; caret: number } {
	const images = [...doc.images];
	const files = [...(doc.files ?? [])];
	const tokens: string[] = [];
	const add = (paths: readonly string[], target: string[], token: (n: number) => string) => {
		for (const path of paths) {
			let i = target.indexOf(path);
			if (i < 0) { target.push(path); i = target.length - 1; }
			tokens.push(token(i + 1));
		}
	};
	add(added.images ?? [], images, imageToken);
	add(added.files ?? [], files, fileToken);
	if (!tokens.length) return { doc, caret };
	const at = Math.max(0, Math.min(caret, doc.text.length));
	const before = doc.text.slice(0, at), after = doc.text.slice(at);
	const ins = `${before && !/\s$/.test(before) ? " " : ""}${tokens.join(" ")}${after && !/^\s/.test(after) ? " " : ""}`;
	return { doc: { text: before + ins + after, images, ...(doc.files || files.length ? { files } : {}) }, caret: before.length + ins.length };
}

/**
 * Stored idea text → chat composer draft text. Each inline `[图片: path]` tag (and each legacy
 * ref image, appended at the end) becomes the composer's own `🖼️#N` token, where N comes from
 * `numberOf(path)` — the image's slot in the composer's attachment list.
 */
export function toComposerText(
	stored: string,
	refImages: readonly string[],
	numberOf: (path: string) => number,
): string {
	const seen = new Set<string>();
	const text = stored.replace(STORED_TAG, (_m, p: string) => {
		seen.add(p);
		return `🖼️#${numberOf(p)}`;
	});
	const extra = refImages.filter((p) => !seen.has(p)).map((p) => `🖼️#${numberOf(p)}`);
	return extra.length > 0 ? `${text} ${extra.join(" ")}`.trim() : text;
}

/** Every image path an item references (inline tags first, then legacy refs), deduped, in order. */
export function storedImagePaths(stored: string, refImages: readonly string[]): string[] {
	const paths = [...stored.matchAll(STORED_TAG)].map((m) => m[1]);
	return [...new Set([...paths, ...refImages])];
}
