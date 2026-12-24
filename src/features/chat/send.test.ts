import { beforeEach, describe, expect, it, vi } from "vitest";

const mem = new Map<string, string>();
globalThis.localStorage = {
	getItem: (k: string) => mem.get(k) ?? null,
	setItem: (k: string, v: string) => void mem.set(k, String(v)),
	removeItem: (k: string) => void mem.delete(k),
	clear: () => mem.clear(),
	key: () => null,
	get length() {
		return mem.size;
	},
} as Storage;

const rpcSend = vi.fn();
const ensureLive = vi.fn();
const rpcStart = vi.fn();
const confirmDialog = vi.fn();
const imageContentsFromPaths = vi.fn();
const toastError = vi.fn();

vi.mock("../../lib/ipc", () => ({
	rpcStart: (...args: unknown[]) => rpcStart(...args),
	gitBadge: async () => null,
	gitRepoRoot: async () => null,
	rpcSend: (...a: unknown[]) => rpcSend(...a),
	imageContentsFromPaths: (...args: unknown[]) => imageContentsFromPaths(...args),
	takeoverExternal: vi.fn(),
	privacyClassify: vi.fn(),
	privacyMark: vi.fn(),
}));
vi.mock("../../lib/toast", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }));
vi.mock("../../lib/dialogs", () => ({
	confirmDialog: (...a: unknown[]) => confirmDialog(...a),
	errMsg: String,
}));
vi.mock("../../lib/ensureLive", async (orig) => ({
	...(await orig<typeof EnsureLiveModule>()),
	ensureLive: (...a: unknown[]) => ensureLive(...a),
}));
vi.mock("../settings/store", () => ({
	useSettings: Object.assign(() => true, { getState: () => ({ settings: { queueAutoSend: true } }) }),
}));

import type * as EnsureLiveModule from "../../lib/ensureLive";
import { ResumeCancelledError, isResumeCancelled } from "../../lib/ensureLive";
import { emptySessionLive, useLive } from "../../stores/live";
import { useSessions } from "../../stores/sessions";
import { useComposer } from "../../stores/composer";
import { useUi } from "../../stores/ui";
import { loadChip, saveChip } from "./slash/chip";
import { tNow } from "../../stores/language";
import { abortTurn, interruptAndWait, sendPrompt, useAbortState } from "./send";
import { heldQueueItems, isHeldAutoSendPaused, resumeHeldAutoSend, useHeldQueue } from "./heldQueue";
import { drainNext, sendQueuedNow } from "./QueuedBar";
import { useStopHint } from "./stopHint";
import { deferred } from "./slash/compaction";

const SID = "s1";
const echoes = () => useLive.getState().sessions[SID]?.pendingUserEchoes ?? [];

beforeEach(() => {
	resumeHeldAutoSend(SID);
	useHeldQueue.setState({ queues: {}, dismissed: {} });
	rpcSend.mockReset().mockResolvedValue(undefined);
	ensureLive.mockReset().mockResolvedValue({});
	rpcStart.mockReset();
	confirmDialog.mockReset();
	imageContentsFromPaths.mockReset().mockImplementation(async (paths: string[]) =>
		paths.map(() => ({ type: "image", data: "AAAA", mimeType: "image/png" })),
	);
	toastError.mockReset();
	mem.clear();
	useComposer.setState({ drafts: {}, draftIdeas: {}, images: {}, files: {}, annotations: {}, attachedIdeas: {} });
	useLive.setState({ sessions: {} });
	useSessions.setState({ sessions: {} });
});

describe("sendPrompt rollback", () => {
	it("retains trimmed per-idea spans locally without putting them on the OMP command", async () => {
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
		await sendPrompt(SID, "  note\nidea\nfree text  ", { ideaRanges: [{ id: "idea", start: 7, end: 11 }] });
		expect(echoes()[0].ideaRanges).toEqual([{ id: "idea", start: 5, end: 9 }]);
		expect(rpcSend).toHaveBeenCalledWith(SID, { type: "prompt", message: "note\nidea\nfree text" }, ["idea"]);
	});
	it("removes its echo when rpcSend fails, so a retry doesn't duplicate", async () => {
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
		rpcSend.mockRejectedValueOnce(new Error("boom"));
		await expect(sendPrompt(SID, "hi")).rejects.toThrow("boom");
		expect(echoes()).toHaveLength(0);
	});

	it("recovers a stale live flag only before delivery, preserving one echo and the original idea", async () => {
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
		rpcSend.mockRejectedValueOnce("session is not live");
		const onEchoed = vi.fn();
		await sendPrompt(SID, "idea", { onEchoed, ideaRanges: [{ id: "a", start: 0, end: 4 }] });
		expect(ensureLive).toHaveBeenCalledExactlyOnceWith(SID);
		expect(rpcSend).toHaveBeenCalledTimes(2);
		expect(rpcSend).toHaveBeenLastCalledWith(SID, { type: "prompt", message: "idea" }, ["a"]);
		expect(onEchoed).toHaveBeenCalledOnce();
		expect(echoes()).toHaveLength(1);
	});

	it("does not reopen a freshly resumed session or replay an uncertain delivery", async () => {
		for (const [alive, error] of [[false, "session is not live"], [true, "connection closed"]] as const) {
			useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive } } });
			rpcSend.mockClear().mockRejectedValueOnce(error);
			await expect(sendPrompt(SID, "message")).rejects.toBe(error);
			expect(rpcSend).toHaveBeenCalledOnce();
			expect(echoes()).toHaveLength(0);
		}
		expect(ensureLive).toHaveBeenCalledOnce();
	});

	it("removes its echo when the resume dialog is cancelled", async () => {
		ensureLive.mockRejectedValueOnce(new ResumeCancelledError());
		const onEchoed = vi.fn();
		const err = await sendPrompt(SID, "hi", { onEchoed }).catch((e) => e);
		expect(isResumeCancelled(err)).toBe(true);
		expect(onEchoed).toHaveBeenCalled();
		expect(echoes()).toHaveLength(0);
	});

	it("keeps the echo on success", async () => {
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
		await sendPrompt(SID, "hi");
		expect(echoes()).toHaveLength(1);
	});

	it("moves the next draft before retrying a missing blank session, without releasing the input twice", async () => {
		const replacement = "fresh";
		useSessions.setState({ sessions: { [SID]: { id: SID, cwd: "/work" } as never } });
		useUi.getState().selectSession(SID);
		const resume = deferred<void>();
		ensureLive.mockReturnValueOnce(resume.promise);
		rpcStart.mockResolvedValueOnce({ sessionId: replacement, cwd: "/work" });
		const onEchoed = vi.fn();
		const pending = sendPrompt(SID, "first", { onEchoed });
		expect(echoes()).toMatchObject([{ text: "first" }]);
		const store = useComposer.getState();
		const ideas = [{ id: "next", start: 0, end: 4 }];
		store.setDraft(SID, "next 🖼️#1 📎#1", ideas);
		store.setImages(SID, [{ id: "image", path: "/next.png" }]);
		store.setFiles(SID, [{ id: "file", path: "/next.txt" }]);
		store.addAnnotation(SID, { source: "message", text: "next quote" });
		const chip = { name: "goal", title: "Goal" };
		saveChip(SID, chip);
		resume.reject("cannot locate session file for s1");
		await pending;

		expect(useUi.getState().selectedSessionId).toBe(replacement);
		expect(useSessions.getState().sessions[SID]).toBeUndefined();
		expect(onEchoed).toHaveBeenCalledExactlyOnceWith(SID);
		expect(rpcSend).toHaveBeenCalledExactlyOnceWith(replacement, { type: "prompt", message: "first" });
		expect(echoes()).toEqual([]);
		expect(useLive.getState().sessions[replacement].pendingUserEchoes).toMatchObject([{ text: "first" }]);
		const next = useComposer.getState();
		expect(next.drafts).toEqual({ [replacement]: "next 🖼️#1 📎#1" });
		expect(next.draftIdeas).toEqual({ [replacement]: ideas });
		expect(next.images).toEqual({ [replacement]: [{ id: "image", path: "/next.png" }] });
		expect(next.files).toEqual({ [replacement]: [{ id: "file", path: "/next.txt" }] });
		expect(next.annotations[replacement]).toMatchObject([{ text: "next quote" }]);
		expect(loadChip(replacement)).toEqual(chip);
		expect(loadChip(SID)).toBeNull();
	});

	it("hands off recovery before retry preparation and propagates a second missing-file error", async () => {
		useSessions.setState({ sessions: { [SID]: { id: SID, cwd: "/work" } as never } });
		rpcStart.mockResolvedValueOnce({ sessionId: "fresh", cwd: "/work" });
		ensureLive.mockRejectedValueOnce("cannot locate session file for s1");
		let owner = SID;
		ensureLive.mockImplementationOnce(async () => {
			expect(owner).toBe("fresh");
			throw "cannot locate session file for fresh";
		});
		await expect(sendPrompt(SID, "first", { onHandoff: (id) => { owner = id; } }))
			.rejects.toBe("cannot locate session file for fresh");
		expect(rpcStart).toHaveBeenCalledTimes(1);
		expect(useLive.getState().sessions.fresh.pendingUserEchoes).toEqual([]);
		expect(rpcSend).not.toHaveBeenCalled();
	});

	it.each(["before", "after"])("restores an undelivered prompt when compaction aborts %s IPC acknowledgement", async (order) => {
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
		useComposer.setState({ drafts: { [SID]: "new draft" }, images: {} });
		const image = { id: "original", path: "/photo.png", marker: "[Image #1]" };
		const reduce = (frame: Record<string, unknown>) => useLive.getState().reduceFrame({ sessionId: SID, frame });
		const abort = () => {
			reduce({ type: "auto_compaction_start" });
			reduce({ type: "auto_compaction_end", aborted: true });
			reduce({ type: "prompt_result", id: "other-prompt", status: "aborted" });
			reduce({ type: "prompt_result", id: "submitted-prompt", status: "aborted" });
		};
		rpcSend.mockImplementationOnce(async () => {
			if (order === "before") abort();
			return { id: "submitted-prompt", success: true };
		});

		await sendPrompt(SID, "unsent message [Image #1]", { images: [image] });
		if (order === "after") abort();

		expect(echoes()).toEqual([]);
		expect(useComposer.getState().drafts[SID]).toBe("new draft\n\nunsent message 🖼️#1");
		expect(useComposer.getState().images[SID]).toMatchObject([{ path: image.path }]);
		expect(rpcSend).toHaveBeenCalledTimes(1);
	});

	it("keeps an input that reached the agent when its response run subsequently aborts", async () => {
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
		useComposer.setState({ drafts: { [SID]: "another draft" }, images: {} });
		rpcSend.mockResolvedValueOnce({ id: "submitted-prompt", success: true });
		await sendPrompt(SID, "sent message");
		const store = useLive.getState();
		store.reduceFrame({ sessionId: SID, frame: {
			type: "message_start", messageId: "input", message: { role: "user", content: "sent message", timestamp: Date.now() },
		} });
		store.reduceFrame({ sessionId: SID, frame: { type: "prompt_result", id: "submitted-prompt", status: "aborted" } });
		expect(echoes()).toMatchObject([{ text: "sent message", delivered: true }]);
		expect(useComposer.getState().drafts[SID]).toBe("another draft");
	});

	it("reuses and reroutes the same optimistic echo on a stale idle-to-steer retry", async () => {
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
		let echoId: string | undefined;
		rpcSend.mockImplementationOnce(async () => {
			echoId = echoes()[0].id;
			throw new Error("Already processing");
		});
		await sendPrompt(SID, "run checks", { steer: true });
		expect(rpcSend).toHaveBeenLastCalledWith(SID, { type: "prompt", message: "run checks", streamingBehavior: "steer" });
		expect(echoes()).toEqual([expect.objectContaining({ id: echoId, steer: true, held: true })]);
	});

	it("throws ResumeCancelledError (no echo) when takeover is declined", async () => {
		useSessions.setState({ sessions: { [SID]: { status: "external" } as never } });
		confirmDialog.mockResolvedValue(false);
		const err = await sendPrompt(SID, "hi").catch((e) => e);
		expect(isResumeCancelled(err)).toBe(true);
		expect(echoes()).toHaveLength(0);
		expect(rpcSend).not.toHaveBeenCalled();
	});
});

describe("held image payload validation", () => {
	it.each(["individual", "merged"] as const)("refuses a blank %s payload, then sends repaired native images and restores a failed attempt once", async (mode) => {
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
		const image = { id: "image-only", path: "/image.png", marker: "[Image #1]" };
		const queue = useHeldQueue.getState();
		queue.push(SID, "[Image #1: /image.png] old text", [image]);
		queue.update(SID, 0, "");
		const item = heldQueueItems(SID)[0];
		expect(await (mode === "individual" ? sendQueuedNow(SID, item, false) : drainNext(SID))).toBe(false);
		expect(heldQueueItems(SID)).toEqual([item]);
		expect(rpcSend).not.toHaveBeenCalled();
		expect(imageContentsFromPaths).not.toHaveBeenCalled();
		expect(echoes()).toEqual([]);
		if (mode === "individual") expect(toastError).toHaveBeenCalledWith(expect.stringContaining(tNow("chatView.pendingUi.inputCannotBeEmpty")));
		const marker = "[Image #1: /image.png]";
		queue.update(SID, 0, marker);
		const repaired = heldQueueItems(SID)[0];
		const request = deferred<void>();
		rpcSend.mockReturnValueOnce(request.promise);
		const sending = mode === "individual" ? sendQueuedNow(SID, item, false) : drainNext(SID);
		await vi.waitFor(() => expect(rpcSend).toHaveBeenCalledTimes(1));
		expect(imageContentsFromPaths).toHaveBeenCalledWith(["/image.png"]);
		expect(rpcSend).toHaveBeenCalledWith(SID, { type: "prompt", message: marker, images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] });
		expect(echoes()).toMatchObject([{ text: marker, images: [image] }]);
		request.reject(new Error("RPC unavailable"));
		expect(await sending).toBe(false);
		expect(echoes()).toEqual([]);
		expect(heldQueueItems(SID)).toEqual([repaired]);
		expect(toastError).toHaveBeenCalledWith(expect.stringContaining("RPC unavailable"));
		expect(await (mode === "individual" ? sendQueuedNow(SID, item, false) : drainNext(SID))).toBe(true);
		expect(rpcSend).toHaveBeenCalledTimes(2);
		expect(heldQueueItems(SID)).toEqual([]);
		expect(echoes()).toMatchObject([{ text: marker, images: [image] }]);
	});

	it("refuses a conversion failure before echoing and retries the original image", async () => {
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
		const image = { id: "unreadable", path: "/unreadable.png" };
		useHeldQueue.getState().push(SID, "[Image #1]", [image]);
		const item = heldQueueItems(SID)[0];
		imageContentsFromPaths.mockRejectedValueOnce(new Error("image unavailable"));
		expect(await sendQueuedNow(SID, item, false)).toBe(false);
		expect(heldQueueItems(SID)).toEqual([item]);
		expect(echoes()).toEqual([]);
		expect(rpcSend).not.toHaveBeenCalled();
		expect(toastError).toHaveBeenCalledWith(expect.stringContaining("image unavailable"));
		expect(await sendQueuedNow(SID, item, false)).toBe(true);
		expect(rpcSend.mock.calls[0][1]).toEqual({ type: "prompt", message: "[Image #1]", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] });
		expect(heldQueueItems(SID)).toEqual([]);
	});

	it.each([{ images: undefined }, { images: [{ id: "image", path: "/image.png" }] }])("rejects blank text before echoing even with images $images", async ({ images }) => {
		const onEchoed = vi.fn();
		await expect(sendPrompt(SID, "   ", { images, onEchoed })).rejects.toThrow(tNow("chatView.pendingUi.inputCannotBeEmpty"));
		expect(onEchoed).not.toHaveBeenCalled();
		expect(rpcSend).not.toHaveBeenCalled();
		expect(echoes()).toEqual([]);
	});
});

describe("abortTurn", () => {
	it.each([false, true])("restores identical cross-lane text and ranges once when terminal frame arrives before response: %s", async (earlyFrame) => {
		vi.stubGlobal("window", globalThis);
		useComposer.setState({ drafts: {}, draftIdeas: {}, images: {} });
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true, streaming: true } } });
		const text = "note\nidea\nfree note";
		useLive.getState().addUserEcho(SID, text, undefined, false, ["follow"], [{ id: "follow", start: 5, end: 9 }]);
		useLive.getState().addUserEcho(SID, text, undefined, true, ["steer"], [{ id: "steer", start: 5, end: 9 }]);
		rpcSend.mockImplementationOnce(async () => {
			if (earlyFrame) useLive.getState().reduceFrame({ sessionId: SID, frame: {
				type: "agent_end", isTerminal: true, messages: [{ role: "assistant", stopReason: "aborted" }],
			} });
			return { data: { steering: [text], followUp: [text] } };
		});
		await abortTurn(SID);
		const store = useComposer.getState();
		expect(store.drafts[SID]).toBe(`${text}\n\n${text}`);
		expect(new Set(store.draftIdeas[SID].map((idea) => idea.id))).toEqual(new Set(["steer", "follow"]));
		expect(store.draftIdeas[SID].map((idea) => store.drafts[SID].slice(idea.start, idea.end))).toEqual(["idea", "idea"]);
		expect(echoes()).toEqual([]);
	});
	it.each(["RPC first", "queue update first", "terminal after update", "terminal before update", "prompt result first"])(
		"restores the last acknowledged steer with its attachments exactly once: %s", async (order) => {
			vi.stubGlobal("window", globalThis);
			const frame = (frame: Record<string, unknown>) => useLive.getState().reduceFrame({ sessionId: SID, frame });
			frame({ type: "agent_start" });
			rpcSend.mockResolvedValueOnce({ id: "older" }).mockResolvedValueOnce({ id: "last" });
			await sendPrompt(SID, "older steer", { steer: true });
			const text = "inspect [Image #1: /last.png]";
			await sendPrompt(SID, text, {
				steer: true,
				images: [{ id: "last-img", path: "/last.png", marker: "[Image #1]" }],
				ideaRanges: [{ id: "last-idea", start: 0, end: 7 }],
			});
			const [older] = echoes();
			useLive.getState().appendItems(SID, [{ ...older, id: "recorded", userSubmittedAt: older.dispatchedAt }], 100);
			frame({ type: "queue_update", steering: [text], followUp: [], liveSteered: 1 });
			const composer = useComposer.getState();
			composer.setDraft(SID, "keep 🖼️#1 📎#1", [{ id: "draft-idea", start: 0, end: 4 }]);
			composer.setImages(SID, [{ id: "draft-img", path: "/draft.png" }]);
			composer.setFiles(SID, [{ id: "draft-file", path: "/draft.txt" }]);
			const reply = deferred<unknown>();
			rpcSend.mockReturnValueOnce(reply.promise);
			const stopping = abortTurn(SID);
			const update = () => frame({ type: "queue_update", steering: [], followUp: [], liveSteered: 0 });
			const terminal = () => frame({ type: "agent_end", isTerminal: true, aborted: true });
			const result = () => frame({ type: "prompt_result", id: "last", status: "aborted" });
			if (order === "terminal before update") terminal();
			if (order !== "RPC first") update();
			if (order === "terminal after update") terminal();
			if (order === "prompt result first") result();
			reply.resolve({ type: "response", command: "abort_and_restore_queue", success: true, data: { steering: [{ text }], followUp: [] } });
			await stopping;
			if (order === "RPC first") update();
			if (order !== "terminal after update" && order !== "terminal before update") terminal();
			if (order !== "prompt result first") result();
			const next = useComposer.getState();
			expect(next.drafts[SID]).toBe("keep 🖼️#1 📎#1\n\ninspect 🖼️#2");
			expect(next.images[SID].map((img) => img.path)).toEqual(["/draft.png", "/last.png"]);
			expect(next.files[SID]).toEqual([{ id: "draft-file", path: "/draft.txt" }]);
			expect(next.draftIdeas[SID].map(({ id, start, end }) => [id, next.drafts[SID].slice(start, end)])).toEqual([
				["draft-idea", "keep"], ["last-idea", "inspect"],
			]);
			expect(echoes()).toEqual([]);
		},
	);

	it.each(["live delivery first", "history first", "withdrawal first", "response first"])(
		"recovers the undelivered copy of equal-text steers: %s", async (order) => {
			vi.stubGlobal("window", globalThis);
			const frame = (frame: Record<string, unknown>) => useLive.getState().reduceFrame({ sessionId: SID, frame });
			frame({ type: "agent_start" });
			const text = "inspect the attachment";
			rpcSend.mockResolvedValueOnce({ id: "older" }).mockResolvedValueOnce({ id: "last" });
			await sendPrompt(SID, text, { steer: true, images: [{ id: "older-img", path: "/older.png" }] });
			await sendPrompt(SID, text, { steer: true, images: [{ id: "last-img", path: "/last.png" }] });
			const [older] = echoes();
			frame({ type: "queue_update", steering: [text, text], followUp: [] });
			const reply = deferred<unknown>();
			rpcSend.mockReturnValueOnce(reply.promise);
			const stopping = abortTurn(SID);
			const deliverOlder = () => frame({ type: "message_start", messageId: "older-wire", message: {
				role: "user", content: text, timestamp: older.dispatchedAt,
			} });
			const recordOlder = () => useLive.getState().appendItems(SID, [{ ...older, id: "recorded", userSubmittedAt: older.dispatchedAt }], 100);
			const withdrawLast = () => frame({ type: "prompt_result", id: "last", status: "aborted" });
			if (order === "live delivery first") deliverOlder();
			if (order === "history first" || order === "withdrawal first") recordOlder();
			if (order === "withdrawal first") withdrawLast();
			reply.resolve({ data: { steering: [{ text }], followUp: [] } });
			await stopping;
			if (order === "response first") {
				expect(useComposer.getState().drafts[SID]).toBeUndefined();
				deliverOlder();
			}
			if (order === "live delivery first" || order === "response first") recordOlder();
			frame({ type: "queue_update", steering: [], followUp: [] });
			frame({ type: "agent_end", isTerminal: true, aborted: true });
			if (order !== "withdrawal first") withdrawLast();
			expect(useComposer.getState().drafts[SID]).toBe(`${text} 🖼️#1`);
			expect(useComposer.getState().images[SID].map((img) => img.path)).toEqual(["/last.png"]);
			expect(echoes()).toEqual([]);
		},
	);
	it("shows the persistent stop-timeout hint after 10s without an answer, and retires it when a later stop answers", async () => {
		vi.useFakeTimers();
		try {
			vi.stubGlobal("window", globalThis);
			const HINT_SID = "stop-hint-sid";
			useLive.setState({ sessions: { [HINT_SID]: { ...emptySessionLive(), alive: true, streaming: true } } });
			useStopHint.setState({ timedOut: {} });
			// The stop request never gets an answer.
			rpcSend.mockImplementationOnce(() => new Promise(() => {}));
			void abortTurn(HINT_SID);
			await vi.advanceTimersByTimeAsync(9_999);
			expect(useStopHint.getState().timedOut[HINT_SID]).toBeUndefined();
			await vi.advanceTimersByTimeAsync(1);
			expect(useStopHint.getState().timedOut[HINT_SID]).toBe(true);
			// A later attempt is answered: the hint retires itself.
			rpcSend.mockResolvedValueOnce({});
			await abortTurn(HINT_SID);
			expect(useStopHint.getState().timedOut[HINT_SID]).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not let an earlier prompt acknowledgement clear a newer stop", async () => {
		vi.stubGlobal("window", globalThis);
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true, streaming: true } } });
		let acknowledge!: () => void;
		rpcSend.mockImplementationOnce(() => new Promise<void>((resolve) => { acknowledge = resolve; }));
		const sending = sendPrompt(SID, "already in flight");
		await abortTurn(SID);
		acknowledge();
		await sending;
		expect(isHeldAutoSendPaused(SID)).toBe(true);
	});
	it.each(["before response", "after response"])("does not auto-send held text when the stop frame arrives %s", async (timing) => {
		vi.stubGlobal("window", globalThis);
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true, streaming: true } } });
		useHeldQueue.getState().push(SID, "keep for later", [{ id: "img", path: "/a.png", marker: "[Image #1]" }]);
		const end = () => useLive.setState((s) => ({ sessions: { ...s.sessions, [SID]: { ...s.sessions[SID], streaming: false } } }));
		rpcSend.mockImplementationOnce(async () => {
			if (timing === "before response") end();
			return {};
		});
		await abortTurn(SID);
		if (timing === "after response") end();
		await Promise.resolve();
		expect(rpcSend).toHaveBeenCalledTimes(1);
		expect(isHeldAutoSendPaused(SID)).toBe(true);
		expect(heldQueueItems(SID)).toMatchObject([{ text: "keep for later", images: [{ path: "/a.png" }] }]);
		// An explicit send remains available and resumes subsequent auto-send behavior.
		expect(await drainNext(SID)).toBe(true);
		expect(isHeldAutoSendPaused(SID)).toBe(false);
		expect(heldQueueItems(SID)).toEqual([]);
	});

	it("does not pause held auto-send for an intentional interrupt", async () => {
		vi.stubGlobal("window", globalThis);
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true, streaming: true } } });
		rpcSend.mockImplementationOnce(async () => {
			useLive.setState((s) => ({ sessions: { ...s.sessions, [SID]: { ...s.sessions[SID], streaming: false } } }));
			return {};
		});
		expect(await interruptAndWait(SID, 10)).toBe(true);
		expect(isHeldAutoSendPaused(SID)).toBe(false);
	});

	it("keeps held auto-send paused when an explicit retry fails", async () => {
		vi.stubGlobal("window", globalThis);
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true, streaming: true } } });
		await abortTurn(SID);
		rpcSend.mockRejectedValueOnce(new Error("offline"));
		await expect(sendPrompt(SID, "retry")).rejects.toThrow("offline");
		expect(isHeldAutoSendPaused(SID)).toBe(true);
	});
	it("hands queued steer text back to the composer draft and drops its echo", async () => {
		vi.stubGlobal("window", globalThis);
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true, streaming: true } } });
		useLive.getState().addUserEcho(SID, "steer me", undefined, true);
		useComposer.setState({ drafts: {} });
		rpcSend.mockResolvedValueOnce({
			type: "response",
			command: "abort_and_restore_queue",
			success: true,
			data: { steering: [{ text: "steer me" }], followUp: [] },
		});
		await abortTurn(SID);
		expect(rpcSend).toHaveBeenCalledWith(SID, { type: "abort_and_restore_queue" });
		expect(echoes()).toHaveLength(0);
		expect(useComposer.getState().drafts[SID]).toBe("steer me");
		useAbortState.getState().setAborting(SID, false);
	});
	it("forwards attachedIdeas ideaIds to rpcSend and restores discrete attachedIdeas + userText on abort", async () => {
		vi.stubGlobal("window", globalThis);
		const idea = { id: "idea-attached", kind: "bug" as const, text: "Fix crash 🖼️ #1", images: ["/crash.png"] };
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true, streaming: true } } });
		useComposer.setState({ drafts: {}, images: {}, attachedIdeas: {} });
		const fullText = "Extra note\n\n[缺陷] Fix crash [Image #1: /crash.png]";
		await sendPrompt(SID, fullText, {
			steer: true,
			images: [{ id: "ideaimg-1", path: "/crash.png", marker: "[Image #1]" }],
			attachedIdeas: [idea],
			userText: "Extra note",
		});
		expect(rpcSend).toHaveBeenCalledWith(
			SID,
			expect.objectContaining({ type: "prompt", message: fullText, streamingBehavior: "steer" }),
			["idea-attached"],
		);
		expect(echoes()[0].attachedIdeas).toEqual([idea]);
		expect(echoes()[0].userText).toBe("Extra note");

		rpcSend.mockResolvedValueOnce({
			type: "response",
			command: "abort_and_restore_queue",
			success: true,
			data: { steering: [{ text: fullText }], followUp: [] },
		});
		await abortTurn(SID);
		expect(echoes()).toHaveLength(0);
		expect(useComposer.getState().attachedIdeas[SID]).toEqual([idea]);
		expect(useComposer.getState().drafts[SID]).toBe("Extra note");
		expect(useComposer.getState().images[SID] ?? []).toEqual([]);
		useAbortState.getState().setAborting(SID, false);
	});
});
