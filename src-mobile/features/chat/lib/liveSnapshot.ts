/**
 * 断流续传 · 半句留存: omp persists a message only at `message_end`, so a page killed
 * mid-stream loses the unfinished half everywhere. While streaming, the controller mirrors
 * the latest live row here (throttled); on reopen the controller restores it — as the live
 * row when the backend is still streaming, as a marked interrupted row otherwise.
 *
 * Per session the entry holds two slots: `main` (the ongoing stream's latest snapshot,
 * cleared when the turn ends normally or the persisted row takes over) and `stale` (an
 * interrupted answer kept until a data source carries the same content or the user removes it).
 */

import { LIVE_ID, emptyItem } from "../../../core/normalize";
import type { Item, ToolItem } from "../../../core/types";

export const LIVE_SNAPSHOT_KEY = "ompm.chat.livestream";
/** Minimum interval between two mirror writes of the streaming row. */
export const LIVE_SNAPSHOT_THROTTLE_MS = 1500;
const MAX_ENTRIES = 8;
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_TEXT = 40_000;
const MAX_THINKING = 20_000;
const MAX_TOOLS = 24;
const MAX_TOOL_RESULT = 1_500;
const MAX_ENTRY_JSON = 120_000;

export interface LiveSnapshotBody {
	text: string;
	thinking: string;
	tools: ToolItem[];
	at: number;
	/** Message timestamp retained from its live frame, when available. */
	ts?: string | null;
}

interface Entry {
	main?: LiveSnapshotBody;
	stale?: LiveSnapshotBody;
}

type Book = Record<string, Entry>;

const store = (): Storage | null => {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
};

function read(storage: Storage): Book {
	try {
		const raw = storage.getItem(LIVE_SNAPSHOT_KEY);
		const v = raw ? (JSON.parse(raw) as unknown) : null;
		return v && typeof v === "object" ? (v as Book) : {};
	} catch {
		return {};
	}
}

function write(storage: Storage, book: Book, now: number): void {
	try {
		const entries = Object.entries(book)
			.filter(([, e]) => e && (e.main || e.stale) && (e.main?.at ?? e.stale?.at ?? 0) > now - MAX_AGE_MS)
			.sort((a, b) => (b[1].main?.at ?? b[1].stale?.at ?? 0) - (a[1].main?.at ?? a[1].stale?.at ?? 0))
			.slice(0, MAX_ENTRIES);
		if (!entries.length) storage.removeItem(LIVE_SNAPSHOT_KEY);
		else storage.setItem(LIVE_SNAPSHOT_KEY, JSON.stringify(Object.fromEntries(entries)));
	} catch {
		/* quota / private mode: the mirror is best-effort and must never break streaming */
	}
}

const asBody = (v: unknown): LiveSnapshotBody | null => {
	if (!v || typeof v !== "object") return null;
	const b = v as Partial<LiveSnapshotBody>;
	if (typeof b.text !== "string" || typeof b.thinking !== "string" || !Array.isArray(b.tools)) return null;
	const tools = b.tools.filter((t): t is ToolItem => !!t && typeof t === "object" && typeof (t as ToolItem).id === "string");
	return { text: b.text, thinking: b.thinking, tools, at: typeof b.at === "number" ? b.at : 0, ...(typeof b.ts === "string" ? { ts: b.ts } : {}) };
};

/** The saved entry for one session, or null. Corrupted data is treated as absent. */
export function loadLiveEntry(id: string, storage: Storage | null = store()): Entry | null {
	if (!storage) return null;
	const e = read(storage)[id];
	if (!e || typeof e !== "object") return null;
	const main = asBody(e.main);
	const stale = asBody(e.stale);
	if (!main && !stale) return null;
	return { main: main ?? undefined, stale: stale ?? undefined };
}

interface PendingSave {
	body: LiveSnapshotBody;
	storage: Storage | null;
	cancel: () => void;
}

const pendingSaves = new Map<string, PendingSave>();

/** Cancel any queued deferred mirror write for `id`. */
export function cancelLiveMain(id: string): void {
	const job = pendingSaves.get(id);
	if (!job) return;
	pendingSaves.delete(id);
	job.cancel();
}

/** Flush a queued deferred mirror write immediately (e.g. on pagehide/dispose). */
export function flushLiveMain(id: string): void {
	const job = pendingSaves.get(id);
	if (!job) return;
	pendingSaves.delete(id);
	job.cancel();
	saveLiveMain(id, job.body, job.storage);
}

/** Inline execution images can be megabytes. The transcript, not the text snapshot, owns their bytes. */
function snapshotTools(tools: readonly ToolItem[], maxResult = Infinity): ToolItem[] {
	return tools.map((tool) => {
		if (!tool.images?.some((image) => image.data) && tool.result.length <= maxResult) return tool;
		const { images, result, ...rest } = tool;
		return {
			...rest,
			result: result.length > maxResult ? result.slice(0, maxResult) : result,
			...(images?.length ? { images: images.map(({ data: _data, ...ref }) => ref) } : {}),
		};
	});
}

/** Mirror the streaming row (content-capped); failures are swallowed by design. */
export function saveLiveMain(id: string, body: LiveSnapshotBody, storage: Storage | null = store()): void {
	cancelLiveMain(id);
	if (!storage) return;
	const book = read(storage);
	const capped: LiveSnapshotBody = {
		text: body.text.length > MAX_TEXT ? body.text.slice(-MAX_TEXT) : body.text,
		thinking: body.thinking.length > MAX_THINKING ? body.thinking.slice(-MAX_THINKING) : body.thinking,
		tools: snapshotTools(body.tools.slice(-MAX_TOOLS), MAX_TOOL_RESULT),
		at: body.at,
		...(typeof body.ts === "string" ? { ts: body.ts } : {}),
	};
	const entry: Entry = { ...book[id], main: capped };
	if (JSON.stringify(entry).length > MAX_ENTRY_JSON) {
		entry.main = { ...capped, tools: [] };
		if (JSON.stringify(entry).length > MAX_ENTRY_JSON) return;
	}
	book[id] = entry;
	write(storage, book, body.at);
}

/**
 * Defer `localStorage` serialization off the active animation frame so streaming updates never stall
 * rendering on iOS WebKit. Coalesces rapid calls for the same session to the latest snapshot.
 */
export function scheduleLiveMain(id: string, body: LiveSnapshotBody, storage: Storage | null = store()): void {
	if (!storage) return;
	const existing = pendingSaves.get(id);
	if (existing) {
		existing.body = body;
		existing.storage = storage;
		return;
	}
	const run = () => {
		const job = pendingSaves.get(id);
		if (!job) return;
		pendingSaves.delete(id);
		saveLiveMain(id, job.body, job.storage);
	};
	let cancel: () => void;
	if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function" && typeof window.cancelIdleCallback === "function") {
		const handle = window.requestIdleCallback(run, { timeout: 40 });
		cancel = () => window.cancelIdleCallback(handle);
	} else {
		const timer = setTimeout(run, 0);
		cancel = () => clearTimeout(timer);
	}
	pendingSaves.set(id, { body, storage, cancel });
}

/** Move content out of the streaming slot into the interrupted slot (replaces any previous stale). */
export function stashLiveStale(id: string, body: LiveSnapshotBody, storage: Storage | null = store()): void {
	cancelLiveMain(id);
	if (!storage) return;
	const book = read(storage);
	book[id] = { stale: { ...body, tools: snapshotTools(body.tools) } };
	write(storage, book, body.at);
}

export const clearLiveMain = (id: string, storage: Storage | null = store()): void => {
	cancelLiveMain(id);
	if (!storage) return;
	const book = read(storage);
	if (!book[id]?.main) return;
	const { main: _drop, ...rest } = book[id];
	if (rest.stale) book[id] = rest;
	else delete book[id];
	write(storage, book, Date.now());
};

export const clearLiveStale = (id: string, storage: Storage | null = store()): void => {
	if (!storage) return;
	const book = read(storage);
	if (!book[id]?.stale) return;
	const { stale: _drop, ...rest } = book[id];
	if (rest.main) book[id] = rest;
	else delete book[id];
	write(storage, book, Date.now());
};

/** Rebuild a live-shaped Item from recorded content and message time, with no invented metadata. */
export function snapshotToItem(b: LiveSnapshotBody, streaming: boolean): Item {
	const item = emptyItem(LIVE_ID, "assistant", "assistant");
	item.text = b.text;
	item.thinking = b.thinking;
	item.tools = b.tools;
	item.ts = b.ts ?? null;
	item.streaming = streaming;
	return item;
}
