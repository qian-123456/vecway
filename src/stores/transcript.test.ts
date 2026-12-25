import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem, TranscriptPage, TranscriptWindowPage } from "../lib/contracts";
import type * as IpcModule from "../lib/ipc";

const h = vi.hoisted(() => ({ getTranscript: vi.fn(), getTranscriptWindow: vi.fn(), localRowsGet: vi.fn() }));
vi.mock("../lib/ipc", async (importOriginal) => ({
	...(await importOriginal<typeof IpcModule>()),
	getTranscript: h.getTranscript,
	getTranscriptWindow: h.getTranscriptWindow,
	localRowsGet: h.localRowsGet,
}));

import {
	emptySessionLive,
	evictLeftTranscripts,
	extractTailPreviewItems,
	holdTranscript,
	markTreeNavigated,
	MAX_TAIL_PREVIEW_SESSIONS,
	pruneRemovedSessions,
	resetTranscriptRetentionForTest,
	useLive,
	WARM_IDLE_TRANSCRIPT_MS,
} from "./live";
import {
	loadCompleteTranscript,
	loadNewerTranscript,
	loadOlderTranscript,
	openTranscriptWindow,
	prepareSideChatFirstPrompt,
	refreshTranscriptCache,
	trimTranscriptWindow,
} from "./transcript";
import { useSessions } from "./sessions";
import { useTree } from "./tree";

// The desktop targets ES2021, which does not expose Promise.withResolvers.
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

const item = (id: string, text = id): TranscriptItem => ({
	id, parentId: null, ts: "2026-01-01T00:00:00Z", kind: "user", text,
	thinking: null, toolCalls: [], toolResult: null, usage: null, model: null, stopReason: null, hidden: false,
});
const page = (sid: string, items: TranscriptItem[], nextOffset = 10): TranscriptPage => ({
	sessionId: sid, items, nextOffset, tailId: items[items.length - 1]?.id ?? null, reset: false,
});

beforeEach(() => {
	h.getTranscript.mockReset();
	h.getTranscriptWindow.mockReset();
	h.localRowsGet.mockReset();
	resetTranscriptRetentionForTest();
	useLive.setState({ sessions: {} });
	useSessions.setState({ sessions: {} });
	useTree.setState({ leaf: {}, resend: {} });
});

describe("desktop history window", () => {
	const sid = "windowed-history";
	const snapshot = { offset: 100, stamp: "original" };
	const cursor = { beforeOffset: 60, snapshotOffset: snapshot.offset, stamp: snapshot.stamp };
	const stats = [item("earlier"), item("recent")].map(({ id, kind, ts }) => ({ id, kind, ts }));
	const latest: TranscriptWindowPage = {
		...page(sid, [item("recent")], 100), olderCursor: cursor, snapshot, requiresFull: false, statsItems: stats,
	};
	const older: TranscriptWindowPage = {
		...page(sid, [item("earlier")], 100), olderCursor: null, snapshot, requiresFull: false,
	};
	const unchanged: TranscriptWindowPage = {
		...page(sid, [], 100), tailId: "recent", olderCursor: null, snapshot, requiresFull: false, unchanged: true,
	};
	const delta = (id: string): TranscriptWindowPage => ({
		...page(sid, [item(id)], 120), olderCursor: null, snapshot: null, requiresFull: false, delta: true,
		statsItems: [{ id, kind: "user", ts: item(id).ts }],
	});
	const current = () => useLive.getState().sessions[sid];
	const ids = () => current().items.map(({ id }) => id);
	const open = async () => {
		h.getTranscriptWindow.mockResolvedValueOnce(latest);
		expect(await openTranscriptWindow(sid)).toBe(true);
	};

	const imagePrompt = "[Image #1, 120x80: /tmp/source.png] inspect the first page";
	const quoteItem = item("recent", "[1]\n> inspect the first page\n\nWas the image visible?");
	const addImageSteer = () => {
		const store = useLive.getState();
		store.reduceFrame({ sessionId: sid, frame: { type: "agent_start" } });
		const id = store.addUserEcho(sid, imagePrompt, undefined, true);
		const echoes = current().pendingUserEchoes;
		const timestamp = Date.parse(echoes[echoes.length - 1].ts) + 1_000;
		const deliver = () => store.reduceFrame({
			sessionId: sid,
			frame: { type: "message_end", messageId: "wire-image", message: { role: "user", content: imagePrompt, timestamp } },
		});
		return { id, timestamp, deliver };
	};

	it.each(["before", "after"])("retires an off-window delivered image when the index arrives %s delivery", async (order) => {
		const image = addImageSteer();
		if (order === "after") image.deliver();
		const repeat = useLive.getState().addUserEcho(sid, imagePrompt);
		const provisional = {
			...latest, items: [quoteItem], olderCursor: { ...cursor, stamp: "" }, snapshot: null,
			statsItems: undefined, statsPending: true,
		};
		const hydrated = deferred<TranscriptWindowPage>();
		h.getTranscriptWindow.mockResolvedValueOnce(provisional).mockReturnValueOnce(hydrated.promise);
		expect(await openTranscriptWindow(sid)).toBe(true);
		expect(current().pendingUserEchoes.map((echo) => echo.id)).toEqual([image.id, repeat]);

		const persisted = { ...item("image", imagePrompt), userSubmittedAt: image.timestamp };
		hydrated.resolve({
			...latest, items: [quoteItem],
			statsItems: [{ ...persisted, tracePreview: "inspect the first page" }, ...stats.slice(-1)],
		});
		await vi.waitFor(() => expect(current().historyWindow?.statsPending).toBe(false));
		if (order === "before") {
			expect(current().pendingUserEchoes.map((echo) => echo.id)).toEqual([image.id, repeat]);
			image.deliver();
		}
		expect(current().pendingUserEchoes.map((echo) => echo.id)).toEqual([repeat]);
		expect(ids()).toEqual(["recent"]);
		expect(h.getTranscript).not.toHaveBeenCalled();

		// Loading the same journal row later cannot consume the next identical send.
		h.getTranscriptWindow.mockResolvedValueOnce({ ...older, items: [persisted] });
		expect(await loadOlderTranscript(sid, vi.fn())).toBe(true);
		expect(ids()).toEqual(["image", "recent"]);
		expect(current().pendingUserEchoes.map((echo) => echo.id)).toEqual([repeat]);
	});

	it.each(["duplicate journal time", "duplicate delivery time", "no visible indexed prompt"])(
		"does not use a sparse index as proof with %s",
		async (conflict) => {
			const image = addImageSteer();
			image.deliver();
			const store = useLive.getState();
			if (conflict === "duplicate delivery time") {
				store.addUserEcho(sid, imagePrompt, undefined, true);
				store.reduceFrame({ sessionId: sid, frame: {
					type: "message_end", messageId: "second-wire-image",
					message: { role: "user", content: imagePrompt, timestamp: image.timestamp },
				} });
			}
			const stat = { id: "image", kind: "user" as const, ts: item("image").ts, userSubmittedAt: image.timestamp,
				tracePreview: conflict === "no visible indexed prompt" ? undefined : "inspect the first page" };
			const before = current().pendingUserEchoes.map((echo) => echo.id);
			h.getTranscriptWindow.mockResolvedValueOnce({ ...latest, items: [quoteItem],
				statsItems: conflict === "duplicate journal time" ? [stat, { ...stat, id: "other-image" }] : [stat] });
			expect(await openTranscriptWindow(sid)).toBe(true);
			expect(current().pendingUserEchoes.map((echo) => echo.id)).toEqual(before);
		},
	);

	it.each(["older", "newer", "delta"])("uses complete input evidence from a %s page", async (direction) => {
		await open();
		const image = addImageSteer();
		image.deliver();
		const persisted = { ...item("image", imagePrompt), userSubmittedAt: image.timestamp };
		if (direction === "older") {
			h.getTranscriptWindow.mockResolvedValueOnce({ ...older, items: [persisted] });
			expect(await loadOlderTranscript(sid, vi.fn())).toBe(true);
			expect(ids()).toEqual(["image", "recent"]);
		} else {
			const live = current();
			const newerCursor = { afterId: "recent", afterOffset: 0, snapshotOffset: snapshot.offset, stamp: snapshot.stamp };
			useLive.setState({ sessions: { [sid]: { ...live, historyWindow: { ...live.historyWindow!, newerCursor } } } });
			h.getTranscriptWindow.mockResolvedValueOnce({ ...delta("image"), items: [persisted] });
			if (direction === "delta") {
				expect(await refreshTranscriptCache(sid, true)).toBe(true);
				expect(ids()).toEqual(["recent"]);
			} else {
				expect(await loadNewerTranscript(sid)).toBe(true);
				expect(ids()).toEqual(["recent", "image"]);
			}
		}
		expect(current().pendingUserEchoes).toEqual([]);
	});

	it("opens on the latest page and keeps complete sparse statistics until the oldest page is loaded", async () => {
		await open();
		expect(ids()).toEqual(["recent"]);
		expect(current().historyWindow).toMatchObject({ olderCursor: cursor, statsItems: stats });
		expect(h.getTranscript).not.toHaveBeenCalled();
		h.getTranscriptWindow.mockResolvedValueOnce(older);
		const beforeApply = vi.fn(() => expect(ids()).toEqual(["recent"]));
		expect(await loadOlderTranscript(sid, beforeApply)).toBe(true);
		expect(beforeApply).toHaveBeenCalledTimes(1);
		expect(ids()).toEqual(["earlier", "recent"]);
		expect(current()).toMatchObject({ nextOffset: 100, tailId: "recent", historyWindow: { olderCursor: null, statsItems: [], prependVersion: 1 } });
	});

	it("keeps the resident page, anchor and complete stats on an exact warm reopen", async () => {
		await open();
		const anchor = { atBottom: false, distanceFromBottom: 42, anchorItemId: "recent" };
		useLive.setState({ sessions: { [sid]: { ...current(), tailScrollAnchor: anchor } } });
		const resident = current();
		h.getTranscriptWindow.mockResolvedValueOnce({ ...unchanged, snapshot: { ...snapshot } });
		expect(await openTranscriptWindow(sid)).toBe(true);
		expect(h.getTranscriptWindow).toHaveBeenLastCalledWith(sid, null, snapshot, null, { reuseIfUnchanged: true });
		expect(current()).toBe(resident);
		expect(current().historyWindow?.statsItems).toBe(stats);
		expect(current().tailScrollAnchor).toBe(anchor);
		expect(h.getTranscript).not.toHaveBeenCalled();
	});

	it.each([
		["missing stats without a marker", { ...latest, statsItems: undefined }],
		["different stamp", { ...unchanged, snapshot: { ...snapshot, stamp: "other" } }],
		["different snapshot offset", { ...unchanged, snapshot: { ...snapshot, offset: 90 } }],
		["different tail offset", { ...unchanged, nextOffset: 120 }],
		["different tail id", { ...unchanged, tailId: "other" }],
		["branch", { ...unchanged, requiresFull: true }],
	] as const)("does not reuse cached stats with %s", async (_, response) => {
		await open();
		h.getTranscriptWindow.mockResolvedValueOnce(response);
		h.getTranscript.mockResolvedValueOnce(page(sid, [item("authoritative")], 120));
		expect(await openTranscriptWindow(sid)).toBe(true);
		expect(ids()).toEqual(["authoritative"]);
		expect(current().historyWindow).toBeUndefined();
	});

	it("retains an independent prepend that reaches the head during revalidation", async () => {
		await open();
		const hit = deferred<TranscriptWindowPage>();
		h.getTranscriptWindow.mockReturnValueOnce(hit.promise).mockResolvedValueOnce(older);
		const reopening = openTranscriptWindow(sid);
		expect(await loadOlderTranscript(sid, vi.fn())).toBe(true);
		hit.resolve(unchanged);
		expect(await reopening).toBe(true);
		expect(ids()).toEqual(["earlier", "recent"]);
		expect(current().historyWindow).toMatchObject({ olderCursor: null, statsItems: [], prependVersion: 1 });
		expect(h.getTranscript).not.toHaveBeenCalled();
	});

	it("discards a superseded hit and requests a real page after a delta advances the offset", async () => {
		await open();
		const hit = deferred<TranscriptWindowPage>();
		h.getTranscriptWindow.mockReturnValueOnce(hit.promise).mockResolvedValueOnce(delta("new"));
		const reopening = openTranscriptWindow(sid);
		expect(await refreshTranscriptCache(sid, true)).toBe(true);
		hit.resolve(unchanged);
		expect(await reopening).toBe(false);
		const extended = [...stats, { id: "new", kind: "user", ts: item("new").ts }];
		h.getTranscriptWindow.mockResolvedValueOnce({
			...latest, ...page(sid, [item("recent"), item("new")], 120),
			snapshot: { offset: 120, stamp: "extended" }, statsItems: extended,
		});
		expect(await openTranscriptWindow(sid)).toBe(true);
		expect(h.getTranscriptWindow).toHaveBeenLastCalledWith(sid, null, snapshot);
		expect(ids()).toEqual(["recent", "new"]);
		expect(current().historyWindow?.statsItems).toEqual(extended);
	});
	it("rejects a delta after another writer advanced the transcript cursor", async () => {
		await open();
		const hit = deferred<TranscriptWindowPage>();
		h.getTranscriptWindow.mockReturnValueOnce(hit.promise);
		const append = refreshTranscriptCache(sid, true);
		useLive.getState().setItems(sid, [item("authoritative")], 120, "authoritative", current().historyWindow);
		hit.resolve(delta("stale"));
		expect(await append).toBe(false);
		expect(ids()).toEqual(["authoritative"]);
	});

	it("requests a real latest page when the bottom was trimmed", async () => {
		const tail = { ...latest, items: [item("middle"), item("recent")] };
		h.getTranscriptWindow.mockResolvedValueOnce(tail).mockResolvedValueOnce(tail);
		await openTranscriptWindow(sid);
		expect(trimTranscriptWindow(sid, {
			side: "bottom", keepItemEnd: 1, lastKeptItemId: "middle", trimmedPx: 2000,
		})).toBe(true);
		expect(await openTranscriptWindow(sid)).toBe(true);
		expect(h.getTranscriptWindow).toHaveBeenLastCalledWith(sid, null, snapshot);
		expect(ids()).toEqual(["middle", "recent"]);
		expect(current().historyWindow?.newerCursor).toBeNull();
	});

	it("revalidates the local window when a bottom trim races a warm hit", async () => {
		const tail = { ...latest, items: [item("middle"), item("recent")] };
		const hit = deferred<TranscriptWindowPage>();
		h.getTranscriptWindow.mockResolvedValueOnce(tail).mockReturnValueOnce(hit.promise).mockResolvedValueOnce(tail);
		await openTranscriptWindow(sid);
		const reopening = openTranscriptWindow(sid);
		expect(trimTranscriptWindow(sid, {
			side: "bottom", keepItemEnd: 1, lastKeptItemId: "middle", trimmedPx: 2000,
		})).toBe(true);
		hit.resolve(unchanged);
		expect(await reopening).toBe(true);
		expect(ids()).toEqual(["middle", "recent"]);
		expect(current().historyWindow?.newerCursor).toBeNull();
		expect(h.getTranscript).not.toHaveBeenCalled();
	});

	it.each([true, false])("combines append and prepend in either order (append first: %s)", async (appendFirst) => {
		await open();
		const previous = deferred<TranscriptWindowPage>();
		const incoming = deferred<TranscriptWindowPage>();
		h.getTranscriptWindow.mockReturnValueOnce(previous.promise).mockReturnValueOnce(incoming.promise);
		const prepend = loadOlderTranscript(sid, vi.fn());
		const append = refreshTranscriptCache(sid, true);
		expect(h.getTranscriptWindow).toHaveBeenNthCalledWith(2, sid, cursor);
		expect(h.getTranscriptWindow).toHaveBeenNthCalledWith(3, sid, null, null, { offset: 100, tailId: "recent" });
		if (appendFirst) {
			incoming.resolve(delta("new"));
			expect(await append).toBe(true);
			expect(current().historyWindow?.statsItems.map(({ id }) => id)).toEqual(["earlier", "recent", "new"]);
			previous.resolve(older);
		} else {
			previous.resolve(older);
			expect(await prepend).toBe(true);
			incoming.resolve(delta("new"));
		}
		expect(await Promise.all([prepend, append])).toEqual([true, true]);
		expect(ids()).toEqual(["earlier", "recent", "new"]);
		expect(current()).toMatchObject({ nextOffset: 120, tailId: "new", historyWindow: { olderCursor: null, statsItems: [] } });
	});

	it("discards pending older and append results after removal", async () => {
		await open();
		const previous = deferred<TranscriptWindowPage>();
		const incoming = deferred<TranscriptWindowPage>();
		h.getTranscriptWindow.mockReturnValueOnce(previous.promise).mockReturnValueOnce(incoming.promise);
		const beforeApply = vi.fn();
		const prepend = loadOlderTranscript(sid, beforeApply);
		const append = refreshTranscriptCache(sid, true);
		pruneRemovedSessions([sid]);
		previous.resolve(older);
		incoming.resolve(delta("stale"));
		expect(await Promise.all([prepend, append])).toEqual([false, false]);
		expect(beforeApply).not.toHaveBeenCalled();
		expect(current()).toBeUndefined();
	});

	it("reopens a rewritten journal and rejects a late page from the old snapshot", async () => {
		await open();
		const previous = deferred<TranscriptWindowPage>();
		h.getTranscriptWindow.mockReturnValueOnce(previous.promise)
			.mockResolvedValueOnce({ ...delta("ignored"), reset: true })
			.mockResolvedValueOnce({ ...older, ...page(sid, [item("replacement")], 30), reset: true });
		const prepend = loadOlderTranscript(sid, vi.fn());
		expect(await refreshTranscriptCache(sid, true)).toBe(true);
		expect(h.getTranscriptWindow).toHaveBeenLastCalledWith(sid, null, snapshot, null, { reuseIfUnchanged: true });
		previous.resolve(older);
		expect(await prepend).toBe(false);
		expect(ids()).toEqual(["replacement"]);
	});

	it("opens only the latest window when an off-window reading position has expired", async () => {
		useLive.setState({ sessions: { [sid]: {
			...emptySessionLive(),
			tailScrollAnchor: { atBottom: false, distanceFromBottom: 500, anchorItemId: "earlier", savedAt: Date.now() - 48 * 60 * 60_000 },
		} } });
		h.getTranscriptWindow.mockResolvedValueOnce(latest);
		expect(await openTranscriptWindow(sid)).toBe(true);
		expect(ids()).toEqual(latest.items.map(item => item.id));
		expect(h.getTranscript).not.toHaveBeenCalled();
	});

	it("catches up once when a full navigation read overlaps multiple settlement frames", async () => {
		await open();
		const snapshot = deferred<TranscriptPage>();
		h.getTranscript.mockReturnValueOnce(snapshot.promise)
			.mockResolvedValueOnce(page(sid, [item("last-answer")], 150));
		const jump = loadCompleteTranscript(sid, "message");
		const boundary = refreshTranscriptCache(sid, true);
		const settlement = refreshTranscriptCache(sid, true);
		snapshot.resolve(page(sid, [item("earlier"), item("recent")], 100));
		expect(await Promise.all([jump, boundary, settlement])).toEqual([true, true, true]);
		expect(h.getTranscript).toHaveBeenCalledTimes(2);
		expect(h.getTranscript).toHaveBeenLastCalledWith(sid, 100, "recent");
		expect(ids()).toEqual(["earlier", "recent", "last-answer"]);
	});

	it("does not start a follow-up read after a session is removed during a jump", async () => {
		await open();
		const snapshot = deferred<TranscriptPage>();
		h.getTranscript.mockReturnValueOnce(snapshot.promise);
		const jump = loadCompleteTranscript(sid);
		const settlement = refreshTranscriptCache(sid, true);
		pruneRemovedSessions([sid]);
		snapshot.resolve(page(sid, [item("earlier"), item("recent")], 100));
		expect(await Promise.all([jump, settlement])).toEqual([false, false]);
		expect(current()).toBeUndefined();
		expect(h.getTranscript).toHaveBeenCalledOnce();
	});

	it.each([false, true])("does not replace the reader's page for an interrupted jump (shared refresh: %s)", async (shared) => {
		await open();
		const pending = deferred<TranscriptPage>();
		h.getTranscript.mockReturnValueOnce(pending.promise);
		useLive.getState().scrollToItem(sid, "earlier");
		const jump = loadCompleteTranscript(sid, "message");
		const refresh = shared ? refreshTranscriptCache(sid) : undefined;
		useLive.getState().clearScrollRequest(sid);
		pending.resolve(page(sid, [item("earlier"), item("recent")], 100));
		expect(await jump).toBe(shared);
		if (refresh) expect(await refresh).toBe(true);
		expect(ids()).toEqual(shared ? ["earlier", "recent"] : latest.items.map(item => item.id));
		expect(h.getTranscript).toHaveBeenCalledTimes(1);
	});

	it.each(["branched", "off-window restore", "explicit jump"])("uses the full reader for %s", async (mode) => {
		h.getTranscript.mockResolvedValueOnce(page(sid, [item("earlier"), item("recent")], 100));
		if (mode === "explicit jump") {
			await open();
			expect(await loadCompleteTranscript(sid)).toBe(true);
		} else {
			if (mode === "off-window restore") {
				useLive.setState({ sessions: { [sid]: { ...emptySessionLive(), tailScrollAnchor: { atBottom: false, distanceFromBottom: 40, anchorItemId: "earlier" } } } });
			}
			h.getTranscriptWindow.mockResolvedValueOnce(mode === "branched" ? { ...latest, requiresFull: true } : latest);
			expect(await openTranscriptWindow(sid)).toBe(true);
		}
		expect(h.getTranscript).toHaveBeenCalledTimes(1);
		expect(ids()).toEqual(["earlier", "recent"]);
		expect(current().historyWindow).toBeUndefined();
	});

	it("hydrates fast-tail cold open in the background without shifting resident items", async () => {
		const provisionalCursor = { beforeOffset: 60, beforeId: "recent", snapshotOffset: 100, stamp: "" };
		const hydrated = deferred<TranscriptWindowPage>();
		h.getTranscriptWindow
			.mockResolvedValueOnce({
				...page(sid, [item("recent")], 100),
				olderCursor: provisionalCursor,
				snapshot: null,
				requiresFull: false,
				statsPending: true,
			})
			.mockReturnValueOnce(hydrated.promise);

		expect(await openTranscriptWindow(sid)).toBe(true);
		expect(ids()).toEqual(["recent"]);
		expect(current().historyWindow).toMatchObject({
			olderCursor: provisionalCursor,
			snapshot: null,
			statsPending: true,
			statsItems: [],
		});

		hydrated.resolve(latest);
		await vi.waitFor(() => expect(current().historyWindow?.statsPending).toBe(false));
		expect(ids()).toEqual(["recent"]);
		expect(h.getTranscriptWindow).toHaveBeenNthCalledWith(2, sid, null, null, null, { maxRows: 1 });
		expect(current().historyWindow).toMatchObject({
			olderCursor: cursor,
			snapshot,
			statsItems: stats,
			statsPending: false,
		});
	});

	it("preserves provisional olderCursor when hydration probe returns olderCursor=null for a tool-heavy session with <=250 rows", async () => {
		const provisionalCursor = { beforeOffset: 24_000_000, beforeId: "row-172", snapshotOffset: 28_800_000, stamp: "" };
		const fullStats = [item("row-0"), item("row-172"), item("row-199")].map(({ id, kind, ts }) => ({ id, kind, ts }));
		const hydrated = deferred<TranscriptWindowPage>();
		h.getTranscriptWindow
			.mockResolvedValueOnce({
				...page(sid, [item("row-172"), item("row-199")], 28_800_000),
				olderCursor: provisionalCursor,
				snapshot: null,
				requiresFull: false,
				statsPending: true,
			})
			.mockReturnValueOnce(hydrated.promise);

		expect(await openTranscriptWindow(sid)).toBe(true);
		// Simulate hydrated response returning olderCursor: null (or a maxRows=1 probe whose head != row-172)
		hydrated.resolve({
			...page(sid, [item("row-0"), item("row-172"), item("row-199")], 28_800_000),
			olderCursor: null,
			snapshot: { offset: 28_800_000, stamp: "full-sha" },
			requiresFull: false,
			statsItems: fullStats,
		});
		await vi.waitFor(() => expect(current().historyWindow?.statsPending).toBe(false));
		expect(ids()).toEqual(["row-172", "row-199"]);
		// Must NOT wipe olderCursor to null because cur.items[0] ("row-172") is not the session head ("row-0")!
		expect(current().historyWindow?.olderCursor).toEqual({
			beforeOffset: 24_000_000,
			beforeId: "row-172",
			snapshotOffset: 28_800_000,
			stamp: "full-sha",
		});
		expect(current().historyWindow?.statsItems.map((s) => s.id)).toEqual(["row-0", "row-172", "row-199"]);
	});

	it("falls back to full transcript when fast-tail background hydration discovers an earlier branch", async () => {
		const provisionalCursor = { beforeOffset: 2_000_000, beforeId: "tail-1", snapshotOffset: 5_000_000, stamp: "" };
		const hydrated = deferred<TranscriptWindowPage>();
		h.getTranscriptWindow
			.mockResolvedValueOnce({
				...page(sid, [item("tail-1")], 5_000_000),
				olderCursor: provisionalCursor,
				snapshot: null,
				requiresFull: false,
				statsPending: true,
			})
			.mockReturnValueOnce(hydrated.promise);
		h.getTranscript.mockResolvedValueOnce(page(sid, [item("branch-a"), item("tail-1")], 5_000_000));

		expect(await openTranscriptWindow(sid)).toBe(true);
		expect(current().historyWindow?.statsPending).toBe(true);

		hydrated.resolve({
			...page(sid, [], 0),
			olderCursor: null,
			snapshot: null,
			requiresFull: true,
		});
		await vi.waitFor(() => expect(current().historyWindow).toBeUndefined());
		expect(ids()).toEqual(["branch-a", "tail-1"]);
		expect(h.getTranscript).toHaveBeenCalledTimes(1);
	});

	it("trims top/bottom while preserving whole-session stats and reloads forward to tail", async () => {
		// Start with a complete session (no olderCursor) that grows past the window budget.
		const fullItems: TranscriptItem[] = [
			item("u0", "[Image #1: /tmp/private.png]"),
			{ ...item("hidden-question", "private system instruction"), hidden: true },
			{ ...item("hidden-answer", "private reply"), kind: "assistant", hidden: true },
			{ ...item("thinking", " "), kind: "assistant", thinking: "private reasoning" },
			{ ...item("a0", "😀".repeat(300)), kind: "assistant", thinking: "private reasoning" },
			{ ...item("later-a0"), kind: "assistant" },
			item("u1"),
			{ ...item("a1"), kind: "assistant" },
			item("u2"),
			{ ...item("a2"), kind: "assistant" },
		];
		h.getTranscriptWindow.mockResolvedValueOnce({
			...page(sid, fullItems, 300),
			olderCursor: null,
			snapshot: { offset: 300, stamp: "full-stamp" },
			requiresFull: false,
			statsItems: fullItems.map(({ id, kind, ts }) => ({ id, kind, ts })),
		});
		expect(await openTranscriptWindow(sid)).toBe(true);
		expect(current().historyWindow?.statsItems).toEqual([]);

		// Top-trim slices front items, constructs beforeId cursor, and projects whole-session stats.
		const beforeApply = vi.fn();
		expect(
			trimTranscriptWindow(
				sid,
				{ side: "top", keepItemStart: 6, firstKeptItemId: "u1", trimmedPx: 2000 },
				beforeApply,
			),
		).toBe(true);
		expect(beforeApply).toHaveBeenCalledTimes(1);
		expect(ids()).toEqual(["u1", "a1", "u2", "a2"]);
		expect(current().historyWindow?.olderCursor).toEqual({
			beforeOffset: 0,
			beforeId: "u1",
			snapshotOffset: 300,
			stamp: "full-stamp",
		});
		expect(current().historyWindow?.statsItems.map((s) => s.id)).toEqual(
			fullItems.map((i) => i.id),
		);
		const previews = current().historyWindow?.statsItems
			.filter((stat) => stat.tracePreview !== undefined)
			.map(({ id, tracePreview }) => [id, tracePreview]);
		expect(previews).toEqual([
			["u0", ""],
			["a0", `${"😀".repeat(217)}...`],
			["u1", "u1"],
			["a1", "a1"],
			["u2", "u2"],
			["a2", "a2"],
		]);

		// Bottom-trim slices back items and constructs afterId cursor.
		expect(
			trimTranscriptWindow(sid, { side: "bottom", keepItemEnd: 2, lastKeptItemId: "a1", trimmedPx: 2000 }),
		).toBe(true);
		expect(ids()).toEqual(["u1", "a1"]);
		expect(current().historyWindow?.newerCursor).toEqual({
			afterOffset: 0,
			afterId: "a1",
			snapshotOffset: 300,
			stamp: "full-stamp",
		});

		// A live append while bottom-trimmed advances offset + stats without splicing across the gap.
		h.getTranscriptWindow.mockResolvedValueOnce({
			...page(sid, [item("u3")], 340),
			olderCursor: null,
			snapshot: null,
			requiresFull: false,
			delta: true,
			statsItems: [{ id: "u3", kind: "user", ts: item("u3").ts }],
		});
		expect(await refreshTranscriptCache(sid, true)).toBe(true);
		expect(ids()).toEqual(["u1", "a1"]);
		expect(current().nextOffset).toBe(340);
		expect(current().historyWindow?.statsItems.map((s) => s.id)).toContain("u3");

		// Forward load via newerCursor restores tail and clears newerCursor.
		const refreshedStats = [...fullItems, item("u3")].map(({ id, kind, ts }) => ({ id, kind, ts }));
		h.getTranscriptWindow.mockResolvedValueOnce({
			...page(sid, [item("u2"), item("a2"), item("u3")], 340),
			olderCursor: null,
			newerCursor: null,
			snapshot: { offset: 340, stamp: "tail-stamp" },
			requiresFull: false,
			statsItems: refreshedStats,
		});
		expect(await loadNewerTranscript(sid, 80)).toBe(true);
		expect(ids()).toEqual(["u1", "a1", "u2", "a2", "u3"]);
		expect(current().historyWindow?.newerCursor).toBeNull();
		expect(current().historyWindow?.statsItems.map((s) => s.id)).toEqual(
			refreshedStats.map((s) => s.id),
		);
	});
});

describe("idle history budget", () => {
	it("bounds the final structured answer without losing the whole preview or changing the full history", () => {
		const text = "long reply ".repeat(20000);
		const answer: TranscriptItem = {
			...item("answer", text), kind: "assistant", assistantParts: [{ kind: "text", text }],
		};
		const preview = extractTailPreviewItems([item("question"), answer]);
		expect(preview.map((row) => row.id)).toEqual(["question", "answer"]);
		expect(preview[1].text).toMatch(/^long reply .*…$/);
		expect(JSON.stringify(preview).length).toBeLessThan(128 * 1024);
		expect(answer.assistantParts?.[0]).toEqual({ kind: "text", text });
	});

	it("keeps a complete Unicode prefix for long answer and thinking previews", () => {
		const text = "a".repeat(11_999);
		const thinking = "b".repeat(3_999);
		const row = { ...item("answer", `${text}𠀀end`), kind: "assistant" as const, thinking: `${thinking}𠀀end` };
		const [preview] = extractTailPreviewItems([row]);
		expect(preview.text).toBe(`${text}…`);
		expect(preview.thinking).toBe(`${thinking}…`);
	});

	it("includes whole-journal statistics in the warm budget even with a tiny resident window", () => {
		const leave = holdTranscript("large-index");
		const statsItems = Array.from({ length: 30_000 }, (_, i) => ({
			id: `user-${i}`, kind: "user" as const, ts: "2026-01-01T00:00:00Z",
		}));
		useLive.getState().setItems("large-index", [item("last")], 100, "last", {
			olderCursor: { beforeOffset: 90, snapshotOffset: 100, stamp: "s" },
			snapshot: { offset: 100, stamp: "s" }, prependVersion: 0, statsItems,
		});
		leave();
		const hidden = useLive.getState().sessions["large-index"];
		expect(hidden.historyWindow).toBeUndefined();
		expect(hidden.tailPreviewItems?.map((row) => row.id)).toEqual(["last"]);
	});

	it("releases a large history only after its last reader leaves and reloads it from the beginning", async () => {
		const sid = "large-history";
		useSessions.setState({ sessions: { [sid]: { id: sid, file: "/history.jsonl" } as never } });
		const closeMain = holdTranscript(sid);
		const closeSide = holdTranscript(sid);
		const history = page(sid, [item("first"), item("output", "x".repeat(9 * 1024 * 1024)), item("last")]);
		h.getTranscript.mockResolvedValueOnce(history);
		await refreshTranscriptCache(sid);
		closeMain();
		expect(useLive.getState().sessions[sid].items).toBe(history.items);
		const pending = deferred<TranscriptPage>();
		h.getTranscript.mockReturnValueOnce(pending.promise);
		const late = refreshTranscriptCache(sid, true);
		closeSide();
		expect(useLive.getState().sessions[sid]).toMatchObject({ items: [], nextOffset: 0, tailId: null });
		pending.resolve(page(sid, [item("stale-tail")]));
		expect(await late).toBe(false);
		const leave = holdTranscript(sid);
		h.getTranscript.mockResolvedValueOnce(history);
		await refreshTranscriptCache(sid, true);
		expect(h.getTranscript).toHaveBeenLastCalledWith(sid, 0, null);
		expect(useLive.getState().sessions[sid].items).toEqual(history.items);
		leave();
	});

	it("evicts hidden history after delivery while retaining the optimistic echo until transcript confirmation", () => {
		const sid = "delivered-echo";
		// No catalog metadata: the loaded transcript cursor proves it is persisted.
		const release = holdTranscript(sid);
		const history = page(sid, [item("old")], 100);
		useLive.getState().setItems(sid, history.items, history.nextOffset, history.tailId);
		useLive.getState().addUserEcho(sid, "sent");
		const submittedAt = Date.now();
		useLive.getState().reduceFrame({
			sessionId: sid,
			frame: {
				type: "message_start",
				messageId: "wire-sent",
				message: { role: "user", content: "sent", timestamp: submittedAt },
			},
		});
		release();

		evictLeftTranscripts(Date.now() + WARM_IDLE_TRANSCRIPT_MS + 1);

		const compacted = useLive.getState().sessions[sid];
		expect(compacted.items).toEqual([]);
		expect(compacted.pendingUserEchoes).toHaveLength(1);
		expect(compacted.pendingUserEchoes[0]).toMatchObject({ text: "sent", delivered: true });

		useLive.getState().appendItems(
			sid,
			[{ ...item("sent-row", "sent"), userSubmittedAt: submittedAt }],
			120,
			"sent-row",
		);
		expect(useLive.getState().sessions[sid].pendingUserEchoes).toEqual([]);
	});

	it("keeps hidden history while an optimistic input is still undelivered", () => {
		const sid = "undelivered-echo";
		const release = holdTranscript(sid);
		const history = page(sid, [item("old")], 100);
		useLive.getState().setItems(sid, history.items, history.nextOffset, history.tailId);
		useLive.getState().addUserEcho(sid, "not yet delivered");
		release();

		evictLeftTranscripts(Date.now() + WARM_IDLE_TRANSCRIPT_MS + 1);

		const retained = useLive.getState().sessions[sid];
		expect(retained.items).toHaveLength(1);
		expect(retained.pendingUserEchoes).toHaveLength(1);
	});

	it("releases expired histories when the last delivery or compaction guard clears without another navigation", () => {
		vi.useFakeTimers();
		try {
			const live = useLive.getState();
			const leave = holdTranscript("pending");
			live.setItems("pending", [item("old")], 50, "old");
			const echo = live.addUserEcho("pending", "cancel me")!;
			leave();
			const idle = holdTranscript("compacting");
			live.setItems("compacting", [item("prior")], 70, "prior");
			const compact = (isCompacting: boolean) => live.reduceFrame({
				sessionId: "compacting",
				frame: { type: "response", command: "get_state", success: true, data: { isCompacting } },
			});
			live.reduceProcess({ sessionId: "compacting", running: true, exitCode: null });
			compact(true);
			idle();
			vi.advanceTimersByTime(WARM_IDLE_TRANSCRIPT_MS + 1);
			expect(useLive.getState().sessions.pending.items[0].id).toBe("old");
			expect(useLive.getState().sessions.compacting.items[0].id).toBe("prior");
			live.removeUserEcho("pending", echo);
			expect(useLive.getState().sessions.pending.items).toEqual([]);
			compact(false);
			expect(useLive.getState().sessions.compacting.items).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("background appends do not extend the reader's warm window indefinitely", () => {
		vi.useFakeTimers();
		try {
			const leave = holdTranscript("inactive");
			useLive.getState().setItems("inactive", [item("first")], 10, "first");
			leave();
			vi.advanceTimersByTime(WARM_IDLE_TRANSCRIPT_MS - 10);
			useLive.getState().appendItems("inactive", [item("next")], 20, "next");
			vi.advanceTimersByTime(10);
			const hidden = useLive.getState().sessions.inactive;
			expect(hidden.items).toEqual([]);
			expect(hidden.tailPreviewItems?.map((row) => row.id)).toEqual(["first", "next"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps inherited side-chat history out of previews without catalog metadata", () => {
		const sid = "missing-side-meta";
		const release = holdTranscript(sid);
		const items = [
			item("inherited", "parent secret"),
			item("prompt", "Side chat forked from main session\n## User question\nquestion"),
			{ ...item("answer", "answer"), kind: "assistant" as const },
		];
		useLive.getState().setItems(sid, items, 100, "answer");
		release();

		evictLeftTranscripts(Date.now() + WARM_IDLE_TRANSCRIPT_MS + 1);

		expect(useLive.getState().sessions[sid].tailPreviewItems?.map(({ id, text }) => [id, text])).toEqual([
			["prompt", "question"],
			["answer", "answer"],
		]);
	});

	it("keeps 1 warm session within 4 MB for 30s, then demotes to Tier 2 tailPreviewItems and caps Tier 2 at 8 sessions", () => {
		vi.useFakeTimers();
		try {
			const ids = Array.from({ length: MAX_TAIL_PREVIEW_SESSIONS + 3 }, (_, i) => `s${i}`);
			useSessions.setState({
				sessions: Object.fromEntries(ids.map((id) => [id, { id, file: `/${id}.jsonl` } as never])),
			});
			for (const id of ids) {
				const leave = holdTranscript(id);
				const items = [
					item(`${id}-u1`, `question 1 for ${id}`),
					{ ...item(`${id}-a1`, `answer 1 for ${id}`), kind: "assistant" as const },
					item(`${id}-u2`, `question 2 for ${id}`),
					{ ...item(`${id}-a2`, `answer 2 for ${id}`), kind: "assistant" as const },
				];
				useLive.getState().setItems(id, items, 42, `${id}-a2`);
				leave();
			}
			const newest = ids[ids.length - 1];
			// Only the 1 most-recently-left session stays warm with full `items`.
			expect(useLive.getState().sessions[newest].items).toHaveLength(4);
			expect(useLive.getState().sessions[newest].tailPreviewItems).toBeUndefined();

			// The prior 8 sessions were demoted to Tier 2 `tailPreviewItems` with full `items` cleared.
			const prev = ids[ids.length - 2];
			expect(useLive.getState().sessions[prev].items).toEqual([]);
			expect(useLive.getState().sessions[prev].nextOffset).toBe(0);
			expect(useLive.getState().sessions[prev].tailId).toBeNull();
			expect(useLive.getState().sessions[prev].tailPreviewItems?.map((it) => it.id)).toEqual([
				`${prev}-u1`, `${prev}-a1`, `${prev}-u2`, `${prev}-a2`,
			]);

			// Sessions past the Tier 2 cap (8) shed `tailPreviewItems` too.
			expect(useLive.getState().sessions[ids[0]].tailPreviewItems).toBeUndefined();

			// After the 30s hot window elapses, the warm session demotes to Tier 2 automatically.
			vi.advanceTimersByTime(WARM_IDLE_TRANSCRIPT_MS + 10);
			expect(useLive.getState().sessions[newest].items).toEqual([]);
			expect(useLive.getState().sessions[newest].tailPreviewItems?.length).toBe(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it("releases heavy tools/liveRequests/terminal subagents even when alive === true (idle), while keeping running subagents", () => {
		useSessions.setState({
			sessions: {
				s1: { id: "s1", file: "/s1.jsonl" } as never,
				s2: { id: "s2", file: "/s2.jsonl" } as never,
			},
		});
		const leave1 = holdTranscript("s1");
		useLive.setState({
			sessions: {
				s1: {
					...emptySessionLive(),
					alive: true,
					streaming: false,
					items: [item("u1", "hi"), { ...item("a1", "hello"), kind: "assistant" }],
					nextOffset: 100,
					tailId: "a1",
					tools: {
						t1: {
							toolCallId: "t1",
							toolName: "bash",
							args: { cmd: "ls" },
							intent: null,
							status: "done",
							text: "big output",
							details: null,
						},
					},
					subagents: {
						doneSub: { status: "completed", label: "done" },
						runSub: { status: "running", label: "still running" },
					},
				},
			},
		});
		leave1();
		// Push a second session so s1 is immediately evicted from Tier 1 to Tier 2.
		const leave2 = holdTranscript("s2");
		useLive.getState().setItems("s2", [item("u2", "next")], 10, "u2");
		leave2();

		const s1 = useLive.getState().sessions.s1;
		expect(s1.alive).toBe(true);
		expect(s1.items).toEqual([]);
		expect(s1.tools).toEqual({});
		expect(s1.liveRequests).toEqual([]);
		expect(Object.keys(s1.subagents)).toEqual(["runSub"]);
		expect(s1.tailPreviewItems?.map((it) => it.id)).toEqual(["u1", "a1"]);
	});

	it("keeps unstarted side-chats and tree navigation resident but retains interrupted replies independently", () => {
		useSessions.setState({
			sessions: {
				side: { id: "side", file: "/side.jsonl", kind: "side" } as never,
				snap: { id: "snap", file: "/snap.jsonl" } as never,
				nav: { id: "nav", file: "/nav.jsonl" } as never,
				evictor: { id: "evictor", file: "/evictor.jsonl" } as never,
			},
		});

		const leaveSide = holdTranscript("side");
		useLive.setState((s) => ({
			sessions: {
				...s.sessions,
				side: { ...emptySessionLive(), items: [item("inherited")], sideChatInheritedIds: ["inherited"] },
			},
		}));
		leaveSide();

		const leaveSnap = holdTranscript("snap");
		const store = useLive.getState();
		store.setItems("snap", [item("u1")], 100, "u1", {
			olderCursor: { beforeOffset: 80, snapshotOffset: 100, stamp: "s" },
			snapshot: { offset: 100, stamp: "s" }, prependVersion: 0,
			statsItems: [{ id: "u1", kind: "user", ts: item("u1").ts }],
		});
		const emit = (frame: Record<string, unknown>) => store.reduceFrame({ sessionId: "snap", frame });
		emit({ type: "agent_start" });
		emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "partial..." }] } });
		leaveSnap();

		const leaveNav = holdTranscript("nav");
		useLive.getState().setItems("nav", [item("branch-u1")], 10, "branch-u1");
		markTreeNavigated("nav");
		leaveNav();

		// Leave another normal session to push older sessions out of Tier 1.
		const leaveEvictor = holdTranscript("evictor");
		useLive.getState().setItems("evictor", [item("ev1")], 10, "ev1");
		leaveEvictor();

		// A hidden live turn still needs its history. Once interrupted, only the
		// unsaved reply and a bounded preview need to survive the switch.
		expect(useLive.getState().sessions.snap.items.map((i) => i.id)).toEqual(["u1"]);
		store.reduceProcess({ sessionId: "snap", running: false, exitCode: 1 });
		const hidden = useLive.getState().sessions.snap;
		expect(hidden.items).toEqual([]);
		expect(hidden.historyWindow).toBeUndefined();
		expect(hidden.tailPreviewItems?.map((i) => i.id)).toEqual(["u1"]);
		expect(hidden.restoredUnfinished?.answerText).toBe("partial...");
		expect(useLive.getState().sessions.side.items.map((i) => i.id)).toEqual(["inherited"]);
		expect(useLive.getState().sessions.nav.items.map((i) => i.id)).toEqual(["branch-u1"]);
	});
});

describe("transcript cache read ordering", () => {
	it("keeps the newest full read when an older incremental response arrives later", async () => {
		useLive.getState().setItems("ordering", [item("old")], 10, "old");
		const stale = deferred<TranscriptPage>();
		const fresh = deferred<TranscriptPage>();
		h.getTranscript.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
		const first = refreshTranscriptCache("ordering", true);
		const second = refreshTranscriptCache("ordering");
		fresh.resolve(page("ordering", [item("new")], 20));
		expect(await second).toBe(true);
		stale.resolve(page("ordering", [item("stale")], 15));
		expect(await first).toBe(false);
		expect(useLive.getState().sessions.ordering.items.map((entry) => entry.id)).toEqual(["new"]);
	});

	it("does not recreate a removed session after an in-flight history read resolves", async () => {
		const pending = deferred<TranscriptPage>();
		h.getTranscript.mockReturnValueOnce(pending.promise);
		const read = refreshTranscriptCache("deleted");
		pruneRemovedSessions(["deleted"]);
		pending.resolve(page("deleted", [item("resurrected")]));
		expect(await read).toBe(false);
		expect(useLive.getState().sessions.deleted).toBeUndefined();
	});

	it("a new read after removal cannot share the old read's identity", async () => {
		const old = deferred<TranscriptPage>();
		const current = deferred<TranscriptPage>();
		h.getTranscript.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
		const beforeRemoval = refreshTranscriptCache("readded");
		pruneRemovedSessions(["readded"]);
		const afterRemoval = refreshTranscriptCache("readded");
		old.resolve(page("readded", [item("old-incarnation")]));
		expect(await beforeRemoval).toBe(false);
		expect(useLive.getState().sessions.readded).toBeUndefined();
		current.resolve(page("readded", [item("current-incarnation")]));
		expect(await afterRemoval).toBe(true);
		expect(useLive.getState().sessions.readded.items.map((entry) => entry.id)).toEqual(["current-incarnation"]);
	});

	it("reads for another session do not supersede or leak into this session", async () => {
		const a = deferred<TranscriptPage>();
		const b = deferred<TranscriptPage>();
		h.getTranscript.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
		const releaseA = holdTranscript("session-a");
		const releaseB = holdTranscript("session-b");
		const first = refreshTranscriptCache("session-a");
		const second = refreshTranscriptCache("session-b");
		b.resolve(page("session-b", [item("b")]));
		a.resolve(page("session-a", [item("a")]));
		expect(await first).toBe(true);
		expect(await second).toBe(true);
		expect(useLive.getState().sessions["session-a"].items.map((entry) => entry.id)).toEqual(["a"]);
		expect(useLive.getState().sessions["session-b"].items.map((entry) => entry.id)).toEqual(["b"]);
		releaseA();
		releaseB();
	});

	it("honors a rewritten incremental page as replacement rather than resurrecting the old branch", async () => {
		useLive.getState().setItems("rewrite", [item("abandoned")], 10, "abandoned");
		h.getTranscript.mockResolvedValueOnce({ ...page("rewrite", [item("new-branch")], 5), reset: true });
		await refreshTranscriptCache("rewrite", true);
		expect(h.getTranscript).toHaveBeenCalledWith("rewrite", 10, "abandoned");
		expect(useLive.getState().sessions.rewrite.items.map((entry) => entry.id)).toEqual(["new-branch"]);
	});

	it("adopts a delivered prompt at a request boundary while the run is still live", async () => {
		const sid = "live-input-handoff";
		const release = holdTranscript(sid);
		try {
			const store = useLive.getState();
			store.setItems(sid, [item("prior")], 10, "prior");
			store.reduceFrame({ sessionId: sid, frame: { type: "agent_start" } });
			store.addUserEcho(sid, "run checks", undefined, true);
			const timestamp = Date.now();
			store.reduceFrame({
				sessionId: sid,
				frame: { type: "message_end", messageId: "wire", message: { role: "user", content: "run checks", timestamp } },
			});
			expect(useLive.getState().sessions[sid].pendingUserEchoes).toHaveLength(1);
			h.getTranscript.mockResolvedValueOnce(page(sid, [
				{ ...item("delivered", "run checks"), userSubmittedAt: timestamp },
				{ ...item("response", "verification started"), kind: "assistant" },
			], 20));
			store.reduceFrame({ sessionId: sid, frame: { type: "turn_end" } });
			await vi.waitFor(() => expect(useLive.getState().sessions[sid].pendingUserEchoes).toEqual([]));
			expect(h.getTranscript).toHaveBeenCalledWith(sid, 10, "prior");
			const live = useLive.getState().sessions[sid];
			expect(live.streaming).toBe(true);
			expect(live.items.map((e) => e.id)).toEqual(["prior", "delivered", "response"]);
		} finally {
			release();
		}
	});
});

describe("side-chat echo confirmation boundary", () => {
	it.each(["full", "incremental"])("hidden inherited rows never consume the first echo on %s load", (mode) => {
		const sid = `side-${mode}`;
		useSessions.setState({ sessions: { [sid]: { id: sid, kind: "side" } as never } });
		useLive.getState().addUserEcho(sid, "continue");
		const commit = mode === "full" ? useLive.getState().setItems : useLive.getState().appendItems;
		commit(sid, [item("parent", "please continue")], 10, "parent");
		expect(useLive.getState().sessions[sid].pendingUserEchoes.map((echo) => echo.text)).toEqual(["continue"]);
		const boundary = item("side-input", "Side chat forked from main session\n\n## User question\ncontinue");
		commit(sid, mode === "full" ? [item("parent", "please continue"), boundary] : [boundary], 20, boundary.id);
		expect(useLive.getState().sessions[sid].pendingUserEchoes).toEqual([]);
	});

	it("a later incremental user row is confirmed using the boundary on an earlier page", () => {
		const sid = "side-page-boundary";
		useSessions.setState({ sessions: { [sid]: { id: sid, kind: "side" } as never } });
		useLive.getState().setItems(sid, [item("boundary", "Side chat forked from main session\n\n## User question\nfirst")], 10);
		useLive.getState().addUserEcho(sid, "second");
		useLive.getState().appendItems(sid, [item("follow-up", "second")], 20);
		expect(useLive.getState().sessions[sid].pendingUserEchoes).toEqual([]);
	});
});

describe("local rows read lifecycle", () => {
	it("late local rows cannot recreate a deleted session", async () => {
		const pending = deferred<unknown[]>();
		h.localRowsGet.mockReturnValueOnce(pending.promise);
		useLive.getState().hydrateLocalRows("deleted-local-rows");
		await vi.waitFor(() => expect(h.localRowsGet).toHaveBeenCalledWith("deleted-local-rows"));
		pruneRemovedSessions(["deleted-local-rows"]);
		pending.resolve([{ t: "output", ts: 1, anchorId: null, kind: "app", text: "stale card" }]);
		await pending.promise;
		await Promise.resolve();
		expect(useLive.getState().sessions["deleted-local-rows"]).toBeUndefined();
	});

	it("reopening after removal ignores the old local-row hydration", async () => {
		const old = deferred<unknown[]>();
		const current = deferred<unknown[]>();
		h.localRowsGet.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
		useLive.getState().hydrateLocalRows("readded-local-rows");
		await vi.waitFor(() => expect(h.localRowsGet).toHaveBeenCalledTimes(1));
		pruneRemovedSessions(["readded-local-rows"]);
		useLive.setState({ sessions: { "readded-local-rows": emptySessionLive() } });
		useLive.getState().hydrateLocalRows("readded-local-rows");
		await vi.waitFor(() => expect(h.localRowsGet).toHaveBeenCalledTimes(2));
		old.resolve([{ t: "output", ts: 1, anchorId: null, kind: "app", text: "stale" }]);
		current.resolve([{ t: "output", ts: 2, anchorId: null, kind: "app", text: "current" }]);
		await vi.waitFor(() => expect(useLive.getState().sessions["readded-local-rows"].commandOutputs.map((entry) => entry.text)).toEqual(["current"]));
	});
});

describe("authoritative first side-chat prompt preparation", () => {
	it("excludes a nested parent's old boundary until the child's own boundary is persisted", async () => {
		const sid = "nested-authoritative";
		const parentBoundary = item("parent-marker", "Side chat forked from main session\n\n## User question\ncontinue");
		const oldUser = item("parent-user", "continue");
		h.getTranscript.mockResolvedValueOnce(page(sid, [parentBoundary, oldUser]));
		await prepareSideChatFirstPrompt(sid);
		expect(h.getTranscript).toHaveBeenCalledWith(sid, undefined, undefined);
		expect(useLive.getState().sessions[sid].sideChatInheritedIds).toEqual([parentBoundary.id, oldUser.id]);
		useLive.getState().addUserEcho(sid, "continue");
		// Neither an inherited marker nor its later copy is evidence of this input.
		useLive.getState().setItems(sid, [parentBoundary, oldUser], 10);
		expect(useLive.getState().sessions[sid].pendingUserEchoes).toHaveLength(1);
		expect(useLive.getState().sessions[sid].sideChatInheritedIds).toBeDefined();
		// Live delivery happens before persistence and must not expose the parent's side chat.
		useLive.getState().reduceFrame({ sessionId: sid, frame: { type: "message_start", messageId: "new-input", message: { role: "user", content: "continue" } } });
		useLive.getState().setItems(sid, [parentBoundary, oldUser], 10);
		expect(useLive.getState().sessions[sid].sideChatInheritedIds).toBeDefined();
		const ownBoundary = item("child-marker", parentBoundary.text!);
		useLive.getState().appendItems(sid, [ownBoundary], 20);
		expect(useLive.getState().sessions[sid].sideChatInheritedIds).toBeUndefined();
		expect(useLive.getState().sessions[sid].pendingUserEchoes).toEqual([]);
	});

	it("a failed first-question retry retains its original authoritative boundary", async () => {
		const sid = "baseline-retry";
		h.getTranscript.mockResolvedValueOnce(page(sid, [item("inherited")]));
		await prepareSideChatFirstPrompt(sid);
		const echo = useLive.getState().addUserEcho(sid, "question");
		useLive.getState().removeUserEcho(sid, echo!);
		await prepareSideChatFirstPrompt(sid);
		expect(h.getTranscript).toHaveBeenCalledTimes(1);
		expect(useLive.getState().sessions[sid].sideChatInheritedIds).toEqual(["inherited"]);
	});

	it("invalid or failed baseline reads throw before marking any inherited history", async () => {
		h.getTranscript.mockResolvedValueOnce({ items: [], nextOffset: undefined });
		await expect(prepareSideChatFirstPrompt("invalid-baseline")).rejects.toThrow("Invalid side-chat transcript baseline");
		expect(useLive.getState().sessions["invalid-baseline"]).toBeUndefined();
		h.getTranscript.mockRejectedValueOnce(new Error("disk read failed"));
		await expect(prepareSideChatFirstPrompt("invalid-baseline")).rejects.toThrow("disk read failed");
		expect(useLive.getState().sessions["invalid-baseline"]).toBeUndefined();
	});
});
