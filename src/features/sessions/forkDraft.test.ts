// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../../lib/contracts";
import type * as Ipc from "../../lib/ipc";
import { useComposer } from "../../stores/composer";
import { useLive } from "../../stores/live";
import { useSessions } from "../../stores/sessions";
import { useUi } from "../../stores/ui";
import { loadChip, saveChip } from "../chat/slash/chip";
import { startSessionInWorktree } from "./newSession";
import { selectSessionOrDraft, usePendingSession } from "./pendingSession";

const forkSession = vi.fn();
const rpcSend = vi.fn();
vi.mock("../../lib/ipc", async (importOriginal) => ({
	...(await importOriginal<typeof Ipc>()),
	forkSession: (...a: unknown[]) => forkSession(...a),
	rpcSend: (...a: unknown[]) => rpcSend(...a),
}));

import {
	closeForkDraft,
	cutItemsAtEntry,
	forkAndSend,
	isForkDraftId,
	openForkDraft,
	sendFromForkDraft,
	startFork,
	useForkDraft,
} from "./forkDraft";

const item = (id: string) => ({ id }) as TranscriptItem;

beforeEach(() => {
	forkSession.mockReset();
	rpcSend.mockReset();
	closeForkDraft();
	useComposer.setState(useComposer.getInitialState());
	usePendingSession.setState({ drafts: {}, selectedId: null });
	localStorage.clear();
	useUi.setState({ selectedSessionId: null, centerView: "home" });
	useSessions.setState({ sessions: {}, load: vi.fn(async () => {}) });
	useLive.setState({ sessions: {} });
});

describe("cutItemsAtEntry", () => {
	it("cuts inclusively at the pinned entry, shows all otherwise", () => {
		const items = [item("a"), item("b"), item("c")];
		expect(cutItemsAtEntry(items, "b").map((i) => i.id)).toEqual(["a", "b"]);
		expect(cutItemsAtEntry(items, null)).toHaveLength(3);
		expect(cutItemsAtEntry(items, "zzz")).toHaveLength(3);
	});
});

describe("draft state", () => {
	it("opens in the session pane with nothing selected and creates nothing", () => {
		const id = openForkDraft("p1", "e1");
		expect(isForkDraftId(id)).toBe(true);
		expect(useForkDraft.getState().draft).toMatchObject({ id, parentId: "p1", entryId: "e1", sending: false });
		expect(useUi.getState().selectedSessionId).toBeNull();
		expect(useUi.getState().centerView).toBe("session");
		expect(forkSession).not.toHaveBeenCalled();
	});

	it("closes when another session is selected", () => {
		openForkDraft("p1");
		useUi.getState().selectSession("other");
		expect(useForkDraft.getState().draft).toBeNull();
	});

	it("keeps each parent and pinned answer independent when replacing or leaving the pane", () => {
		const a = openForkDraft("p:1", "e");
		useComposer.getState().setDraft(a, "first");
		const b = openForkDraft("p", "1:e");
		useComposer.getState().setDraft(b, "second");
		const unpinned = openForkDraft("p");
		useComposer.getState().setDraft(unpinned, "latest");
		useUi.getState().selectSession("other");
		for (const [parent, entry, expected] of [
			["p:1", "e", "first"], ["p", "1:e", "second"], ["p", null, "latest"],
		] as const) {
			const id = openForkDraft(parent, entry);
			expect(useComposer.getState().drafts[id]).toBe(expected);
		}
		expect(forkSession).not.toHaveBeenCalled();
	});

	it("preserves input when both New Session and a local sidebar row replace the pane", async () => {
		const id = openForkDraft("p", "answer");
		useComposer.getState().setDraft(id, "keep this");
		await startSessionInWorktree("/tmp/fork-worktree");
		const local = usePendingSession.getState().selectedId!;
		expect(useForkDraft.getState().draft).toBeNull();
		await startFork("p", "answer");
		expect(useForkDraft.getState().draft?.id).toBe(id);
		selectSessionOrDraft(local);
		expect(useForkDraft.getState().draft).toBeNull();
		expect(useComposer.getState().drafts[id]).toBe("keep this");
		expect(forkSession).not.toHaveBeenCalled();
		expect(rpcSend).not.toHaveBeenCalled();
	});

	it("reopens the saved pinned draft after a fresh boot with an idle parent, without creating a session", async () => {
		useLive.setState({ sessions: { p1: { streaming: true } as never } });
		await startFork("p1", "answer");
		const id = useForkDraft.getState().draft!.id;
		useComposer.getState().setDraft(id, "unsent", [{ id: "idea", start: 0, end: 6 }]);
		useComposer.getState().addAnnotation(id, { source: "message", text: "quoted" });
		// Static imports would keep the old in-memory composer and pane alive.
		vi.resetModules();
		const boot = await import("./forkDraft");
		const { useComposer: composer } = await import("../../stores/composer");
		forkSession.mockResolvedValue({ sessionId: "unexpected" });
		await boot.startFork("p1", "answer");
		expect(forkSession).not.toHaveBeenCalled();
		expect(rpcSend).not.toHaveBeenCalled();
		expect(boot.useForkDraft.getState().draft).toMatchObject({ id, parentId: "p1", entryId: "answer" });
		expect(composer.getState().drafts[id]).toBe("unsent");
		expect(composer.getState().draftIdeas[id]).toEqual([{ id: "idea", start: 0, end: 6 }]);
		expect(composer.getState().annotations[id]?.[0].text).toBe("quoted");
	});

	it("prunes a removed parent's chip-only, pinned and open drafts but not a returning parent", async () => {
		// Use the same module generation as live's lazy cleanup, including after a simulated boot.
		const { pruneRemovedSessions } = await import("../../stores/live");
		const { useSessions } = await import("../../stores/sessions");
		const { useComposer } = await import("../../stores/composer");
		const { openForkDraft, useForkDraft } = await import("./forkDraft");
		vi.useFakeTimers();
		try {
			const stale = openForkDraft("p", "entry");
			useComposer.getState().setDraft(stale, "old");
			const kept = openForkDraft("p:other");
			saveChip(kept, { name: "plan", title: "Plan" });
			const chipOnly = openForkDraft("p");
			saveChip(chipOnly, { name: "plan", title: "Plan" });
			pruneRemovedSessions(["p", "p:other"]);
			useSessions.setState({ sessions: { "p:other": { id: "p:other" } as never } });
			vi.advanceTimersByTime(30_000);
			await vi.dynamicImportSettled();
			expect(useForkDraft.getState().draft).toBeNull();
			expect(useComposer.getState().drafts[stale]).toBeUndefined();
			expect(loadChip(chipOnly)).toBeNull();
			expect(loadChip(kept)?.name).toBe("plan");
		} finally {
			vi.useRealTimers();
		}
	});

	it("resumes input without text and only an explicit discard permits a fresh idle fork", async () => {
		const id = openForkDraft("p1");
		useComposer.getState().addAnnotation(id, { source: "message", text: "quote" });
		useUi.getState().selectSession("other");
		await startFork("p1");
		expect(useForkDraft.getState().draft?.id).toBe(id);
		expect(useComposer.getState().annotations[id]?.[0].text).toBe("quote");
		saveChip(id, { name: "plan", title: "Plan" });
		closeForkDraft();
		expect(loadChip(id)).toBeNull();
		expect(useComposer.getState().annotations[id]).toBeUndefined();
		forkSession.mockResolvedValue({ sessionId: "fresh" });
		await startFork("p1");
		expect(forkSession).toHaveBeenCalledTimes(1);
		expect(useUi.getState().selectedSessionId).toBe("fresh");
	});
});

describe("startFork decision", () => {
	it("working parent opens the lazy draft without forking", async () => {
		useLive.setState({ sessions: { p1: { streaming: true } as never } });
		await startFork("p1", "e1");
		expect(forkSession).not.toHaveBeenCalled();
		expect(useForkDraft.getState().draft?.entryId).toBe("e1");
	});

	it("idle parent forks immediately and selects the new session", async () => {
		forkSession.mockResolvedValue({ sessionId: "new1" });
		await startFork("p1", "e1");
		expect(forkSession).toHaveBeenCalledWith("p1", "e1");
		expect(useForkDraft.getState().draft).toBeNull();
		expect(useUi.getState().selectedSessionId).toBe("new1");
	});

	it("does not replace a different draft opened while an idle fork was being created", async () => {
		forkSession.mockResolvedValue({ sessionId: "new1" });
		const creating = startFork("p1");
		const id = openForkDraft("p2");
		useComposer.getState().setDraft(id, "mine");
		await creating;
		expect(useForkDraft.getState().draft?.id).toBe(id);
		expect(useComposer.getState().drafts[id]).toBe("mine");
	});
});

describe("first send from a draft", () => {
	it("forks at send time, swaps to the new session and sends only the typed text", async () => {
		forkSession.mockResolvedValue({ sessionId: "new1" });
		const id = openForkDraft("p1");
		const send = vi.fn(async () => {});
		const onEchoed = vi.fn();
		await sendFromForkDraft(id, "hello", { onEchoed }, send);
		expect(onEchoed).toHaveBeenCalled();
		expect(forkSession).toHaveBeenCalledWith("p1", undefined);
		expect(send).toHaveBeenCalledWith("new1");
		expect(useUi.getState().selectedSessionId).toBe("new1");
		expect(useForkDraft.getState().draft).toBeNull();
		expect(useComposer.getState().drafts["new1"] ?? "").toBe("");
	});

	it("keeps the draft and drops the echo when the fork fails", async () => {
		forkSession.mockRejectedValue(new Error("boom"));
		const id = openForkDraft("p1");
		const send = vi.fn();
		await expect(sendFromForkDraft(id, "hello", {}, send)).rejects.toThrow("boom");
		expect(send).not.toHaveBeenCalled();
		expect(useForkDraft.getState().draft).toMatchObject({ id, sending: false });
		expect(useLive.getState().sessions[id]?.pendingUserEchoes ?? []).toHaveLength(0);
	});

	it("moves only post-echo input to the new session without closing a different branch", async () => {
		forkSession.mockResolvedValue({ sessionId: "new1" });
		const id = openForkDraft("p1");
		useComposer.getState().setDraft(id, "hello");
		const sending = sendFromForkDraft(id, "hello", {
			onEchoed: () => useComposer.getState().clearDraft(id),
		}, vi.fn());
		useComposer.getState().setDraft(id, "follow-up");
		useComposer.getState().setFiles(id, [{ id: "file", path: "/tmp/follow-up" }]);
		const other = openForkDraft("p2");
		useComposer.getState().setDraft(other, "other");
		await sending;
		expect(useForkDraft.getState().draft?.id).toBe(other);
		expect(useComposer.getState().drafts[other]).toBe("other");
		expect(useComposer.getState().drafts.new1).toBe("follow-up");
		expect(useComposer.getState().files.new1?.[0].path).toBe("/tmp/follow-up");
		expect(useComposer.getState().drafts[id]).toBeUndefined();
	});

	it("rejoining the same branch during creation cannot start another fork or send twice", async () => {
		forkSession.mockResolvedValue({ sessionId: "new1" });
		const id = openForkDraft("p1", "entry");
		const send = vi.fn(async () => {});
		const sending = sendFromForkDraft(id, "hello", {}, send);
		useUi.getState().selectSession("p1");
		const reopening = startFork("p1", "entry");
		expect(useForkDraft.getState().draft).toMatchObject({ id, sending: true });
		await expect(sendFromForkDraft(id, "again", {}, send)).rejects.toThrow();
		await Promise.all([sending, reopening]);
		expect(forkSession).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledExactlyOnceWith("new1");
	});

	it("hands off an unreleased slash draft before reporting failure to its composer", async () => {
		forkSession.mockResolvedValue({ sessionId: "new1" });
		const id = openForkDraft("p1");
		useComposer.getState().setDraft(id, "/plan task");
		let owner = id;
		await expect(sendFromForkDraft(id, "/plan task", {
			onHandoff: (real) => { owner = real; },
		}, async (real) => {
			expect(owner).toBe(real);
			expect(useComposer.getState().drafts[real]).toBe("/plan task");
			useComposer.getState().setDraft(real, "replacement");
			throw new Error("offline");
		})).rejects.toThrow("offline");
		expect(useComposer.getState().drafts.new1).toBe("replacement");
		expect(useComposer.getState().drafts[id]).toBeUndefined();
	});

	it("restores a failed prompt alongside newer input on the real fork", async () => {
		forkSession.mockResolvedValue({ sessionId: "new1" });
		const id = openForkDraft("p1");
		await sendFromForkDraft(id, "hello", {}, async (real) => {
			useComposer.getState().setDraft(real, "more", [{ id: "idea", start: 0, end: 4 }]);
			throw new Error("offline");
		});
		expect(useComposer.getState().drafts.new1).toBe("hello\nmore");
		expect(useComposer.getState().draftIdeas.new1).toEqual([{ id: "idea", start: 6, end: 10 }]);
	});

	it("does not consume a saved unpinned draft or displace another branch on /fork text failure", async () => {
		const saved = openForkDraft("p1");
		useComposer.getState().setDraft(saved, "not the command");
		useUi.getState().selectSession("p1");
		forkSession.mockRejectedValue(new Error("offline"));
		const sending = forkAndSend("p1", "hi", vi.fn());
		const other = openForkDraft("p2");
		await expect(sending).rejects.toThrow("offline");
		expect(useForkDraft.getState().draft?.id).toBe(other);
		expect(useComposer.getState().drafts[saved]).toBe("not the command");
	});

	it("/fork text: failure returns to the parent", async () => {
		forkSession.mockRejectedValue(new Error("nope"));
		await expect(forkAndSend("p1", "hi", vi.fn())).rejects.toThrow("nope");
		expect(useForkDraft.getState().draft).toBeNull();
		expect(useUi.getState().selectedSessionId).toBe("p1");
	});
});
