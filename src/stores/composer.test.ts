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

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Annotation,
	flushPendingDraftPersistence,
	formatWithAnnotations,
	sideChatAnnKey,
	useComposer,
} from "./composer";

function ann(partial: Omit<Annotation, "id">): Annotation {
	return { ...partial, id: "x" };
}

describe("formatWithAnnotations", () => {
	it("returns the text unchanged when there are no annotations", () => {
		expect(formatWithAnnotations("你好", [])).toBe("你好");
	});

	it("appends numbered quote blocks", () => {
		const out = formatWithAnnotations("看看这个", [
			ann({ source: "message", text: "第一行\n第二行" }),
			ann({ source: "terminal", text: "cmd output" }),
		]);
		expect(out).toContain("看看这个");
		expect(out).toContain("[1]");
		expect(out).toContain("> 第一行");
		expect(out).toContain("> 第二行");
		expect(out).toContain("[2]");
		expect(out).toContain("> cmd output");
		expect(out.indexOf("[1]")).toBeLessThan(out.indexOf("[2]"));
		expect(out.indexOf("[2]")).toBeLessThan(out.indexOf("看看这个"));
		expect(out.endsWith("看看这个")).toBe(true);
	});

	it("formats diff comments as 文件 path 第 lines 行：comment", () => {
		const out = formatWithAnnotations("改这里", [
			ann({
				source: "diff",
				text: "+new line",
				file: "src/a.ts",
				lines: "10-12",
				comment: "这里写错了",
			}),
		]);
		expect(out).toContain("文件 src/a.ts 第 10-12 行：这里写错了");
	});

	it("works with an empty composer text", () => {
		const out = formatWithAnnotations("", [
			ann({ source: "doc", text: "quoted", file: "README.md" }),
		]);
		expect(out).toContain("[1]");
		expect(out).toContain("README.md");
	});
});

describe("useComposer store", () => {
	beforeEach(() => {
		localStorage.clear();
		useComposer.setState({
			annotations: {},
			drafts: {},
			draftIdeas: {},
			history: [],
			focusNonce: {},
		});
	});

	it("persists drafts per session and supports clearing", () => {
		const c = useComposer.getState();
		c.setDraft("s1", "draft for session 1");
		c.setDraft("s2", "draft for session 2");
		expect(useComposer.getState().drafts["s1"]).toBe("draft for session 1");
		expect(useComposer.getState().drafts["s2"]).toBe("draft for session 2");

		c.clearDraft("s1");
		expect(useComposer.getState().drafts["s1"]).toBe("");
		expect(useComposer.getState().drafts["s2"]).toBe("draft for session 2");
	});

	it("uses the actual replaced range rather than a shared text prefix", () => {
		const c = useComposer.getState();
		const original = "Fix billing timeout";
		c.setDraft("s1", original, [{ id: "billing", start: 0, end: original.length }]);
		c.setDraft("s1", "Fix login colors", undefined, 0, { start: 0, end: original.length });
		expect(useComposer.getState().draftIdeas.s1).toBeUndefined();
	});

	it("preserves an edited idea including replacements touching its boundaries", () => {
		const c = useComposer.getState();
		c.setDraft("s1", "Fix billing timeout", [{ id: "billing", start: 0, end: 19 }]);
		c.setDraft("s1", "Repair billing timeout", undefined, 0, { start: 0, end: 3 });
		expect(useComposer.getState().draftIdeas.s1).toEqual([{ id: "billing", start: 0, end: 22 }]);
		c.setDraft("s1", "Repair billing errors", undefined, 0, { start: 15, end: 22 });
		expect(useComposer.getState().draftIdeas.s1).toEqual([{ id: "billing", start: 0, end: 21 }]);
	});

	it("keeps repeated neighboring text attached to its original range", () => {
		const c = useComposer.getState();
		c.setDraft("s1", "aaaa", [{ id: "first", start: 0, end: 2 }, { id: "second", start: 2, end: 4 }]);
		c.setDraft("s1", "aa", undefined, 0, { start: 0, end: 2 });
		expect(useComposer.getState().draftIdeas.s1).toEqual([{ id: "second", start: 0, end: 2 }]);
	});

	it("drops an overwritten range even if the replacement is identical, and unknown edits do not guess", () => {
		const c = useComposer.getState();
		c.setDraft("s1", "same", [{ id: "old", start: 0, end: 4 }]);
		c.setDraft("s1", "same", undefined, 0, { start: 0, end: 4 });
		expect(useComposer.getState().draftIdeas.s1).toBeUndefined();
		c.setDraft("s1", "same", [{ id: "new", start: 0, end: 4 }]);
		c.setDraft("s1", "similar", undefined, 0, null);
		expect(useComposer.getState().draftIdeas.s1).toBeUndefined();
	});

	it("records prompt history and ignores consecutive duplicates", () => {
		const c = useComposer.getState();
		c.pushHistory("first prompt");
		c.pushHistory("second prompt");
		c.pushHistory("second prompt"); // Duplicate should be ignored
		c.pushHistory("   "); // Blank should be ignored
		expect(useComposer.getState().history).toEqual([
			"first prompt",
			"second prompt",
		]);

		c.clearHistory();
		expect(useComposer.getState().history).toEqual([]);
	});

	it("increments focusNonce for a session", () => {
		const c = useComposer.getState();
		expect(useComposer.getState().focusNonce["s1"]).toBeUndefined();
		c.focusComposer("s1");
		expect(useComposer.getState().focusNonce["s1"]).toBe(1);
		c.focusComposer("s1");
		expect(useComposer.getState().focusNonce["s1"]).toBe(2);
	});

	it("updates annotations with updateAnnotation (comment or partial patch)", () => {
		const c = useComposer.getState();
		c.addAnnotation("s1", { source: "message", text: "引用文本" });
		const anns = useComposer.getState().annotations["s1"];
		expect(anns).toHaveLength(1);
		const id = anns[0].id;

		// Update with string patch (comment)
		c.updateAnnotation("s1", id, "修改后的批注");
		expect(useComposer.getState().annotations["s1"][0].comment).toBe("修改后的批注");

		// Update with partial patch
		c.updateAnnotation("s1", id, { comment: "再次修改", lines: "5-10" });
		expect(useComposer.getState().annotations["s1"][0].comment).toBe("再次修改");
		expect(useComposer.getState().annotations["s1"][0].lines).toBe("5-10");
	});

	it("caps history at 20 entries and persists to localStorage", () => {
		const c = useComposer.getState();
		for (let i = 0; i < 40; i++) {
			c.pushHistory(`prompt ${i}`);
		}
		const hist = useComposer.getState().history;
		expect(hist).toHaveLength(20);
		expect(hist[0]).toBe("prompt 20");
		expect(hist[19]).toBe("prompt 39");
		expect(localStorage.getItem("ompws:composer-history")).toContain("prompt 39");
	});

	it("manages image attachments per session (add, remove, clear)", () => {
		const c = useComposer.getState();
		const img1 = c.addImage("s1", "/path/1.png");
		const img2 = c.addImage("s1", "/path/2.png");
		expect(useComposer.getState().images["s1"]).toHaveLength(2);
		expect(useComposer.getState().images["s1"][0].path).toBe("/path/1.png");
		expect(useComposer.getState().images["s1"][1].path).toBe("/path/2.png");

		c.removeImage("s1", img1.id);
		expect(useComposer.getState().images["s1"]).toHaveLength(1);
		expect(useComposer.getState().images["s1"][0].id).toBe(img2.id);

		c.clearImages("s1");
		expect(useComposer.getState().images["s1"]).toEqual([]);
	});
});

describe("side-chat annotations", () => {
	beforeEach(() => {
		localStorage.clear();
		useComposer.setState({
			annotations: {},
			annotationTarget: "main",
		});
	});

	it("sideChatAnnKey namespaces staged annotations per parent", () => {
		expect(sideChatAnnKey("p1")).toBe("sidechat:p1");
		const c = useComposer.getState();
		c.addAnnotation("p1", { source: "message", text: "main quote" });
		c.addAnnotation(sideChatAnnKey("p1"), { source: "message", text: "side quote" });
		c.addAnnotation(sideChatAnnKey("p2"), { source: "message", text: "other parent" });
		const anns = useComposer.getState().annotations;
		expect(anns["p1"]).toHaveLength(1);
		expect(anns[sideChatAnnKey("p1")]).toHaveLength(1);
		expect(anns[sideChatAnnKey("p1")]![0]!.text).toBe("side quote");
		expect(anns[sideChatAnnKey("p2")]).toHaveLength(1);
		// Clearing the main composer must not drop staged side-chat annotations
		// (panel remount regression: staged data lives in the store, not in
		// SideChatPanel local state).
		c.clearAnnotations("p1");
		expect(useComposer.getState().annotations[sideChatAnnKey("p1")]).toHaveLength(1);
	});

	it("moveAnnotation preserves fields and moves between main and side-chat lists", () => {
		const c = useComposer.getState();
		c.addAnnotation("p1", { source: "message", text: "quoted", itemId: "item-9", comment: "note" });
		const src = useComposer.getState().annotations["p1"]![0]!;
		c.moveAnnotation("p1", sideChatAnnKey("p1"), src.id);
		let anns = useComposer.getState().annotations;
		expect(anns["p1"]).toHaveLength(0);
		const moved = anns[sideChatAnnKey("p1")]![0]!;
		expect(moved).toMatchObject({ source: "message", text: "quoted", itemId: "item-9", comment: "note" });
		c.moveAnnotation(sideChatAnnKey("p1"), "p1", moved.id);
		anns = useComposer.getState().annotations;
		expect(anns[sideChatAnnKey("p1")]).toHaveLength(0);
		expect(anns["p1"]![0]!.text).toBe("quoted");
	});

	it("moveAnnotation is a no-op for unknown ids", () => {
		const c = useComposer.getState();
		c.addAnnotation("p1", { source: "message", text: "quoted" });
		const before = useComposer.getState().annotations;
		c.moveAnnotation("p1", sideChatAnnKey("p1"), "missing");
		expect(useComposer.getState().annotations).toBe(before);
	});

	it("remembers the annotation destination in localStorage and no-ops when unchanged", () => {
		const setItemSpy = vi.spyOn(localStorage, "setItem");
		useComposer.getState().setAnnotationTarget("sidechat");
		expect(useComposer.getState().annotationTarget).toBe("sidechat");
		expect(localStorage.getItem("ompws:annotation-target")).toBe("sidechat");
		setItemSpy.mockClear();
		const listener = vi.fn();
		const unsub = useComposer.subscribe(listener);
		useComposer.getState().setAnnotationTarget("sidechat");
		expect(setItemSpy).not.toHaveBeenCalled();
		expect(listener).not.toHaveBeenCalled();
		unsub();
		setItemSpy.mockRestore();
	});

	it("clearAnnotations supports batched removal of specific ids in one update", () => {
		const c = useComposer.getState();
		c.addAnnotation("p1", { source: "message", text: "one" });
		c.addAnnotation("p1", { source: "message", text: "two" });
		c.addAnnotation("p1", { source: "doc", file: "/img.png", text: "[图片: /img.png]" });
		const [a1, a2, img] = useComposer.getState().annotations["p1"]!;
		const listener = vi.fn();
		const unsub = useComposer.subscribe(listener);
		c.clearAnnotations("p1", [a1.id, a2.id]);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(useComposer.getState().annotations["p1"]).toEqual([img]);
		unsub();
	});

	it("debounces setDraft localStorage persistence and flushes on demand", () => {
		vi.useFakeTimers();
		try {
			const setItemSpy = vi.spyOn(localStorage, "setItem");
			const c = useComposer.getState();
			c.setDraft("s-deb", "a");
			c.setDraft("s-deb", "ab");
			c.setDraft("s-deb", "abc");
			expect(useComposer.getState().drafts["s-deb"]).toBe("abc");
			expect(setItemSpy).not.toHaveBeenCalled();
			flushPendingDraftPersistence();
			expect(setItemSpy).toHaveBeenCalledTimes(1);
			expect(JSON.parse(localStorage.getItem("omp_composer_drafts") ?? "{}")["s-deb"]).toBe("abc");
			setItemSpy.mockRestore();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("attachImages", () => {
	it("numbers paths in order, reusing images already attached", () => {
		const c = useComposer.getState();
		c.addImage("att", "/x.png");
		expect(c.attachImages("att", ["/y.png", "/x.png", "/y.png"])).toEqual([2, 1, 2]);
		expect(useComposer.getState().images["att"].map((i) => i.path)).toEqual(["/x.png", "/y.png"]);
	});
});

describe("pruneSessions", () => {
	it("drops every trace of removed sessions and keeps the others", () => {
		const c = () => useComposer.getState();
		useComposer.setState({
			drafts: { gone: "x", keep: "y" },
			sideChatDrafts: { gone: "q", keep: "r" },
			annotations: { gone: [], [sideChatAnnKey("gone")]: [], keep: [] },
			images: { gone: [{ id: "i", path: "/p" }], keep: [] },
			files: { gone: [], keep: [] },
			focusNonce: { gone: 1, keep: 2 },
		});
		c().pruneSessions(["gone"]);
		expect(c().drafts).toEqual({ keep: "y" });
		expect(c().sideChatDrafts).toEqual({ keep: "r" });
		expect(Object.keys(c().annotations)).toEqual(["keep"]);
		expect(Object.keys(c().images)).toEqual(["keep"]);
		expect(Object.keys(c().files)).toEqual(["keep"]);
		expect(c().focusNonce).toEqual({ keep: 2 });
	});
});

describe("file attachment persistence", () => {
	it("writes files to localStorage like images", () => {
		useComposer.getState().addFile("sess-p", "/tmp/a.txt", "a.txt");
		const saved = JSON.parse(mem.get("omp_composer_files") ?? "{}");
		expect(saved["sess-p"]).toHaveLength(1);
		expect(saved["sess-p"][0].path).toBe("/tmp/a.txt");
		useComposer.getState().clearFiles("sess-p");
		expect(JSON.parse(mem.get("omp_composer_files") ?? "{}")["sess-p"]).toBeUndefined();
	});
});

describe("attachedIdeas and composer collapse", () => {
	beforeEach(() => {
		mem.clear();
		useComposer.setState({
			drafts: {},
			draftIdeas: {},
			annotations: {},
			images: {},
			files: {},
			attachedIdeas: {},
			collapsed: {},
			focusNonce: {},
			prefillHints: {},
		});
	});

	it("adds deduped attached ideas, updates, removes, restores at index, and persists to localStorage", () => {
		const c = () => useComposer.getState();
		const a = { id: "idea-1", kind: "idea" as const, text: "First idea", images: ["/a.png"] };
		const b = { id: "bug-2", kind: "bug" as const, text: "Second bug", images: [] };

		c().setCollapsed("s1", true);
		c().addAttachedIdeas("s1", [a, b, { ...a, text: "Duplicate ignored" }]);
		expect(c().attachedIdeas["s1"]).toEqual([a, b]);
		expect(c().collapsed["s1"]).toBe(false);

		const saved = JSON.parse(mem.get("omp_composer_attached_ideas") ?? "{}");
		expect(saved["s1"]).toEqual([a, b]);

		c().updateAttachedIdea("s1", "idea-1", { text: "Edited idea 🖼️ #1", images: ["/a.png", "/b.png"] });
		expect(c().attachedIdeas["s1"][0]).toEqual({
			id: "idea-1",
			kind: "idea",
			text: "Edited idea 🖼️ #1",
			images: ["/a.png", "/b.png"],
		});

		const edited = c().attachedIdeas["s1"][0];
		c().removeAttachedIdea("s1", "idea-1");
		expect(c().attachedIdeas["s1"]).toEqual([b]);

		c().restoreAttachedIdea("s1", edited, 0);
		expect(c().attachedIdeas["s1"]).toEqual([edited, b]);

		c().setAttachedIdeas("s1", []);
		expect(c().attachedIdeas["s1"]).toBeUndefined();
		expect(JSON.parse(mem.get("omp_composer_attached_ideas") ?? "{}")["s1"]).toBeUndefined();
	});

	it("auto-expands collapsed composer on focusComposer and addAnnotation, and cleans up on clearSession/pruneSessions", () => {
		const c = () => useComposer.getState();
		c().setCollapsed("s1", true);
		expect(c().collapsed["s1"]).toBe(true);
		c().focusComposer("s1");
		expect(c().collapsed["s1"]).toBe(false);

		c().setCollapsed("s1", true);
		c().addAnnotation("s1", { source: "message", text: "quote" });
		expect(c().collapsed["s1"]).toBe(false);

		c().setCollapsed("s1", true);
		c().addAttachedIdeas("s1", [{ id: "x", kind: "idea", text: "item", images: [] }]);
		c().setCollapsed("s1", true);
		c().clearSession("s1");
		expect(c().attachedIdeas["s1"]).toBeUndefined();
		expect(c().collapsed["s1"]).toBeUndefined();

		c().addAttachedIdeas("gone", [{ id: "g", kind: "bug", text: "bug", images: [] }]);
		c().addAttachedIdeas("keep", [{ id: "k", kind: "idea", text: "keep", images: [] }]);
		c().setCollapsed("gone", true);
		c().setCollapsed("keep", true);
		c().pruneSessions(["gone"]);
		expect(c().attachedIdeas["gone"]).toBeUndefined();
		expect(c().collapsed["gone"]).toBeUndefined();
		expect(c().attachedIdeas["keep"]).toHaveLength(1);
		expect(c().collapsed["keep"]).toBe(true);
	});
});
