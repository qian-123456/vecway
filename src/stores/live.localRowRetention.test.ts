import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersistedRow } from "../features/chat/localRows";
import type * as IpcModule from "../lib/ipc";
import {
	holdTranscript, makeUserEcho, resetTranscriptRetentionForTest, useLive, WARM_IDLE_TRANSCRIPT_MS,
} from "./live";

const { readRows, writeRows } = vi.hoisted(() => ({ readRows: vi.fn(), writeRows: vi.fn() }));
vi.mock("../lib/ipc", async (importOriginal) => ({
	...(await importOriginal<typeof IpcModule>()),
	localRowsGet: readRows,
	localRowsSet: writeRows,
}));

const disk = new Map<string, PersistedRow[]>();
const store = () => useLive.getState();
const session = (id: string) => store().sessions[id];
const persistedText = (id: string) => disk.get(id)?.flatMap((row) => row.t === "output" ? [row.text] : []);
const residentText = (id: string) => session(id).commandOutputs.map((row) => row.text);
const debounce = () => vi.advanceTimersByTimeAsync(300);
const expireWarm = () => vi.advanceTimersByTimeAsync(WARM_IDLE_TRANSCRIPT_MS);

// Match the desktop's ES2021 target, which does not include Promise.withResolvers.
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

async function open(id: string) {
	const close = holdTranscript(id);
	store().hydrateLocalRows(id);
	await vi.waitFor(() => expect(session(id)?.localRowsLoaded).toBe(true));
	return close;
}

beforeEach(() => {
	vi.useFakeTimers();
	disk.clear();
	readRows.mockReset().mockImplementation(async (id: string) => disk.get(id) ?? []);
	writeRows.mockReset().mockImplementation(async (id: string, rows: PersistedRow[]) => { disk.set(id, rows); });
});

afterEach(() => {
	resetTranscriptRetentionForTest();
	useLive.setState({ sessions: {} });
	vi.clearAllTimers();
	vi.useRealTimers();
});

describe("hidden session local rows", () => {
	it("keeps one recently left payload across visited sessions, then releases it without clearing storage", async () => {
		const ids = Array.from({ length: 6 }, (_, i) => `row-payload-${i}`);
		const body = (id: string) => id.slice(-1).repeat(64 * 1024);
		const retainedChars = () => ids.reduce((total, id) =>
			total + (session(id)?.commandOutputs.reduce((n, row) => n + row.text.length, 0) ?? 0), 0);
		for (const id of ids) {
			const close = await open(id);
			store().addCommandOutput(id, "status", body(id));
			await debounce();
			close();
		}
		await vi.advanceTimersByTimeAsync(20);
		expect(retainedChars()).toBe(64 * 1024);
		await expireWarm();
		expect(retainedChars()).toBe(0);
		expect(writeRows).toHaveBeenCalledTimes(ids.length);
		for (const id of ids) expect(persistedText(id)).toEqual([body(id)]);
		const close = await open(ids[0]);
		expect(residentText(ids[0])).toEqual([body(ids[0])]);
		close();
		await expireWarm();
		expect(writeRows).toHaveBeenCalledTimes(ids.length);
	});

	it("keeps the returning tab hot when the outgoing tab releases its last hold first", async () => {
		const a = "row-swap-a";
		const b = "row-swap-b";
		const closeA = await open(a);
		store().addCommandOutput(a, "status", "tab A");
		await debounce();
		closeA();
		const closeB = await open(b);
		store().addCommandOutput(b, "status", "tab B");
		await debounce();
		closeB();
		const returnToA = holdTranscript(a);
		store().hydrateLocalRows(a);
		expect(residentText(a)).toEqual(["tab A"]);
		await debounce();
		expect(readRows).toHaveBeenCalledTimes(2);
		returnToA();
	});

	it("does not unload the last open reader or briefly switched history; restores anchors and keeps pending/running rows", async () => {
		const id = "row-readers";
		const closeMain = await open(id);
		const closeSide = holdTranscript(id);
		const anchor = { ...makeUserEcho("previous prompt"), id: "journal-item" };
		store().setItems(id, [anchor], 1, anchor.id);
		store().noteCommandSent(id, "shake");
		store().addUserEcho(id, "/shake --all");
		store().reduceFrame({ sessionId: id, frame: { type: "command_output", text: "compacted blocks" } });
		const settled = store().beginFlowNotice(id, "handoff", { instructions: "keep context" });
		store().finishFlowNotice(id, settled, { status: "done", detail: "moved" });
		const command = store().beginCommandRun(id, "next", "running card");
		const flow = store().beginFlowNotice(id, "compaction");
		store().addUserEcho(id, "pending input");
		await debounce();

		closeMain();
		await expireWarm();
		expect(residentText(id)).toEqual(["compacted blocks", "running card"]);
		closeSide();
		const closeBrief = await open(id);
		expect(readRows).toHaveBeenCalledTimes(1);
		expect(session(id).localEchoes?.[0]).toMatchObject({ text: "/shake --all", anchorId: anchor.id });
		closeBrief();
		await expireWarm();
		expect(session(id).localEchoes).toBeUndefined();
		expect(session(id).commandOutputs).toMatchObject([{ id: command, status: "running" }]);
		expect(session(id).flowNotices).toMatchObject([{ id: flow, status: "running" }]);
		expect(session(id).pendingUserEchoes.map((row) => row.text)).toEqual(["pending input"]);

		const closeAgain = await open(id);
		expect(session(id).localEchoes?.[0]).toMatchObject({ text: "/shake --all", anchorId: anchor.id });
		expect(session(id).commandOutputs).toMatchObject([
			{ text: "compacted blocks", anchorId: anchor.id }, { id: command, status: "running" },
		]);
		expect(session(id).flowNotices).toMatchObject([
			{ status: "done", instructions: "keep context", detail: "moved", anchorId: anchor.id },
			{ id: flow, status: "running" },
		]);
		await debounce();
		expect(writeRows).toHaveBeenCalledTimes(1);
		closeAgain();
	});

	it("merges cold background updates and deduplicates a read shared by a rapid reopen", async () => {
		const id = "row-background";
		const closeInitial = await open(id);
		store().addCommandOutput(id, "status", "older");
		await debounce();
		closeInitial();
		await expireWarm();
		expect(residentText(id)).toEqual([]);

		const read = deferred<PersistedRow[]>();
		readRows.mockReturnValueOnce(read.promise);
		store().addCommandOutput(id, "status", "background");
		const close = holdTranscript(id);
		store().hydrateLocalRows(id);
		close();
		const reopen = holdTranscript(id);
		store().hydrateLocalRows(id);
		expect(residentText(id)).toEqual(["background"]);
		read.resolve(disk.get(id)!);
		await vi.waitFor(() => expect(residentText(id)).toEqual(["older", "background"]));
		await debounce();
		expect(readRows).toHaveBeenCalledTimes(2);
		expect(persistedText(id)).toEqual(["older", "background"]);
		reopen();
		await expireWarm();
		store().addCommandOutput(id, "status", "hidden again");
		await vi.waitFor(() => expect(persistedText(id)).toEqual(["older", "background", "hidden again"]));
		await vi.waitFor(() => expect(residentText(id)).toEqual([]));
		const finalClose = await open(id);
		expect(residentText(id)).toEqual(["older", "background", "hidden again"]);
		finalClose();
	});

	it("keeps local updates over a failed cold read, without overwriting the unread data", async () => {
		const id = "row-read-failure";
		const closeInitial = await open(id);
		store().addCommandOutput(id, "status", "on disk");
		await debounce();
		closeInitial();
		await expireWarm();

		readRows.mockRejectedValueOnce(new Error("cannot read local rows"));
		store().addCommandOutput(id, "status", "in memory");
		await vi.waitFor(() => expect(session(id).localRowsLoaded).toBe(true));
		await expireWarm();
		expect(writeRows).toHaveBeenCalledTimes(1);
		expect(residentText(id)).toEqual(["in memory"]);
		expect(persistedText(id)).toEqual(["on disk"]);

		const close = holdTranscript(id);
		await vi.waitFor(() => expect(residentText(id)).toEqual(["on disk", "in memory"]));
		await debounce();
		expect(persistedText(id)).toEqual(["on disk", "in memory"]);
		close();
	});

	it("retains rejected writes and serializes newer saves behind an outstanding write", async () => {
		const id = "row-write-failure";
		const close = await open(id);
		await debounce();
		const failed = deferred<void>();
		writeRows.mockReturnValueOnce(failed.promise);
		store().addCommandOutput(id, "status", "first");
		await debounce();
		close();
		await expireWarm();
		expect(residentText(id)).toEqual(["first"]);
		failed.reject(new Error("cannot save local rows"));
		await vi.advanceTimersByTimeAsync(0);
		expect(residentText(id)).toEqual(["first"]);
		expect(persistedText(id)).toBeUndefined();

		const pending = deferred<void>();
		writeRows.mockImplementationOnce((key: string, rows: PersistedRow[]) =>
			pending.promise.then(() => { disk.set(key, rows); }));
		store().addCommandOutput(id, "status", "second");
		await debounce();
		store().addCommandOutput(id, "status", "third");
		await debounce();
		expect(writeRows).toHaveBeenCalledTimes(2);
		expect(residentText(id)).toEqual(["first", "second", "third"]);
		pending.resolve(undefined);
		await vi.waitFor(() => expect(persistedText(id)).toEqual(["first", "second", "third"]));
		expect(residentText(id)).toEqual([]);
		expect(writeRows).toHaveBeenCalledTimes(3);
		const reopen = await open(id);
		expect(residentText(id)).toEqual(["first", "second", "third"]);
		reopen();
	});
});
