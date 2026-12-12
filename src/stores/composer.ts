/**
 * Composer state: annotations (pills) per session and per side-chat target
 * (`sidechat:<parentId>` key), drafts, focus and prompt history (§10). [LEAD]
 */

import { create } from "zustand";
import { remapLegacyImagePath } from "../lib/paths";
import type { AttachedIdeaItem, ImageAttachment } from "../lib/contracts";
import { mergeAttachedIdeas } from "../features/backlog/attachedIdeaUtils";

export interface Annotation {
	id: string;
	source: "message" | "diff" | "doc" | "terminal";
	text: string;
	/** Rendered quote when DOM separators differ from the platform's copy text. */
	anchorText?: string;
	itemId?: string;
	/** Answer slice index; when present, occurrence is local to this slice. */
	answerPart?: number;
	/** Session whose rendered message the user actually selected. */
	anchorSessionId?: string;
	/** User item of the turn carrying a still-streaming answer. */
	annotationTurnId?: string;
	file?: string;
	lines?: string;
	comment?: string;
	/** Local image paths attached to this annotation's comment. */
	images?: string[];
	files?: string[];
	/** Free-form origin shown instead of the source kind (e.g. 「来自辅助对话：标题」). */
	label?: string;
	/** 0-based identical-match index within answerPart, or the whole message when absent. */
	occurrence?: number;
}

export interface ComposerImage {
	id: string;
	path: string;
	name?: string;
	width?: number;
	height?: number;
}

/** Non-image attachment (📎#N token): real path is serialized into the
 * outgoing prompt so omp can read the file itself. */
export interface ComposerFile {
	id: string;
	path: string;
	name?: string;
}

/** Identity is attached to the inserted text, not inferred from a sent message. */
export interface DraftIdea {
	id: string;
	start: number;
	end: number;
}

/** Exact replaced range in the previous draft, in UTF-16 textarea coordinates. */
export interface DraftEdit {
	start: number;
	end: number;
	/** Attachment numbers may be compacted after the native edit. */
	normalization?: { rawText: string; mapOffset(offset: number): number };
}

export interface ComposerState {
	/** By sessionId. */
	annotations: Record<string, Annotation[]>;
	addAnnotation(sessionId: string, a: Omit<Annotation, "id">): void;
	updateAnnotation(
		sessionId: string,
		id: string,
		patch: Partial<Annotation> | string,
	): void;
	removeAnnotation(sessionId: string, id: string): void;
	clearAnnotations(sessionId: string, ids?: readonly string[]): void;
	/**
	 * Move one annotation between lists (main composer ⇄ side-chat composer);
	 * preserves fields, assigns a fresh id.
	 */
	moveAnnotation(fromKey: string, toKey: string, id: string): void;
	/** Last-picked destination for new annotations selected in the main chat (persisted). */
	annotationTarget: AnnotationTarget;
	setAnnotationTarget(target: AnnotationTarget): void;
	/** Image attachments per session with ordered index (1, 2, 3...). */
	images: Record<string, ComposerImage[]>;
	addImage(
		sessionId: string,
		path: string,
		name?: string,
		dimensions?: { width?: number; height?: number },
	): ComposerImage;
	setImages(sessionId: string, images: ComposerImage[]): void;
	/**
	 * Attach several image paths in one step, reusing images already attached with the
	 * same path. Returns each path's 1-based index into the session's image list (the N of
	 * its `🖼️#N` token), in input order.
	 */
	attachImages(sessionId: string, paths: readonly string[]): number[];
	removeImage(sessionId: string, idOrPath: string): void;
	clearImages(sessionId: string): void;
	/** Non-image file attachments per session (📎#N tokens). */
	files: Record<string, ComposerFile[]>;
	addFile(sessionId: string, path: string, name?: string): ComposerFile;
	setFiles(sessionId: string, files: ComposerFile[]): void;
	removeFile(sessionId: string, idOrPath: string): void;
	clearFiles(sessionId: string): void;
	/** Discrete attached backlog ideas per session (editable in-place). */
	attachedIdeas: Record<string, AttachedIdeaItem[]>;
	addAttachedIdeas(sessionId: string, items: readonly AttachedIdeaItem[]): void;
	updateAttachedIdea(sessionId: string, id: string, patch: { text: string; images: string[]; files?: string[] }): void;
	removeAttachedIdea(sessionId: string, id: string): void;
	restoreAttachedIdea(sessionId: string, item: AttachedIdeaItem, index: number): void;
	setAttachedIdeas(sessionId: string, items: AttachedIdeaItem[]): void;
	/** Optional per-session override for the attached-ideas dispatch prompt preset ID. */
	ideaDispatchPresetId: Record<string, string>;
	setIdeaDispatchPreset(sessionId: string, presetId: string | null): void;
	/** Whole-composer collapse state per session (session-local, not persisted). */
	collapsed: Record<string, boolean>;
	setCollapsed(sessionId: string, collapsed: boolean): void;
	/** Drafts per session so switching sessions does not lose typed input. */
	drafts: Record<string, string>;
	draftIdeas: Record<string, DraftIdea[]>;
	/** Added ranges use new coordinates; consumedPrefix is an exact send boundary.
	 * Edits use the previous suffix's coordinates; null means unknown (discard existing IDs). */
	setDraft(sessionId: string, text: string, addedIdeas?: readonly DraftIdea[], consumedPrefix?: number, edit?: DraftEdit | null): void;
	clearDraft(sessionId: string): void;
	/** Soft dismissible hint shown above the composer when a template is prefilled (never sent). */
	prefillHints: Record<string, string | null>;
	setPrefillHint(sessionId: string, hint: string | null): void;
	/** Side-chat input drafts keyed by parent sessionId. */
	sideChatDrafts: Record<string, string>;
	setSideChatDraft: (parentId: string, text: string) => void;
	clearSideChatDraft: (parentId: string) => void;
	/** Prompt history across inputs. */
	history: string[];
	pushHistory(entry: string): void;
	clearHistory(): void;
	/** Nonce to trigger composer textarea auto-focus by sessionId. */
	focusNonce: Record<string, number>;
	focusComposer(sessionId: string): void;
	/** Drop every draft / annotation / attachment / attached idea of one session. */
	clearSession(sessionId: string): void;
	/** Drop every draft / annotation / attachment of sessions that were deleted. */
	pruneSessions(ids: readonly string[]): void;
}
const STORAGE_KEY_HISTORY = "ompws:composer-history";
const MAX_HISTORY = 20;

function loadHistory(): string[] {
	try {
		if (typeof localStorage === "undefined") return [];
		const raw = localStorage.getItem(STORAGE_KEY_HISTORY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed)) {
			return parsed
				.filter((x): x is string => typeof x === "string")
				.slice(-MAX_HISTORY);
		}
	} catch {
		/* storage unavailable */
	}
	return [];
}

function saveHistory(history: string[]): void {
	try {
		if (typeof localStorage === "undefined") return;
		localStorage.setItem(
			STORAGE_KEY_HISTORY,
			JSON.stringify(history.slice(-MAX_HISTORY)),
		);
	} catch {
		/* quota exceeded */
	}
}

const STORAGE_KEY_DRAFTS = "omp_composer_drafts";
const STORAGE_KEY_SIDECHAT_DRAFTS = "omp_sidechat_drafts";
const STORAGE_KEY_ANNOTATION_TARGET = "ompws:annotation-target";

/** Destination of an annotation selected in the main chat. */
export type AnnotationTarget = "main" | "sidechat";

function loadAnnotationTarget(): AnnotationTarget {
	try {
		if (typeof localStorage === "undefined") return "main";
		return localStorage.getItem(STORAGE_KEY_ANNOTATION_TARGET) === "sidechat" ? "sidechat" : "main";
	} catch {
		return "main";
	}
}

/** Store key holding staged side-chat annotations of a parent session. */
export const sideChatAnnKey = (parentId: string): string =>
	`sidechat:${parentId}`;

/** Load a string->string map; empty values are dropped. */
function loadMap(key: string): Record<string, string> {
	try {
		if (typeof localStorage === "undefined") return {};
		const raw = localStorage.getItem(key);
		if (!raw) return {};
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (typeof v === "string" && v) out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

function loadComposerDrafts(): Pick<ComposerState, "drafts" | "draftIdeas"> {
	const drafts: Record<string, string> = {};
	const draftIdeas: Record<string, DraftIdea[]> = {};
	try {
		const values: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY_DRAFTS) ?? "{}");
		if (values && typeof values === "object" && !Array.isArray(values)) {
			for (const [id, value] of Object.entries(values)) {
				if (typeof value === "string" && value) drafts[id] = value;
				else if (value && typeof value.text === "string" && value.text) {
					drafts[id] = value.text;
					if (Array.isArray(value.ideas)) {
						draftIdeas[id] = value.ideas.filter((idea: DraftIdea | null) =>
							idea && typeof idea.id === "string" && Number.isInteger(idea.start)
							&& Number.isInteger(idea.end) && idea.start >= 0
							&& idea.start < idea.end && idea.end <= value.text.length);
					}
				}
			}
		}
	} catch { /* storage unavailable */ }
	return { drafts, draftIdeas };
}

const DRAFT_PERSIST_DEBOUNCE_MS = 250;
let draftPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingDraftSnapshot: {
	drafts: Record<string, string>;
	draftIdeas: Record<string, DraftIdea[]>;
} | null = null;
let sideChatPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSideChatDrafts: Record<string, string> | null = null;

function cancelDraftPersistTimer(): void {
	if (draftPersistTimer !== null) {
		clearTimeout(draftPersistTimer);
		draftPersistTimer = null;
	}
	pendingDraftSnapshot = null;
}

function cancelSideChatPersistTimer(): void {
	if (sideChatPersistTimer !== null) {
		clearTimeout(sideChatPersistTimer);
		sideChatPersistTimer = null;
	}
	pendingSideChatDrafts = null;
}

function scheduleSaveComposerDrafts(
	drafts: Record<string, string>,
	draftIdeas: Record<string, DraftIdea[]>,
): void {
	pendingDraftSnapshot = { drafts, draftIdeas };
	if (draftPersistTimer !== null) clearTimeout(draftPersistTimer);
	draftPersistTimer = setTimeout(() => {
		draftPersistTimer = null;
		const snap = pendingDraftSnapshot;
		pendingDraftSnapshot = null;
		if (snap) saveComposerDrafts(snap.drafts, snap.draftIdeas);
	}, DRAFT_PERSIST_DEBOUNCE_MS);
}

function scheduleSaveSideChatDrafts(sideChatDrafts: Record<string, string>): void {
	pendingSideChatDrafts = sideChatDrafts;
	if (sideChatPersistTimer !== null) clearTimeout(sideChatPersistTimer);
	sideChatPersistTimer = setTimeout(() => {
		sideChatPersistTimer = null;
		const snap = pendingSideChatDrafts;
		pendingSideChatDrafts = null;
		if (snap) saveMap(STORAGE_KEY_SIDECHAT_DRAFTS, snap);
	}, DRAFT_PERSIST_DEBOUNCE_MS);
}

/** Flush any debounced draft persistence to localStorage immediately. */
export function flushPendingDraftPersistence(): void {
	if (draftPersistTimer !== null) {
		clearTimeout(draftPersistTimer);
		draftPersistTimer = null;
	}
	if (pendingDraftSnapshot) {
		const snap = pendingDraftSnapshot;
		pendingDraftSnapshot = null;
		saveComposerDrafts(snap.drafts, snap.draftIdeas);
	}
	if (sideChatPersistTimer !== null) {
		clearTimeout(sideChatPersistTimer);
		sideChatPersistTimer = null;
	}
	if (pendingSideChatDrafts) {
		const snap = pendingSideChatDrafts;
		pendingSideChatDrafts = null;
		saveMap(STORAGE_KEY_SIDECHAT_DRAFTS, snap);
	}
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
	window.addEventListener("beforeunload", flushPendingDraftPersistence);
	window.addEventListener("pagehide", flushPendingDraftPersistence);
}

function saveComposerDrafts(drafts: Record<string, string>, draftIdeas: Record<string, DraftIdea[]>): void {
	try {
		const values: Record<string, string | { text: string; ideas: DraftIdea[] }> = {};
		for (const [id, text] of Object.entries(drafts)) {
			if (!text) continue;
			const ideas = draftIdeas[id];
			values[id] = ideas?.length ? { text, ideas } : text;
		}
		globalThis.localStorage?.setItem(STORAGE_KEY_DRAFTS, JSON.stringify(values));
	} catch { /* storage unavailable */ }
}

/** Translate an edit in UTF-16 textarea coordinates. Removed ranges do not
 * attach to new text replacing them, even if it resembles an earlier idea. */
function remapDraftIdeas(ideas: DraftIdea[], before: string, after: string, edit?: DraftEdit): DraftIdea[] {
	if (!edit && before === after) return ideas;
	if (!after.trim()) return [];
	const raw = edit?.normalization?.rawText ?? after;
	let start = edit?.start ?? 0;
	let cut = edit?.end ?? before.length;
	let insert = raw.length + cut - before.length;
	if (!edit) {
		const limit = Math.min(before.length, raw.length);
		while (start < limit && before[start] === raw[start]) start++;
		while (cut > start && insert > start && before[cut - 1] === raw[insert - 1]) {
			cut--;
			insert--;
		}
	}
	const delta = insert - cut;
	const mapOffset = edit?.normalization?.mapOffset;
	return ideas.flatMap((idea) => {
		let { start: from, end } = idea;
		if (end <= start) { /* entirely before the edit */ }
		else if (from >= cut) {
			from += delta;
			end += delta;
		} else if (from >= start && end <= cut) return [];
		else if (from <= start && end >= cut) end += delta;
		else if (from < start) end = start;
		else {
			from = insert;
			end += delta;
		}
		if (mapOffset) {
			from = mapOffset(from);
			end = mapOffset(end);
		}
		if (end <= from) return [];
		if (from === idea.start && end === idea.end && (idea.end <= start || idea.start >= cut)) return [idea];
		return after.slice(from, end).trim() ? [{ ...idea, start: from, end }] : [];
	});
}

function saveMap(key: string, map: Record<string, string>): void {
	try {
		if (typeof localStorage === "undefined") return;
		const compact: Record<string, string> = {};
		for (const [k, v] of Object.entries(map)) if (v) compact[k] = v;
		localStorage.setItem(key, JSON.stringify(compact));
	} catch {
		/* storage unavailable */
	}
}

const STORAGE_KEY_IMAGES = "omp_composer_images";

function loadImages(): Record<string, ComposerImage[]> {
	try {
		if (typeof localStorage === "undefined") return {};
		const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY_IMAGES) ?? "{}");
		if (!parsed || typeof parsed !== "object") return {};
		const out: Record<string, ComposerImage[]> = {};
		for (const [sid, list] of Object.entries(parsed as Record<string, unknown>)) {
			if (!Array.isArray(list)) continue;
			const imgs = list
				.filter(
					(i): i is ComposerImage =>
						!!i && typeof i.id === "string" && typeof i.path === "string",
				)
				.map((i) => ({ ...i, path: remapLegacyImagePath(i.path) }));
			if (imgs.length > 0) out[sid] = imgs;
		}
		return out;
	} catch {
		return {};
	}
}

function saveImages(images: Record<string, ComposerImage[]>): void {
	try {
		if (typeof localStorage === "undefined") return;
		const compact: Record<string, ComposerImage[]> = {};
		for (const [sid, list] of Object.entries(images)) if (list.length > 0) compact[sid] = list;
		localStorage.setItem(STORAGE_KEY_IMAGES, JSON.stringify(compact));
	} catch {
		// quota / private mode: attachments stay in memory only
	}
}

const initialImages = loadImages();

const STORAGE_KEY_FILES = "omp_composer_files";

function loadFiles(): Record<string, ComposerFile[]> {
	try {
		if (typeof localStorage === "undefined") return {};
		const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY_FILES) ?? "{}");
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, ComposerFile[]> = {};
		for (const [sid, list] of Object.entries(parsed as Record<string, unknown>)) {
			if (!Array.isArray(list)) continue;
			const files = list.filter(
				(f): f is ComposerFile =>
					!!f && typeof f.id === "string" && typeof f.path === "string",
			);
			if (files.length > 0) out[sid] = files;
		}
		return out;
	} catch {
		return {};
	}
}

function saveFiles(files: Record<string, ComposerFile[]>): void {
	try {
		if (typeof localStorage === "undefined") return;
		const compact: Record<string, ComposerFile[]> = {};
		for (const [sid, list] of Object.entries(files)) if (list.length > 0) compact[sid] = list;
		localStorage.setItem(STORAGE_KEY_FILES, JSON.stringify(compact));
	} catch {
		// quota / private mode: attachments stay in memory only
	}
}

const initialFiles = loadFiles();

const STORAGE_KEY_ATTACHED_IDEAS = "omp_composer_attached_ideas";

function loadAttachedIdeas(): Record<string, AttachedIdeaItem[]> {
	try {
		if (typeof localStorage === "undefined") return {};
		const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY_ATTACHED_IDEAS) ?? "{}");
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, AttachedIdeaItem[]> = {};
		for (const [sid, list] of Object.entries(parsed as Record<string, unknown>)) {
			if (!Array.isArray(list)) continue;
			const ideas = list
				.filter(
					(item): item is AttachedIdeaItem =>
						!!item &&
						typeof item === "object" &&
						typeof (item as AttachedIdeaItem).id === "string" &&
						((item as AttachedIdeaItem).kind === "idea" || (item as AttachedIdeaItem).kind === "bug") &&
						typeof (item as AttachedIdeaItem).text === "string" &&
						Array.isArray((item as AttachedIdeaItem).images),
				)
				.map((item) => ({
					id: item.id,
					kind: item.kind,
					text: item.text,
					images: item.images
						.filter((p): p is string => typeof p === "string")
						.map((p) => remapLegacyImagePath(p)),
				}));
			if (ideas.length > 0) out[sid] = ideas;
		}
		return out;
	} catch {
		return {};
	}
}

function saveAttachedIdeas(attachedIdeas: Record<string, AttachedIdeaItem[]>): void {
	try {
		if (typeof localStorage === "undefined") return;
		const compact: Record<string, AttachedIdeaItem[]> = {};
		for (const [sid, list] of Object.entries(attachedIdeas)) {
			if (list.length > 0) compact[sid] = list;
		}
		localStorage.setItem(STORAGE_KEY_ATTACHED_IDEAS, JSON.stringify(compact));
	} catch {
		// quota / private mode: attached ideas stay in memory only
	}
}

const initialAttachedIdeas = loadAttachedIdeas();
// Restored ids are `cimg-N` / `cfile-N`: continue numbering past them.
let nextId =
	1 +
	Math.max(
		0,
		...Object.values(initialImages).flatMap((l) =>
			l.map((i) => Number(/^cimg-(\d+)$/.exec(i.id)?.[1] ?? 0)),
		),
		...Object.values(initialFiles).flatMap((l) =>
			l.map((f) => Number(/^cfile-(\d+)$/.exec(f.id)?.[1] ?? 0)),
		),
	);

export const useComposer = create<ComposerState>((set, get) => ({
	annotations: {},
	addAnnotation: (sessionId, a) =>
		set((s) => ({
			annotations: {
				...s.annotations,
				[sessionId]: [
					...(s.annotations[sessionId] ?? []),
					{ ...a, id: `ann-${nextId++}` },
				],
			},
			...(s.collapsed[sessionId] ? { collapsed: { ...s.collapsed, [sessionId]: false } } : {}),
		})),
	updateAnnotation: (sessionId, id, patch) =>
		set((s) => {
			const updateObj = typeof patch === "string" ? { comment: patch } : patch;
			return {
				annotations: {
					...s.annotations,
					[sessionId]: (s.annotations[sessionId] ?? []).map((a) =>
						a.id === id ? { ...a, ...updateObj } : a,
					),
				},
			};
		}),
	removeAnnotation: (sessionId, id) =>
		set((s) => ({
			annotations: {
				...s.annotations,
				[sessionId]: (s.annotations[sessionId] ?? []).filter(
					(a) => a.id !== id,
				),
			},
		})),
	clearAnnotations: (sessionId, ids) =>
		set((s) => {
			const list = s.annotations[sessionId];
			if (!ids) {
				if (!list?.length) return s;
				return { annotations: { ...s.annotations, [sessionId]: [] } };
			}
			if (!list?.length || ids.length === 0) return s;
			const drop = new Set(ids);
			const next = list.filter((a) => !drop.has(a.id));
			if (next.length === list.length) return s;
			return { annotations: { ...s.annotations, [sessionId]: next } };
		}),
	moveAnnotation: (fromKey, toKey, id) =>
		set((s) => {
			if (fromKey === toKey) return s;
			const from = s.annotations[fromKey] ?? [];
			const moved = from.find((a) => a.id === id);
			if (!moved) return s;
			return {
				annotations: {
					...s.annotations,
					[fromKey]: from.filter((a) => a.id !== id),
					[toKey]: [...(s.annotations[toKey] ?? []), { ...moved, id: `ann-${nextId++}` }],
				},
				...(s.collapsed[toKey] ? { collapsed: { ...s.collapsed, [toKey]: false } } : {}),
			};
		}),
	annotationTarget: loadAnnotationTarget(),
	setAnnotationTarget: (target) =>
		set((s) => {
			if (s.annotationTarget === target) return s;
			try {
				localStorage.setItem(STORAGE_KEY_ANNOTATION_TARGET, target);
			} catch {
				/* storage unavailable */
			}
			return { annotationTarget: target };
		}),
	images: initialImages,
	addImage: (sessionId, path, name, dimensions) => {
		const img: ComposerImage = {
			id: `cimg-${nextId++}`,
			path,
			name,
			width: dimensions?.width,
			height: dimensions?.height,
		};
		set((s) => ({
			images: {
				...s.images,
				[sessionId]: [...(s.images[sessionId] ?? []), img],
			},
		}));
		return img;
	},
	setImages: (sessionId, images) =>
		set((s) => ({
			images: { ...s.images, [sessionId]: images },
		})),
	attachImages: (sessionId, paths) => {
		const list = [...(get().images[sessionId] ?? [])];
		const numbers = paths.map((path) => {
			let at = list.findIndex((i) => i.path === path);
			if (at < 0) {
				list.push({ id: `cimg-${nextId++}`, path });
				at = list.length - 1;
			}
			return at + 1;
		});
		set((s) => ({ images: { ...s.images, [sessionId]: list } }));
		return numbers;
	},
	removeImage: (sessionId, idOrPath) =>
		set((s) => ({
			images: {
				...s.images,
				[sessionId]: (s.images[sessionId] ?? []).filter(
					(img) => img.id !== idOrPath && img.path !== idOrPath,
				),
			},
		})),
	clearImages: (sessionId) =>
		set((s) => ({
			images: { ...s.images, [sessionId]: [] },
		})),
	files: initialFiles,
	addFile: (sessionId, path, name) => {
		const file: ComposerFile = {
			id: `cfile-${nextId++}`,
			path,
			name,
		};
		set((s) => ({
			files: {
				...s.files,
				[sessionId]: [...(s.files[sessionId] ?? []), file],
			},
		}));
		return file;
	},
	setFiles: (sessionId, files) =>
		set((s) => ({
			files: { ...s.files, [sessionId]: files },
		})),
	removeFile: (sessionId, idOrPath) =>
		set((s) => ({
			files: {
				...s.files,
				[sessionId]: (s.files[sessionId] ?? []).filter(
					(f) => f.id !== idOrPath && f.path !== idOrPath,
				),
			},
		})),
	clearFiles: (sessionId) =>
		set((s) => ({
			files: { ...s.files, [sessionId]: [] },
		})),
	attachedIdeas: initialAttachedIdeas,
	addAttachedIdeas: (sessionId, items) => {
		if (items.length === 0) return;
		set((s) => {
			const merged = mergeAttachedIdeas(s.attachedIdeas[sessionId] ?? [], items);
			return {
				attachedIdeas: { ...s.attachedIdeas, [sessionId]: merged },
				collapsed: { ...s.collapsed, [sessionId]: false },
			};
		});
	},
	updateAttachedIdea: (sessionId, id, patch) =>
		set((s) => {
			const list = s.attachedIdeas[sessionId];
			if (!list?.length) return s;
			let changed = false;
			const next = list.map((item) => {
				if (item.id !== id) return item;
				changed = true;
				return { ...item, text: patch.text, images: [...patch.images], ...(patch.files !== undefined ? { files: [...patch.files] } : {}) };
			});
			return changed ? { attachedIdeas: { ...s.attachedIdeas, [sessionId]: next } } : s;
		}),
	removeAttachedIdea: (sessionId, id) =>
		set((s) => {
			const list = s.attachedIdeas[sessionId];
			if (!list?.length) return s;
			const next = list.filter((item) => item.id !== id);
			if (next.length === list.length) return s;
			const attachedIdeas = { ...s.attachedIdeas };
			if (next.length > 0) attachedIdeas[sessionId] = next;
			else delete attachedIdeas[sessionId];
			return { attachedIdeas };
		}),
	restoreAttachedIdea: (sessionId, item, index) =>
		set((s) => {
			const list = s.attachedIdeas[sessionId] ?? [];
			if (list.some((existing) => existing.id === item.id)) {
				return s.collapsed[sessionId]
					? { collapsed: { ...s.collapsed, [sessionId]: false } }
					: s;
			}
			const clamped = Math.max(0, Math.min(index, list.length));
			const next = [...list];
			next.splice(clamped, 0, item);
			return {
				attachedIdeas: { ...s.attachedIdeas, [sessionId]: next },
				collapsed: { ...s.collapsed, [sessionId]: false },
			};
		}),
	setAttachedIdeas: (sessionId, items) =>
		set((s) => {
			const attachedIdeas = { ...s.attachedIdeas };
			if (items.length > 0) attachedIdeas[sessionId] = items;
			else delete attachedIdeas[sessionId];
			return { attachedIdeas };
		}),
	ideaDispatchPresetId: {},
	setIdeaDispatchPreset: (sessionId, presetId) =>
		set((s) => {
			const next = { ...s.ideaDispatchPresetId };
			const trimmed = presetId?.trim();
			if (trimmed) next[sessionId] = trimmed;
			else delete next[sessionId];
			return { ideaDispatchPresetId: next };
		}),
	collapsed: {},
	setCollapsed: (sessionId, collapsed) =>
		set((s) => {
			if (Boolean(s.collapsed[sessionId]) === collapsed) return s;
			const next = { ...s.collapsed };
			if (collapsed) next[sessionId] = true;
			else delete next[sessionId];
			return { collapsed: next };
		}),
	...loadComposerDrafts(),
	setDraft: (sessionId, text, addedIdeas, consumedPrefix = 0, edit) =>
		set((s) => {
			const previous = s.drafts[sessionId] ?? "";
			const drafts = { ...s.drafts, [sessionId]: text };
			let draftIdeas = s.draftIdeas;
			let existing = s.draftIdeas[sessionId];
			if (existing?.length || addedIdeas?.length) {
				if (existing?.length && consumedPrefix > 0) {
					existing = existing.filter((idea) => idea.start >= consumedPrefix).map((idea) => ({
						...idea, start: idea.start - consumedPrefix, end: idea.end - consumedPrefix,
					}));
				}
				const adjusted = existing?.length && edit !== null
					? remapDraftIdeas(existing, previous.slice(consumedPrefix), text, edit)
					: [];
				const next = addedIdeas?.length ? [...adjusted, ...addedIdeas] : adjusted;
				draftIdeas = { ...draftIdeas };
				if (next.length) draftIdeas[sessionId] = next;
				else delete draftIdeas[sessionId];
			}
			scheduleSaveComposerDrafts(drafts, draftIdeas);
			return { drafts, draftIdeas };
		}),
	clearDraft: (sessionId) => {
		get().setDraft(sessionId, "");
		cancelDraftPersistTimer();
		const s = get();
		saveComposerDrafts(s.drafts, s.draftIdeas);
	},
	sideChatDrafts: loadMap(STORAGE_KEY_SIDECHAT_DRAFTS),
	setSideChatDraft: (parentId, text) =>
		set((s) => {
			const sideChatDrafts = { ...s.sideChatDrafts, [parentId]: text };
			scheduleSaveSideChatDrafts(sideChatDrafts);
			return { sideChatDrafts };
		}),
	clearSideChatDraft: (parentId) =>
		set((s) => {
			const sideChatDrafts = { ...s.sideChatDrafts, [parentId]: "" };
			cancelSideChatPersistTimer();
			saveMap(STORAGE_KEY_SIDECHAT_DRAFTS, sideChatDrafts);
			return { sideChatDrafts };
		}),
	history: loadHistory(),
	pushHistory: (entry) => {
		const trimmed = entry.trim();
		if (!trimmed) return;
		set((s) => {
			if (s.history[s.history.length - 1] === trimmed) return s;
			const next = [...s.history, trimmed].slice(-MAX_HISTORY);
			saveHistory(next);
			return { history: next };
		});
	},
	clearHistory: () => {
		saveHistory([]);
		set({ history: [] });
	},
	focusNonce: {},
	focusComposer: (sessionId) =>
		set((s) => ({
			focusNonce: {
				...s.focusNonce,
				[sessionId]: (s.focusNonce[sessionId] ?? 0) + 1,
			},
			...(s.collapsed[sessionId] ? { collapsed: { ...s.collapsed, [sessionId]: false } } : {}),
		})),
	prefillHints: {},
	setPrefillHint: (sessionId, hint) =>
		set((s) => ({
			prefillHints: { ...s.prefillHints, [sessionId]: hint },
		})),
	clearSession: (sessionId) =>
		set((s) => {
			const stripOne = <T>(m: Record<string, T>): Record<string, T> => {
				if (!(sessionId in m)) return m;
				const next = { ...m };
				delete next[sessionId];
				return next;
			};
			const drafts = stripOne(s.drafts);
			const draftIdeas = stripOne(s.draftIdeas);
			if (drafts !== s.drafts || draftIdeas !== s.draftIdeas) {
				cancelDraftPersistTimer();
				saveComposerDrafts(drafts, draftIdeas);
			}
			return {
				annotations: stripOne(s.annotations),
				images: stripOne(s.images),
				files: stripOne(s.files),
				attachedIdeas: stripOne(s.attachedIdeas),
				collapsed: stripOne(s.collapsed),
				prefillHints: stripOne(s.prefillHints),
				drafts,
				draftIdeas,
				focusNonce: stripOne(s.focusNonce),
			};
		}),
	pruneSessions: (ids) =>
		set((s) => {
			// A removed session's own keys plus its staged side-chat annotations.
			const gone = new Set(ids.flatMap((id) => [id, sideChatAnnKey(id)]));
			const strip = <T>(m: Record<string, T>): Record<string, T> => {
				if (!Object.keys(m).some((k) => gone.has(k))) return m;
				return Object.fromEntries(Object.entries(m).filter(([k]) => !gone.has(k)));
			};
			const drafts = strip(s.drafts);
			const draftIdeas = strip(s.draftIdeas);
			const sideChatDrafts = strip(s.sideChatDrafts);
			if (drafts !== s.drafts || draftIdeas !== s.draftIdeas) {
				cancelDraftPersistTimer();
				saveComposerDrafts(drafts, draftIdeas);
			}
			if (sideChatDrafts !== s.sideChatDrafts) {
				cancelSideChatPersistTimer();
				saveMap(STORAGE_KEY_SIDECHAT_DRAFTS, sideChatDrafts);
			}
			return {
				annotations: strip(s.annotations),
				images: strip(s.images),
				files: strip(s.files),
				attachedIdeas: strip(s.attachedIdeas),
				collapsed: strip(s.collapsed),
				prefillHints: strip(s.prefillHints),
				drafts,
				draftIdeas,
				sideChatDrafts,
				focusNonce: strip(s.focusNonce),
			};
		}),
}));

/** Persist attachments with the drafts: a restored `🖼️#N` draft must still know its paths. */
let lastSavedImages = useComposer.getState().images;
useComposer.subscribe((s) => {
	if (s.images === lastSavedImages) return;
	lastSavedImages = s.images;
	saveImages(s.images);
});

let lastSavedFiles = useComposer.getState().files;
useComposer.subscribe((s) => {
	if (s.files === lastSavedFiles) return;
	lastSavedFiles = s.files;
	saveFiles(s.files);
});

let lastSavedAttachedIdeas = useComposer.getState().attachedIdeas;
useComposer.subscribe((s) => {
	if (s.attachedIdeas === lastSavedAttachedIdeas) return;
	lastSavedAttachedIdeas = s.attachedIdeas;
	saveAttachedIdeas(s.attachedIdeas);
});

/**
 * Render the composer text plus annotation pills as markdown quote blocks,
 * numbered [1]..[n]. Diff comments render as "文件 path 第 lines 行：comment".
 */
const IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;

function isImageAnnotation(a: Annotation): boolean {
	return (
		(!!a.file && IMAGE_FILE_RE.test(a.file)) ||
		!!a.text?.startsWith("[图片:") ||
		!!a.text?.startsWith("[Image #")
	);
}

/**
 * Outgoing attachments for the images owned by `anns` (deduped by path, also
 * against `existing` composer attachments). Numbered markers share the same
 * image slots as `formatWithAnnotations`, so
 * the payload and the text point at the same image. Senders MUST append this to
 * their own `ImageAttachment[]` and pass the same annotation list to
 * `formatWithAnnotations`; the images stay on the annotation (never copied into
 * the composer's image list), so deleting the annotation releases them.
 */
export function annotationImageAttachments(
	anns: readonly Annotation[],
	existing: ReadonlyArray<{ path?: string | null }> = [],
): ImageAttachment[] {
	const seen = new Set(existing.map((i) => i.path).filter((p): p is string => !!p));
	const out: ImageAttachment[] = [];
	for (const a of anns) {
		if (isImageAnnotation(a)) continue;
		for (const path of a.images ?? []) {
			if (seen.has(path)) continue;
			seen.add(path);
			out.push({ id: `annimg-${out.length + 1}-${path}`, path, marker: `[Image #${existing.length + out.length + 1}]` });
		}
	}
	return out;
}

export function formatWithAnnotations(
	text: string,
	anns: Annotation[],
	options?: {
		baseImages?: ReadonlyArray<{ path?: string | null }>;
		baseFiles?: ReadonlyArray<{ path?: string | null }>;
	},
): string {
	const nonImageAnns = anns.filter((a) => !isImageAnnotation(a));
	if (nonImageAnns.length === 0) return text;
	const slots = (base: ReadonlyArray<{ path?: string | null }>, paths: string[]) => {
		const map = new Map<string, number>();
		base.forEach((item, i) => { if (item.path && !map.has(item.path)) map.set(item.path, i + 1); });
		let next = base.length + 1;
		for (const path of paths) if (!map.has(path)) map.set(path, next++);
		return map;
	};
	const imageSlots = slots(options?.baseImages ?? [], nonImageAnns.flatMap((a) => a.images ?? []));
	const fileSlots = slots(options?.baseFiles ?? [], nonImageAnns.flatMap((a) => a.files ?? []));
	const blocks = nonImageAnns.map((a, i) => {
		const n = i + 1;
		const lines: string[] = [];
		const referencedImages = new Set<string>();
		const referencedFiles = new Set<string>();
		let comment = (a.comment ?? "").replace(/(🖼️|📎)\s*#(\d+)/gu, (token, kind: string, rawNum: string) => {
			const image = kind === "🖼️";
			const path = (image ? a.images : a.files)?.[Number(rawNum) - 1];
			if (!path) return token;
			(image ? referencedImages : referencedFiles).add(path);
			return image ? `[Image #${imageSlots.get(path)}: ${path}]` : `[文件 #${fileSlots.get(path)}: ${path}]`;
		});
		const refs = [
			...[...new Set(a.images ?? [])].filter((path) => !referencedImages.has(path))
				.map((path) => `[Image #${imageSlots.get(path)}: ${path}]`),
			...[...new Set(a.files ?? [])].filter((path) => !referencedFiles.has(path))
				.map((path) => `[文件 #${fileSlots.get(path)}: ${path}]`),
		];
		comment = [comment, ...refs].filter(Boolean).join(" ");
		if (a.source === "diff" && a.file) {
			const where = a.lines ? ` 第 ${a.lines} 行` : "";
			lines.push(`[${n}] 文件 ${a.file}${where}：${comment}`.trimEnd());
		} else {
			const loc = a.file
				? ` (${a.file}${a.lines ? ` ${a.lines}` : ""})`
				: a.label
					? ` (${a.label})`
					: "";
			lines.push(`[${n}]${loc}`.trimEnd());
		}
		if (a.text) {
			for (const line of a.text.split("\n")) {
				lines.push(`> ${line}`);
			}
		}
		if (comment && !(a.source === "diff" && a.file)) {
			lines.push(`批注：${comment}`);
		}
		return lines.join("\n");
	});
	const body = text.trimEnd();
	return body ? `${blocks.join("\n\n")}\n\n${body}` : blocks.join("\n\n");
}
