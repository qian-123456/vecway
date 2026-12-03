import { beforeEach, describe, expect, it } from "vitest";
import { heldItems, heldQueueItems, mergeHeldItems, useHeldQueue } from "./heldQueue";

const SID = "s1";

// Node test env: minimal localStorage stub.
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

beforeEach(() => {
	useHeldQueue.setState({ queues: {}, dismissed: {} });
	localStorage.clear();
});

describe("held queue", () => {
	it("push / update / remove / clear", () => {
		const q = useHeldQueue.getState();
		q.push(SID, "第一条");
		q.push(SID, "第二条");
		q.push(SID, "   ");
		expect(heldItems(SID)).toEqual(["第一条", "第二条"]);
		q.update(SID, 0, "改过的");
		expect(heldItems(SID)[0]).toBe("改过的");
		q.remove(SID, 1);
		expect(heldItems(SID)).toEqual(["改过的"]);
		q.clear(SID);
		expect(heldItems(SID)).toEqual([]);
	});

	it("move reorders within bounds", () => {
		const q = useHeldQueue.getState();
		q.push(SID, "a");
		q.push(SID, "b");
		q.push(SID, "c");
		q.move(SID, 0, 1);
		expect(heldItems(SID)).toEqual(["b", "a", "c"]);
		q.move(SID, 0, -1); // out of bounds: no-op
		expect(heldItems(SID)).toEqual(["b", "a", "c"]);
	});

	it("drain returns all items and empties the queue", () => {
		const q = useHeldQueue.getState();
		q.push(SID, "x");
		q.push(SID, "y");
		expect(q.drain(SID)).toEqual(["x", "y"]);
		expect(heldItems(SID)).toEqual([]);
	});

	it("persists to localStorage per session and hydrates on read", () => {
		useHeldQueue.getState().push(SID, "持久化");
		expect(localStorage.getItem("ompws-held:s1")).toContain("持久化");
		// Simulate a reload: in-memory queue gone, storage still has it.
		useHeldQueue.setState({ queues: {}, dismissed: {} });
		expect(heldItems(SID)).toEqual(["持久化"]);
	});

	it("push resets the dismissed flag; empty queue removes the key", () => {
		const q = useHeldQueue.getState();
		q.push(SID, "hi");
		q.setDismissed(SID, true);
		q.push(SID, "again");
		expect(useHeldQueue.getState().dismissed[SID]).toBe(false);
		q.clear(SID);
		expect(localStorage.getItem("ompws-held:s1")).toBeNull();
	});

	it("can explicitly dismiss and restore queue bar", () => {
		const q = useHeldQueue.getState();
		q.push(SID, "msg");
		expect(useHeldQueue.getState().dismissed[SID]).toBe(false);
		q.setDismissed(SID, true);
		expect(useHeldQueue.getState().dismissed[SID]).toBe(true);
		q.setDismissed(SID, false);
		expect(useHeldQueue.getState().dismissed[SID]).toBe(false);
	});

	it("maintains stable item IDs across updates to prevent focus loss", () => {
		const q = useHeldQueue.getState();
		q.push(SID, "hello");
		const idBefore = useHeldQueue.getState().queues[SID][0].id;
		expect(idBefore).toBeDefined();

		// Update the text
		q.update(SID, 0, "hello world!");
		const idAfter = useHeldQueue.getState().queues[SID][0].id;
		expect(idAfter).toBe(idBefore);
		expect(useHeldQueue.getState().queues[SID][0].text).toBe("hello world!");
	});

	it("persists image attachments and loads legacy items without them", () => {
		const img = { id: "a", path: "/tmp/a.png", marker: "[Image #1]" };
		useHeldQueue.getState().push(SID, "[Image #1: /tmp/a.png] 看图", [img]);
		useHeldQueue.setState({ queues: {} });
		expect(heldQueueItems(SID)[0].images).toEqual([img]);
		localStorage.setItem("ompws-held:old", JSON.stringify(["旧", { id: "x", text: "旧2" }]));
		expect(heldQueueItems("old").map((i) => [i.text, i.images])).toEqual([
			["旧", undefined],
			["旧2", undefined],
		]);
	});

	it("carries only explicit idea identities across reload and a queue merge", () => {
		const queue = useHeldQueue.getState();
		queue.push(SID, "same prompt", undefined, [{ id: "one", start: 0, end: 11 }]);
		queue.push(SID, "same prompt");
		queue.push(SID, "other prompt", undefined, [{ id: "two", start: 0, end: 5 }, { id: "one", start: 6, end: 12 }]);
		useHeldQueue.setState({ queues: {} });
		expect(mergeHeldItems(heldQueueItems(SID)).ideaRanges).toEqual([
			{ id: "one", start: 0, end: 11 },
			{ id: "two", start: 36, end: 41 },
			{ id: "one", start: 42, end: 48 },
		]);
		queue.remove(SID, 2);
		queue.remove(SID, 0);
		expect(mergeHeldItems(heldQueueItems(SID)).ideaRanges).toBeUndefined();
	});

	it("shift takes items FIFO one at a time and unshift restores the head", () => {
		const q = useHeldQueue.getState();
		q.push(SID, "一");
		q.push(SID, "二");
		const first = q.shift(SID);
		expect(first?.text).toBe("一");
		expect(heldItems(SID)).toEqual(["二"]);
		q.unshift(SID, first!);
		expect(heldItems(SID)).toEqual(["一", "二"]);
		q.shift(SID);
		expect(q.shift(SID)?.text).toBe("二");
		expect(q.shift(SID)).toBeUndefined();
		expect(localStorage.getItem(`ompws-held:${SID}`)).toBeNull();
	});

	it("merge renumbers later items' image markers and concatenates in order", () => {
		const merged = mergeHeldItems([
			{ id: "1", text: "[Image #1: /a.png] 一", images: [{ id: "a", marker: "[Image #1]" }] },
			{ id: "2", text: "无图" },
			{ id: "3", text: "[Image #1: /b.png] 三 🖼️ #1", images: [{ id: "b", marker: "[Image #1]" }] },
		]);
		expect(merged.text).toBe("[Image #1: /a.png] 一\n\n---\n\n无图\n\n---\n\n[Image #2: /b.png] 三 🖼️ #2");
		expect(merged.images.map((i) => [i.id, i.marker])).toEqual([
			["a", "[Image #1]"],
			["b", "[Image #2]"],
		]);
	});

	it("persists cleared-text attachments without merging them until their marker is restored", () => {
		const image = { id: "image-only", path: "/only.png", marker: "[Image #1]" };
		useHeldQueue.getState().push(SID, "[Image #1]", [image]);
		useHeldQueue.getState().update(SID, 0, "");
		useHeldQueue.setState({ queues: {} });
		const cleared = heldQueueItems(SID)[0];
		expect(cleared).toMatchObject({ text: "", images: [image] });
		expect(mergeHeldItems([cleared])).toEqual({ text: "", images: [] });
		useHeldQueue.getState().update(SID, 0, "[Image #1]");
		const item = heldQueueItems(SID)[0];
		const nextImage = { id: "next-image", path: "/next.png", marker: "[Image #1]" };
		expect(mergeHeldItems([item, { id: "next", text: "[Image #1: /next.png] next", images: [nextImage] }])).toEqual({
			text: "[Image #1]\n\n---\n\n[Image #2: /next.png] next",
			images: [image, { ...nextImage, marker: "[Image #2]" }],
		});
	});

	it("persists discrete attachedIdeas and userText across reload and merges them with dedupe", () => {
		const a = { id: "idea-a", kind: "idea" as const, text: "First idea 🖼️ #1", images: ["/idea-a.png"] };
		const b = { id: "bug-b", kind: "bug" as const, text: "Second bug", images: [] };
		const q = useHeldQueue.getState();
		q.push(
			SID,
			"note one [Image #1: /u1.png]\n\n[想法] First idea [Image #2: /idea-a.png]",
			[
				{ id: "u1", path: "/u1.png", marker: "[Image #1]" },
				{ id: "i1", path: "/idea-a.png", marker: "[Image #2]" },
			],
			undefined,
			[a],
			"note one [Image #1: /u1.png]",
		);
		q.push(
			SID,
			"[想法] First idea [Image #1: /idea-a.png]\n[缺陷] Second bug",
			[{ id: "i1-dup", path: "/idea-a.png", marker: "[Image #1]" }],
			undefined,
			[a, b],
			"",
		);
		q.push(
			SID,
			"plain [Image #1: /u2.png]",
			[{ id: "u2", path: "/u2.png", marker: "[Image #1]" }],
		);
		// Reload from localStorage
		useHeldQueue.setState({ queues: {} });
		const reloaded = heldQueueItems(SID);
		expect(reloaded[0].attachedIdeas).toEqual([a]);
		expect(reloaded[0].userText).toBe("note one [Image #1: /u1.png]");
		expect(reloaded[1].attachedIdeas).toEqual([a, b]);
		expect(reloaded[1].userText).toBe("");

		const merged = mergeHeldItems(reloaded);
		expect(merged.attachedIdeas).toEqual([a, b]);
		expect(merged.ideaIds).toEqual(["idea-a", "bug-b"]);
		expect(merged.userText).toBe("note one [Image #1: /u1.png]\n\n---\n\nplain [Image #4: /u2.png]");
	});
});
