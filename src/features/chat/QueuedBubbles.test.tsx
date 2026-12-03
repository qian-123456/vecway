// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	rpcSend: vi.fn(),
	imageContentsFromPaths: vi.fn(),
	toastError: vi.fn(),
}));
vi.mock("../../lib/ipc", () => ({
	rpcSend: (...args: unknown[]) => h.rpcSend(...args),
	imageContentsFromPaths: (...args: unknown[]) => h.imageContentsFromPaths(...args),
	validatePath: vi.fn(),
	takeoverExternal: vi.fn(),
	privacyClassify: vi.fn(),
	privacyMark: vi.fn(),
}));
vi.mock("../../lib/toast", () => ({ toast: { error: (...args: unknown[]) => h.toastError(...args) } }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => path }));
vi.mock("../../lib/ensureLive", async (original) => ({
	...(await original<Record<string, unknown>>()),
	ensureLive: vi.fn().mockResolvedValue({}),
}));
vi.mock("../settings/store", () => ({
	useSettings: Object.assign(() => false, { getState: () => ({ settings: { queueAutoSend: false } }) }),
}));

import { useComposer } from "../../stores/composer";
import { tNow } from "../../stores/language";
import { emptySessionLive, makeUserEcho, useLive } from "../../stores/live";
import { usePrivacy } from "../../stores/privacy";
import { useSessions } from "../../stores/sessions";
import { heldQueueItems, mergeHeldItems, useHeldQueue } from "./heldQueue";
import { removeOmpQueued, useQueuedBusy } from "./QueuedBar";
import { QueuedBubbles } from "./QueuedBubbles";
import { deferred } from "./slash/compaction";
import { restoreHeldItemToComposer } from "./restoreQueuedMessage";

const SID = "queued-bubble-image-only";
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
	// React's test-only act flag is not part of the DOM global type.
	const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
	testGlobal.IS_REACT_ACT_ENVIRONMENT = true;
	localStorage.clear();
	h.rpcSend.mockReset().mockResolvedValue(undefined);
	h.imageContentsFromPaths.mockReset().mockResolvedValue([{ type: "image", data: "AAAA", mimeType: "image/png" }]);
	h.toastError.mockReset();
	useHeldQueue.setState({ queues: {}, dismissed: {} });
	useQueuedBusy.setState({ busy: {} });
	useComposer.setState({ drafts: {}, draftIdeas: {}, images: {}, attachedIdeas: {}, collapsed: {}, focusNonce: {} });
	usePrivacy.setState({ loaded: true });
	useSessions.setState({ sessions: {} });
	useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), alive: true } } });
	container = document.createElement("div");
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
});

describe("QueuedBubbles image-only send-now", () => {
	it("refuses a cleared image visibly, then sends its restored marker and retains a failed attempt for retry", async () => {
		const image = { id: "queued-image", path: "/queued.png", marker: "[Image #1]" };
		const queue = useHeldQueue.getState();
		queue.push(SID, "[Image #1: /queued.png] old text", [image]);
		queue.update(SID, 0, "");
		const item = heldQueueItems(SID)[0];
		const request = deferred<void>();
		h.rpcSend.mockReturnValueOnce(request.promise);
		act(() => root.render(createElement(QueuedBubbles, { sessionId: SID })));
		expect(container.querySelector("img")?.getAttribute("src")).toBe("/queued.png");
		expect(container.textContent).toContain(tNow("chatView.queue.attachmentPlaceholder"));
		const sendButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === tNow("chatView.queue.sendNow"))!;
		await act(async () => { sendButton.click(); });
		expect(h.rpcSend).not.toHaveBeenCalled();
		expect(h.imageContentsFromPaths).not.toHaveBeenCalled();
		expect(h.toastError).toHaveBeenCalledWith(expect.stringContaining(tNow("chatView.pendingUi.inputCannotBeEmpty")));
		expect(heldQueueItems(SID)).toEqual([item]);
		const marker = "[Image #1: /queued.png]";
		act(() => queue.update(SID, 0, marker));
		await act(async () => { sendButton.click(); });
		expect(h.imageContentsFromPaths).toHaveBeenCalledWith(["/queued.png"]);
		expect(h.rpcSend).toHaveBeenCalledWith(SID, { type: "prompt", message: marker, images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] });
		expect(sendButton.disabled).toBe(true);
		expect(container.querySelector("img")).not.toBeNull();
		await act(async () => { request.reject(new Error("delivery failed")); await request.promise.catch(() => {}); });
		expect(heldQueueItems(SID)).toEqual([{ ...item, text: marker }]);
		expect(container.querySelector("img")?.getAttribute("src")).toBe("/queued.png");
		expect(h.toastError).toHaveBeenCalledWith(expect.stringContaining("delivery failed"));
		expect(sendButton.disabled).toBe(false);
		await act(async () => { sendButton.click(); });
		expect(h.rpcSend).toHaveBeenCalledTimes(2);
		expect(heldQueueItems(SID)).toEqual([]);
		expect(container.querySelector("[data-queued-message]")).toBeNull();
		expect(useLive.getState().sessions[SID].pendingUserEchoes).toMatchObject([{ text: marker, images: [image] }]);
	});
});

describe("QueuedBubbles withdrawal", () => {
	it.each(["held", "OMP"] as const)("offers only one route back to the draft for a %s message", async (source) => {
		const text = "queued [Image #1, 4x6: /queued.png]";
		const image = { id: "queued", path: "/queued.png", marker: "[Image #1]", width: 4, height: 6 };
		const composer = useComposer.getState();
		composer.setDraft(SID, "current 🖼️#1");
		composer.setImages(SID, [{ id: "current", path: "/current.png" }]);
		if (source === "held") {
			useHeldQueue.getState().push(SID, text, [image]);
		} else {
			const live = useLive.getState().sessions[SID];
			useLive.setState({ sessions: { [SID]: {
				...live,
				ompQueue: { steering: [], followUp: [text] },
				pendingUserEchoes: [makeUserEcho(text, [image])],
			} } });
			h.rpcSend.mockResolvedValueOnce({ data: { removed: true } });
		}

		act(() => root.render(createElement(QueuedBubbles, { sessionId: SID })));
		const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-queued-message] > :last-child button"));
		expect(buttons.map((button) => button.textContent)).toEqual([
			...(source === "held" ? [tNow("chatView.queue.sendNow")] : []),
			tNow("chatView.queue.removeFromQueue"),
		]);
		const withdraw = buttons[buttons.length - 1];
		expect(withdraw.title).toBe(tNow("chatView.queue.removeToDraftTitle"));
		await act(async () => withdraw.click());

		if (source === "OMP") {
			expect(h.rpcSend).toHaveBeenCalledExactlyOnceWith(SID, { type: "remove_queued_message", message: text, queue: "followUp" });
			expect(useLive.getState().sessions[SID].pendingUserEchoes).toEqual([]);
		} else {
			expect(h.rpcSend).not.toHaveBeenCalled();
			expect(heldQueueItems(SID)).toEqual([]);
		}
		expect(container.querySelector("[data-queued-message]")).toBeNull();
		expect(useComposer.getState().drafts[SID]).toBe("current 🖼️#1\n\nqueued 🖼️#2");
		expect(useComposer.getState().images[SID]).toEqual([
			{ id: "current", path: "/current.png" },
			{ id: "queued", path: "/queued.png", width: 4, height: 6 },
		]);
		expect(useComposer.getState().focusNonce[SID]).toBe(1);
	});

	it("does not create a draft if OMP reports that the message was not withdrawn", async () => {
		const text = "queued message";
		const live = useLive.getState().sessions[SID];
		const echo = makeUserEcho(text);
		useLive.setState({ sessions: { [SID]: {
			...live,
			ompQueue: { steering: [text], followUp: [] },
			pendingUserEchoes: [echo],
		} } });
		h.rpcSend.mockResolvedValueOnce({ data: { removed: false } });
		act(() => root.render(createElement(QueuedBubbles, { sessionId: SID })));
		const button = container.querySelector("button")!;
		await act(async () => button.click());
		expect(useLive.getState().sessions[SID].pendingUserEchoes).toEqual([echo]);
		expect(useComposer.getState().drafts[SID]).toBeUndefined();
		expect(useComposer.getState().focusNonce[SID]).toBeUndefined();
		expect(button.disabled).toBe(false);
	});

	it("restores only each idea's own range after persistence, merging and image renumbering", () => {
		const queue = useHeldQueue.getState();
		const text = "note 🖼️#1\nidea one\nplain note\nidea two";
		queue.push(SID, text, [{ id: "image", path: "/image.png", marker: "[Image #1]" }], [
			{ id: "one", start: text.indexOf("idea one"), end: text.indexOf("idea one") + 8 },
			{ id: "two", start: text.indexOf("idea two"), end: text.length },
		]);
		useHeldQueue.setState({ queues: {} });
		const merged = mergeHeldItems([
			{ id: "nine", text: "earlier note", images: Array.from({ length: 9 }, (_, i) => ({ id: `old-${i}`, path: `/old-${i}.png` })) },
			...heldQueueItems(SID),
		]);
		useHeldQueue.setState({ queues: { [SID]: [{ id: "merged", ...merged }] } });
		useComposer.getState().setDraft(SID, "existing idea   ", [{ id: "existing", start: 0, end: 13 }]);
		restoreHeldItemToComposer(SID, "merged");
		const store = useComposer.getState();
		const restored = store.drafts[SID];
		expect(restored).toContain("note 🖼️#10\nidea one\nplain note\nidea two");
		expect(store.draftIdeas[SID].map((idea) => [idea.id, restored.slice(idea.start, idea.end)])).toEqual([
			["existing", "existing idea"], ["one", "idea one"], ["two", "idea two"],
		]);
		const one = store.draftIdeas[SID].find((idea) => idea.id === "one")!;
		store.setDraft(SID, restored.slice(0, one.start) + restored.slice(one.end), undefined, 0, { start: one.start, end: one.end });
		const after = useComposer.getState();
		expect(after.draftIdeas[SID].map((idea) => [idea.id, after.drafts[SID].slice(idea.start, idea.end)])).toEqual([
			["existing", "existing idea"], ["two", "idea two"],
		]);
	});

	it("withdraws identical text from its actual lane and preserves the other idea", async () => {
		const text = "same";
		const followUp = { ...makeUserEcho(text), held: true, queueLane: "followUp" as const, ideaRanges: [{ id: "follow", start: 0, end: 4 }], promptRequestId: "follow-request" };
		const steer = { ...makeUserEcho(text), held: true, steer: true, queueLane: "steering" as const, ideaRanges: [{ id: "steer", start: 0, end: 4 }], promptRequestId: "steer-request" };
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(), streaming: true,
			ompQueue: { steering: [text], followUp: [text] }, pendingUserEchoes: [followUp, steer],
		} } });
		act(() => root.render(createElement(QueuedBubbles, { sessionId: SID })));
		const buttons = Array.from(container.querySelectorAll("button"));
		expect(buttons.filter((button) => button.textContent === tNow("chatView.queue.promote"))).toHaveLength(1);
		await act(async () => removeOmpQueued(SID, steer, "steering"));
		expect(h.rpcSend).toHaveBeenCalledWith(SID, { type: "remove_queued_message", message: text, queue: "steering", withdrawnIdeaPrompt: "steer-request" });
		expect(useLive.getState().sessions[SID].pendingUserEchoes).toEqual([followUp]);
		expect(useComposer.getState().draftIdeas[SID]).toEqual(steer.ideaRanges);
	});

	it("serializes racing FIFO withdrawals and resolves the second target after the first response", async () => {
		const text = "same";
		const first = { ...makeUserEcho(text), held: true, queueLane: "followUp" as const, ideaRanges: [{ id: "first", start: 0, end: 4 }], promptRequestId: "first-request" };
		const second = { ...makeUserEcho(text), held: true, queueLane: "followUp" as const, ideaRanges: [{ id: "second", start: 0, end: 4 }], promptRequestId: "second-request" };
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(),
			ompQueue: { steering: [], followUp: [text, text] }, pendingUserEchoes: [first, second],
		} } });
		const response = deferred<{ data: { removed: boolean } }>();
		h.rpcSend.mockReturnValueOnce(response.promise);
		const removingFirst = removeOmpQueued(SID, second, "followUp");
		const removingSecond = removeOmpQueued(SID, first, "followUp");
		expect(h.rpcSend).toHaveBeenCalledTimes(1);
		expect(h.rpcSend.mock.calls[0][1].withdrawnIdeaPrompt).toBe("first-request");
		response.resolve({ data: { removed: true } });
		await Promise.all([removingFirst, removingSecond]);
		// The second clicked ID was already removed by the first FIFO operation;
		// it must not withdraw the surviving entry as a stale action.
		expect(h.rpcSend).toHaveBeenCalledTimes(1);
		expect(useLive.getState().sessions[SID].pendingUserEchoes).toEqual([second]);
		expect(useComposer.getState().draftIdeas[SID]).toEqual(first.ideaRanges);
	});

	it("removes racing same-lane entries with their own request IDs in FIFO order", async () => {
		const first = { ...makeUserEcho("same"), held: true, queueLane: "followUp" as const, ideaRanges: [{ id: "first", start: 0, end: 4 }], promptRequestId: "first-request" };
		const second = { ...makeUserEcho("same"), held: true, queueLane: "followUp" as const, ideaRanges: [{ id: "second", start: 0, end: 4 }], promptRequestId: "second-request" };
		useLive.setState({ sessions: { [SID]: { ...emptySessionLive(),
			ompQueue: { steering: [], followUp: ["same", "same"] }, pendingUserEchoes: [first, second],
		} } });
		const response = deferred<{ data: { removed: boolean } }>();
		h.rpcSend.mockReturnValueOnce(response.promise);
		const one = removeOmpQueued(SID, first, "followUp");
		const two = removeOmpQueued(SID, second, "followUp");
		expect(h.rpcSend).toHaveBeenCalledTimes(1);
		response.resolve({ data: { removed: true } });
		await Promise.all([one, two]);
		expect(h.rpcSend.mock.calls.map(([, command]) => command.withdrawnIdeaPrompt)).toEqual(["first-request", "second-request"]);
		expect(useLive.getState().sessions[SID].pendingUserEchoes).toEqual([]);
		expect(useComposer.getState().draftIdeas[SID]).toEqual([
			{ id: "first", start: 0, end: 4 }, { id: "second", start: 6, end: 10 },
		]);
	});

	it.each(["held", "OMP"] as const)("restores discrete attachedIdeas and only extra userText/images on %s withdraw without dumping serialized idea blocks", async (source) => {
		const idea = { id: "idea-1", kind: "idea" as const, text: "Check layout 🖼️ #1", images: ["/idea.png"] };
		const userImg = { id: "user-1", path: "/user.png", marker: "[Image #1]" };
		const ideaImg = { id: "ideaimg-1", path: "/idea.png", marker: "[Image #2]" };
		const userText = "Extra note [Image #1: /user.png]";
		const fullText = `${userText}\n\n[想法] Check layout [Image #2: /idea.png]`;
		if (source === "held") {
			useHeldQueue.getState().push(SID, fullText, [userImg, ideaImg], undefined, [idea], userText);
			const itemId = heldQueueItems(SID)[0].id;
			act(() => restoreHeldItemToComposer(SID, itemId));
		} else {
			const echo = {
				...makeUserEcho(fullText, [userImg, ideaImg]),
				held: true,
				queueLane: "followUp" as const,
				ideaIds: [idea.id],
				attachedIdeas: [idea],
				userText,
				promptRequestId: "attached-req",
			};
			useLive.setState({ sessions: { [SID]: {
				...emptySessionLive(),
				ompQueue: { steering: [], followUp: [fullText] },
				pendingUserEchoes: [echo],
			} } });
			h.rpcSend.mockResolvedValueOnce({ data: { removed: true } });
			await act(async () => { await removeOmpQueued(SID, echo, "followUp"); });
			expect(h.rpcSend).toHaveBeenCalledWith(SID, {
				type: "remove_queued_message",
				message: fullText,
				queue: "followUp",
				withdrawnIdeaPrompt: "attached-req",
			});
		}
		const store = useComposer.getState();
		expect(store.attachedIdeas[SID]).toEqual([idea]);
		expect(store.drafts[SID]).toBe("Extra note 🖼️#1");
		expect(store.images[SID].map((img) => img.path)).toEqual(["/user.png"]);
	});

	it("restores ideas-only queued item cleanly with empty textarea and no stray composer images", () => {
		const idea = { id: "idea-only", kind: "bug" as const, text: "Crash 🖼️ #1", images: ["/crash.png"] };
		const ideaImg = { id: "ideaimg-1", path: "/crash.png", marker: "[Image #1]" };
		useHeldQueue.getState().push(SID, "[缺陷] Crash [Image #1: /crash.png]", [ideaImg], undefined, [idea], "");
		const itemId = heldQueueItems(SID)[0].id;
		act(() => restoreHeldItemToComposer(SID, itemId));
		const store = useComposer.getState();
		expect(store.attachedIdeas[SID]).toEqual([idea]);
		expect(store.drafts[SID] ?? "").toBe("");
		expect(store.images[SID] ?? []).toEqual([]);
		expect(store.focusNonce[SID]).toBeGreaterThan(0);
	});
});
