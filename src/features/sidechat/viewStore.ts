/**
 * Side-chat panel view state, per parent session: which side chats are open
 * as right-panel tabs (`openTabs`, in display order) and which one is showing
 * (`openChild`). A tab id is either a real session id or a blank new-chat id
 * (`new:<n>`, no backend session until the user sends the first message).
 * Persisted so tabs survive panel collapse/expand and app restarts. Drafts of
 * blank tabs live in `useComposer.sideChatDrafts` keyed by the blank id. [LEAD]
 */

import { create } from "zustand";
import type { ImageAttachment } from "../../lib/contracts";
import { type ComposerFile, type ComposerImage, sideChatAnnKey, useComposer } from "../../stores/composer";
import { useUi } from "../../stores/ui";

const STORAGE_KEY = "omp_sidechat_open_child";
const TABS_STORAGE_KEY = "omp_sidechat_open_tabs";

/** Load active ids before reconciling them with the restored composers. */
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

/** Blank ids are the only link from unsent drafts to their parent. */
function loadTabs(key: string): Record<string, string[]> {
	try {
		if (typeof localStorage === "undefined") return {};
		const raw = localStorage.getItem(key);
		if (!raw) return {};
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return {};
		const out: Record<string, string[]> = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (!Array.isArray(v)) continue;
			const ids = [...new Set(v.filter((x): x is string => typeof x === "string" && !!x))];
			if (ids.length > 0) out[k] = ids;
		}
		return out;
	} catch {
		return {};
	}
}

function save(key: string, value: Record<string, unknown>): void {
	try {
		if (typeof localStorage === "undefined") return;
		localStorage.setItem(key, JSON.stringify(value));
	} catch {
		/* storage unavailable */
	}
}

/** Blank (not yet created) side-chat tab ids start with this prefix. */
export const NEW_TAB_PREFIX = "new:";

export const isBlankTab = (id: string): boolean => id.startsWith(NEW_TAB_PREFIX);

/** A fresh blank tab id, unique across reloads. */
export const newBlankTabId = (): string => `${NEW_TAB_PREFIX}${crypto.randomUUID()}`;

/** Append `id` to `tabs` unless already present (new tabs go last). */
export function withTab(tabs: readonly string[], id: string): string[] {
	return tabs.includes(id) ? [...tabs] : [...tabs, id];
}

/** Replace tab `from` with `to` in place (blank tab bound to its new session). */
export function replaceTab(tabs: readonly string[], from: string, to: string): string[] {
	if (!tabs.includes(from)) return withTab(tabs, to);
	const swapped = tabs.map((t) => (t === from ? to : t));
	return swapped.filter((t, i) => swapped.indexOf(t) === i);
}

/**
 * Close tab `id`. If it was the active one, activate its right neighbour,
 * else its left neighbour, else none.
 */
export function closeTabResult(
	tabs: readonly string[],
	active: string | null,
	id: string,
): { tabs: string[]; active: string | null } {
	const idx = tabs.indexOf(id);
	if (idx < 0) return { tabs: [...tabs], active: active === id ? null : active };
	const next = tabs.filter((t) => t !== id);
	return {
		tabs: next,
		active: active === id ? (next[idx] ?? next[idx - 1] ?? null) : active,
	};
}

/** The tab showing for a parent: the stored active one if still open, else the first. */
export function resolveActiveTab(
	tabs: readonly string[] | undefined,
	stored: string | undefined,
): string | null {
	return stored && tabs?.includes(stored) ? stored : (tabs?.[0] ?? null);
}

export interface ClosedBlankSideChatDraft {
	tabId: string;
	parentId: string;
	closedAt: number;
	text: string;
	images: ComposerImage[];
	files: ComposerFile[];
}

const CLOSED_DRAFTS_STORAGE_KEY = "omp_closed_blank_sidechat_drafts";

function sanitizeDraftEntry(raw: unknown): ClosedBlankSideChatDraft | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.tabId !== "string" || !r.tabId || typeof r.parentId !== "string" || !r.parentId) return null;
	const text = typeof r.text === "string" ? r.text : "";
	const closedAt = typeof r.closedAt === "number" && Number.isFinite(r.closedAt) ? r.closedAt : Date.now();
	const images: ComposerImage[] = Array.isArray(r.images)
		? r.images
				.filter((img): img is ComposerImage => Boolean(img && typeof img === "object" && typeof (img as ComposerImage).id === "string" && typeof (img as ComposerImage).path === "string"))
				// A cold start resets the composer's attachment counter; an
				// undone image must not share its id with the next added image.
				.map(({ path, name, width, height }, i) => ({
					id: `${r.tabId}:image:${i}`,
					path,
					...(typeof name === "string" ? { name } : {}),
					...(typeof width === "number" ? { width } : {}),
					...(typeof height === "number" ? { height } : {}),
				}))
		: [];
	const files: ComposerFile[] = Array.isArray(r.files)
		? r.files
				.filter((f): f is ComposerFile => Boolean(f && typeof f === "object" && typeof (f as ComposerFile).id === "string" && typeof (f as ComposerFile).path === "string"))
				.map(({ path, name }, i) => ({
					id: `${r.tabId}:file:${i}`,
					path,
					...(typeof name === "string" ? { name } : {}),
				}))
		: [];
	if (text.trim().length === 0 && images.length === 0 && files.length === 0) return null;
	return { tabId: r.tabId, parentId: r.parentId, closedAt, text, images, files };
}

function loadClosedDrafts(): Record<string, ClosedBlankSideChatDraft[]> {
	const closed: Record<string, ClosedBlankSideChatDraft[]> = {};
	try {
		const stored = globalThis.localStorage?.getItem(CLOSED_DRAFTS_STORAGE_KEY);
		const raw = stored ?? globalThis.sessionStorage?.getItem(CLOSED_DRAFTS_STORAGE_KEY);
		if (!raw) return closed;
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return closed;
		for (const [parentId, list] of Object.entries(parsed)) {
			if (!Array.isArray(list)) continue;
			const valid = list
				.map(sanitizeDraftEntry)
				.filter((d): d is ClosedBlankSideChatDraft => d !== null && d.parentId === parentId);
			if (valid.length > 0) closed[parentId] = valid;
		}
		if (!stored) {
			localStorage.setItem(CLOSED_DRAFTS_STORAGE_KEY, JSON.stringify(closed));
			sessionStorage.removeItem(CLOSED_DRAFTS_STORAGE_KEY);
		}
	} catch {
		/* storage unavailable */
	}
	return closed;
}

export interface SideChatViewState {
	/** Active tab keyed by parent sessionId (persisted). */
	openChild: Record<string, string>;
	/** Tabs keyed by parent sessionId, display order (persisted). */
	openTabs: Record<string, string[]>;
	/** Last-used time per parent sessionId, ms (persisted). */
	usedAt: Record<string, number>;
	/** Explicitly closed drafts are recoverable, but never reopen automatically. */
	closedDrafts: Record<string, ClosedBlankSideChatDraft[]>;
	discardClosedDraft(parentId: string, tabId: string): void;
	/** First message of a blank tab, shown as a pending bubble until it is bound (not persisted). */
	pending: Record<string, string>;
	/** Current stage of the first-message creation/ask pipeline (not persisted). */
	pendingStage: Record<string, "creating" | "asking">;
	/** Attachment snapshot belonging to the pending first message, not the next draft. */
	pendingAttachments: Record<string, ImageAttachment[]>;
	/** Show tab `id` (opening it); `null` clears the active tab. */
	setOpenChild(parentId: string, id: string | null): void;
	/** Open a new blank tab, activate it, and return its id. */
	openBlankTab(parentId: string): string;
	/** The blank tab got its session: swap the id in place, keeping it active if it was. */
	bindTab(parentId: string, blankId: string, sessionId: string): void;
	setPending(blankId: string, text: string | null, images?: ImageAttachment[]): void;
	setPendingStage(blankId: string, stage: "creating" | "asking" | null): void;
	/** Close one tab (the conversation itself is kept). Closing the last one closes the panel group. */
	closeTab(parentId: string, id: string): void;
	/** Drop view memory for removed sessions (as parent or as child tab). */
	pruneSessions(ids: readonly string[]): void;
}

/** Per-parent last-used timestamps (ms). */
const USED_STORAGE_KEY = "omp_sidechat_used_at";
/** Tab memory of a parent unused this long is forgotten. */
export const SIDECHAT_MEMORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function loadUsed(): Record<string, number> {
	try {
		if (typeof localStorage === "undefined") return {};
		const raw = localStorage.getItem(USED_STORAGE_KEY);
		const parsed: unknown = raw ? JSON.parse(raw) : null;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, number> = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

function retainedTabs(parent: string, tabs: string[], active: string | undefined, expired: boolean): string[] {
	const { sideChatDrafts, images, files, annotations } = useComposer.getState();
	// Quotes are staged per parent, not per blank. Keep one destination for
	// them, preferring the visible blank, without reviving every empty tab.
	const quotes = annotations[sideChatAnnKey(parent)]?.length;
	const quotedTab = quotes && active && isBlankTab(active) ? active : undefined;
	const kept = tabs.filter((id) =>
		isBlankTab(id)
			? id === quotedTab || sideChatDrafts[id]?.trim() || images[id]?.length || files[id]?.length
			: !expired,
	);
	if (quotes && !kept.some(isBlankTab)) {
		const blank = tabs.find(isBlankTab);
		if (blank) return tabs.filter((id) => id === blank || (!expired && !isBlankTab(id)));
	}
	return kept;
}

/** Expire view preferences, never the only route back to an unsent draft.
 * Empty blanks are transient; preserve them during normal in-process navigation. */
export function expireSideChatMemory(
	openChild: Record<string, string>,
	openTabs: Record<string, string[]>,
	usedAt: Record<string, number>,
	now: number,
	restoring = false,
): {
	openChild: Record<string, string>;
	openTabs: Record<string, string[]>;
	usedAt: Record<string, number>;
} {
	const out = { openChild: { ...openChild }, openTabs: { ...openTabs }, usedAt: {} as Record<string, number> };
	for (const parent of new Set([...Object.keys(openChild), ...Object.keys(openTabs)])) {
		const t = usedAt[parent] ?? now;
		const expired = now - t > SIDECHAT_MEMORY_TTL_MS;
		if (restoring || expired) {
			const tabs = retainedTabs(parent, openTabs[parent] ?? [], openChild[parent], expired);
			const active = resolveActiveTab(tabs, openChild[parent]);
			if (!active) {
				delete out.openChild[parent];
				delete out.openTabs[parent];
				continue;
			}
			out.openTabs[parent] = tabs;
			out.openChild[parent] = active;
		}
		out.usedAt[parent] = expired ? now : t;
	}
	return out;
}

function initialState(): Pick<SideChatViewState, "openChild" | "openTabs" | "usedAt"> {
	const openChild = loadMap(STORAGE_KEY);
	const openTabs = loadTabs(TABS_STORAGE_KEY);
	// Old real sessions predate tab lists. A blank, however, must actually
	// belong to this parent's list; a stale active pointer can't move a draft.
	for (const [parent, child] of Object.entries(openChild)) {
		if (!isBlankTab(child) && !openTabs[parent]?.includes(child)) (openTabs[parent] ??= []).push(child);
	}
	const kept = expireSideChatMemory(openChild, openTabs, loadUsed(), Date.now(), true);
	save(STORAGE_KEY, kept.openChild);
	save(TABS_STORAGE_KEY, kept.openTabs);
	save(USED_STORAGE_KEY, kept.usedAt);
	return kept;
}

/** Persist all three maps, stamping `parentId` as used now and expiring stale parents. */
function persist(
	s: Pick<SideChatViewState, "openChild" | "openTabs" | "usedAt">,
	parentId: string,
): Pick<SideChatViewState, "openChild" | "openTabs" | "usedAt"> {
	const now = Date.now();
	const next = expireSideChatMemory(s.openChild, s.openTabs, { ...s.usedAt, [parentId]: now }, now);
	save(STORAGE_KEY, next.openChild);
	save(TABS_STORAGE_KEY, next.openTabs);
	save(USED_STORAGE_KEY, next.usedAt);
	return next;
}

export const useSideChatView = create<SideChatViewState>((set) => ({
	...initialState(),
	closedDrafts: loadClosedDrafts(),
	discardClosedDraft: (parentId, tabId) =>
		set((s) => {
			const list = s.closedDrafts[parentId];
			if (!list?.some((d) => d.tabId === tabId)) return s;
			const closedDrafts = { ...s.closedDrafts };
			if (list.length === 1) delete closedDrafts[parentId];
			else closedDrafts[parentId] = list.filter((d) => d.tabId !== tabId);
			save(CLOSED_DRAFTS_STORAGE_KEY, closedDrafts);
			return { closedDrafts };
		}),
	pending: {},
	pendingStage: {},
	pendingAttachments: {},
	pruneSessions: (ids) =>
		set((s) => {
			const gone = new Set(ids);
			const dead = (parent: string) => gone.has(parent);
			const openChild: Record<string, string> = {};
			const openTabs: Record<string, string[]> = {};
			const usedAt: Record<string, number> = {};
			let closedDrafts = s.closedDrafts;
			for (const id of gone) {
				if (!closedDrafts[id]) continue;
				if (closedDrafts === s.closedDrafts) closedDrafts = { ...s.closedDrafts };
				delete closedDrafts[id];
			}
			if (closedDrafts !== s.closedDrafts) save(CLOSED_DRAFTS_STORAGE_KEY, closedDrafts);
			const blanks: string[] = [];
			let changed = false;
			for (const [p, c] of Object.entries(s.openChild)) {
				if (dead(p) || gone.has(c)) changed = true;
				else openChild[p] = c;
			}
			for (const [p, tabs] of Object.entries(s.openTabs)) {
				if (dead(p)) for (const tab of tabs) if (isBlankTab(tab)) blanks.push(tab);
				const kept = dead(p) ? [] : tabs.filter((t) => !gone.has(t));
				if (kept.length !== tabs.length) changed = true;
				if (kept.length > 0) openTabs[p] = kept;
			}
			for (const [p, t] of Object.entries(s.usedAt)) {
				if (!dead(p)) usedAt[p] = t;
			}
			if (!changed) return closedDrafts === s.closedDrafts ? s : { closedDrafts };
			if (blanks.length) useComposer.getState().pruneSessions(blanks);
			save(STORAGE_KEY, openChild);
			save(TABS_STORAGE_KEY, openTabs);
			save(USED_STORAGE_KEY, usedAt);
			return { openChild, openTabs, usedAt, closedDrafts };
		}),
	setOpenChild: (parentId, id) =>
		set((s) => {
			const openChild = { ...s.openChild };
			const openTabs = { ...s.openTabs };
			if (id) {
				openChild[parentId] = id;
				openTabs[parentId] = withTab(openTabs[parentId] ?? [], id);
			} else {
				delete openChild[parentId];
			}
			return persist({ openChild, openTabs, usedAt: s.usedAt }, parentId);
		}),
	openBlankTab: (parentId) => {
		const id = newBlankTabId();
		useSideChatView.getState().setOpenChild(parentId, id);
		return id;
	},
	bindTab: (parentId, blankId, sessionId) =>
		set((s) => {
			// A completed send must not reopen a tab the user closed while waiting.
			if (!s.openTabs[parentId]?.includes(blankId)) return s;
			const openChild = { ...s.openChild };
			const openTabs = { ...s.openTabs };
			openTabs[parentId] = replaceTab(openTabs[parentId] ?? [], blankId, sessionId);
			if (openChild[parentId] === blankId) openChild[parentId] = sessionId;
			return persist({ openChild, openTabs, usedAt: s.usedAt }, parentId);
		}),
	setPending: (blankId, text, images = []) =>
		set((s) => {
			const pending = { ...s.pending };
			const pendingStage = { ...s.pendingStage };
			const pendingAttachments = { ...s.pendingAttachments };
			if (text === null) {
				delete pending[blankId];
				delete pendingStage[blankId];
				delete pendingAttachments[blankId];
			} else {
				pending[blankId] = text;
				pendingStage[blankId] = "creating";
				pendingAttachments[blankId] = images;
			}
			return { pending, pendingStage, pendingAttachments };
		}),
	setPendingStage: (blankId, stage) =>
		set((s) => {
			const pendingStage = { ...s.pendingStage };
			if (stage === null) delete pendingStage[blankId];
			else pendingStage[blankId] = stage;
			return { pendingStage };
		}),
	closeTab: (parentId, id) => {
		let emptied = false;
		set((s) => {
			if (!s.openTabs[parentId]?.includes(id)) return s;
			let closedDrafts = s.closedDrafts;
			if (isBlankTab(id)) {
				const c = useComposer.getState();
				const text = c.sideChatDrafts[id] ?? "";
				const images = c.images[id] ?? [];
				const files = c.files[id] ?? [];
				if (text.trim() || images.length || files.length) {
					const draft = { parentId, tabId: id, closedAt: Date.now(), text, images, files };
					closedDrafts = { ...closedDrafts, [parentId]: [draft, ...(closedDrafts[parentId] ?? [])] };
					save(CLOSED_DRAFTS_STORAGE_KEY, closedDrafts);
				}
				c.pruneSessions([id]);
			}
			const r = closeTabResult(
				s.openTabs[parentId] ?? [],
				s.openChild[parentId] ?? null,
				id,
			);
			const openChild = { ...s.openChild };
			const openTabs = { ...s.openTabs };
			if (r.active) openChild[parentId] = r.active;
			else delete openChild[parentId];
			if (r.tabs.length > 0) openTabs[parentId] = r.tabs;
			else delete openTabs[parentId];
			emptied = r.tabs.length === 0;
			return { ...persist({ openChild, openTabs, usedAt: s.usedAt }, parentId), closedDrafts };
		});
		// Last side-chat tab closed: leave the right panel normal.
		if (emptied) useUi.getState().closeRightTab("sidechat");
	},
}));

/** Open + expand the right panel on the side-chat group (the active tab stays showing). */
export function revealSideChat(): void {
	useUi.getState().setRightTab("sidechat");
}

/** Open a blank new side-chat tab for `parentId` and reveal the panel. Returns the tab id. */
export function openNewSideChat(parentId: string): string {
	const id = useSideChatView.getState().openBlankTab(parentId);
	revealSideChat();
	return id;
}
