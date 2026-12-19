// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUi } from "../../stores/ui";
import {
	closeTabResult,
	expireSideChatMemory,
	isBlankTab,
	openNewSideChat,
	replaceTab,
	resolveActiveTab,
	revealSideChat,
	useSideChatView,
	withTab,
} from "./viewStore";

describe("side-chat tab helpers", () => {
	it("withTab appends once, keeping order", () => {
		expect(withTab(["a"], "b")).toEqual(["a", "b"]);
		expect(withTab(["a", "b"], "a")).toEqual(["a", "b"]);
	});

	it("closing the active tab activates the right neighbour, else left, else none", () => {
		expect(closeTabResult(["a", "b", "c"], "b", "b")).toEqual({ tabs: ["a", "c"], active: "c" });
		expect(closeTabResult(["a", "b"], "b", "b")).toEqual({ tabs: ["a"], active: "a" });
		expect(closeTabResult(["a"], "a", "a")).toEqual({ tabs: [], active: null });
	});

	it("closing an inactive tab keeps the active one", () => {
		expect(closeTabResult(["a", "b"], "a", "b")).toEqual({ tabs: ["a"], active: "a" });
	});

	it("replaceTab swaps in place and never duplicates", () => {
		expect(replaceTab(["a", "new:1", "c"], "new:1", "s1")).toEqual(["a", "s1", "c"]);
		expect(replaceTab(["a", "new:1", "s1"], "new:1", "s1")).toEqual(["a", "s1"]);
		expect(replaceTab(["a"], "new:1", "s1")).toEqual(["a", "s1"]);
	});

	it("resolveActiveTab falls back to the first open tab", () => {
		expect(resolveActiveTab(["a", "b"], "b")).toBe("b");
		expect(resolveActiveTab(["a", "b"], "gone")).toBe("a");
		expect(resolveActiveTab(["a"], undefined)).toBe("a");
		expect(resolveActiveTab(undefined, "a")).toBeNull();
	});
});

describe("useSideChatView", () => {
	beforeEach(() => {
		localStorage.clear();
		useSideChatView.setState({ openChild: {}, openTabs: {}, usedAt: {}, pending: {} });
		useUi.setState({ rightTab: null, openRightTabs: [], rightOpen: false });
	});

	it("keeps several threads open per parent and switches between them", () => {
		const v = useSideChatView.getState();
		v.setOpenChild("p1", "c1");
		v.setOpenChild("p1", "c2");
		v.setOpenChild("p2", "x1");
		const s = useSideChatView.getState();
		expect(s.openTabs).toEqual({ p1: ["c1", "c2"], p2: ["x1"] });
		expect(s.openChild).toEqual({ p1: "c2", p2: "x1" });
		v.setOpenChild("p1", "c1");
		expect(useSideChatView.getState().openChild["p1"]).toBe("c1");
	});

	it("closeTab removes only that tab and persists", () => {
		const v = useSideChatView.getState();
		v.setOpenChild("p1", "c1");
		v.setOpenChild("p1", "c2");
		v.closeTab("p1", "c2");
		const s = useSideChatView.getState();
		expect(s.openTabs["p1"]).toEqual(["c1"]);
		expect(s.openChild["p1"]).toBe("c1");
		expect(JSON.parse(localStorage.getItem("omp_sidechat_open_tabs") ?? "{}")).toEqual({ p1: ["c1"] });
	});

	it("closing the last tab closes the side-chat group of the right panel", () => {
		useUi.getState().setRightTab("explorer");
		useUi.getState().setRightTab("sidechat");
		useSideChatView.getState().setOpenChild("p1", "c1");
		useSideChatView.getState().closeTab("p1", "c1");
		expect(useSideChatView.getState().openTabs["p1"]).toBeUndefined();
		expect(useUi.getState().openRightTabs).toEqual(["explorer"]);
		expect(useUi.getState().rightTab).toBe("explorer");
	});

	it("revealSideChat expands a collapsed right panel on the side chat group", () => {
		useSideChatView.getState().setOpenChild("p1", "c1");
		revealSideChat();
		const ui = useUi.getState();
		expect(ui.rightOpen).toBe(true);
		expect(ui.rightTab).toBe("sidechat");
		// The open thread is kept.
		expect(useSideChatView.getState().openChild["p1"]).toBe("c1");
	});

	it("openNewSideChat adds an active blank tab and reveals the panel", () => {
		useSideChatView.getState().setOpenChild("p1", "c1");
		const id = openNewSideChat("p1");
		expect(isBlankTab(id)).toBe(true);
		const s = useSideChatView.getState();
		expect(s.openTabs["p1"]).toEqual(["c1", id]);
		expect(s.openChild["p1"]).toBe(id);
		expect(useUi.getState().rightTab).toBe("sidechat");
		expect(useUi.getState().rightOpen).toBe(true);
	});

	it("bindTab swaps the blank id for the session id in place, keeping it active", () => {
		const v = useSideChatView.getState();
		v.setOpenChild("p1", "c1");
		const id = v.openBlankTab("p1");
		v.setOpenChild("p1", "c1");
		v.bindTab("p1", id, "s9");
		let s = useSideChatView.getState();
		expect(s.openTabs["p1"]).toEqual(["c1", "s9"]);
		// Active tab was c1: untouched.
		expect(s.openChild["p1"]).toBe("c1");
		const id2 = s.openBlankTab("p1");
		s.bindTab("p1", id2, "s10");
		s = useSideChatView.getState();
		expect(s.openChild["p1"]).toBe("s10");
	});

	it("pending text is tracked per blank tab and cleared with null", () => {
		const v = useSideChatView.getState();
		v.setPending("new:a", "hello");
		expect(useSideChatView.getState().pending).toEqual({ "new:a": "hello" });
		v.setPending("new:a", null);
		expect(useSideChatView.getState().pending).toEqual({});
	});
});

// Re-import both stores after resetting the module cache to model a new webview.
describe("side-chat tab restore", () => {
	beforeEach(() => {
		localStorage.clear();
		vi.resetModules();
	});

	it("keeps each unsent blank with its parent and restores the active draft, not pending messages", async () => {
		const view = (await import("./viewStore")).useSideChatView.getState();
		const composer = (await import("../../stores/composer")).useComposer.getState();
		const text = view.openBlankTab("p1");
		composer.setSideChatDraft(text, "Review this method\n  carefully");
		view.setOpenChild("p1", "child");
		const image = view.openBlankTab("p1");
		composer.addImage(image, "/tmp/diagram.png");
		view.openBlankTab("p1");
		const file = view.openBlankTab("p2");
		composer.addFile(file, "/tmp/notes.txt");
		const pending = view.openBlankTab("p2");
		view.setPending(pending, "already submitted");
		const next = view.openBlankTab("p2");
		view.setPending(next, "first message");
		composer.setSideChatDraft(next, "second, still editing");
		view.setOpenChild("p1", image);

		vi.resetModules();
		const restored = (await import("./viewStore")).useSideChatView.getState();
		const drafts = (await import("../../stores/composer")).useComposer.getState();
		expect(drafts.sideChatDrafts[text]).toBe("Review this method\n  carefully");
		expect(drafts.sideChatDrafts[next]).toBe("second, still editing");
		expect(drafts.images[image][0].path).toBe("/tmp/diagram.png");
		expect(drafts.files[file][0].path).toBe("/tmp/notes.txt");
		expect(restored.openTabs).toEqual({ p1: [text, "child", image], p2: [file, next] });
		expect(restored.openChild).toEqual({ p1: image, p2: next });
		expect(restored.pending).toEqual({});
	});

	it("keeps only one blank destination per parent's staged quotes", async () => {
		const view = (await import("./viewStore")).useSideChatView.getState();
		const { sideChatAnnKey, useComposer } = await import("../../stores/composer");
		view.openBlankTab("p1");
		const active = view.openBlankTab("p1");
		const inactive = view.openBlankTab("p2");
		view.setOpenChild("p2", "child");
		for (const id of ["p1", "p2"]) {
			useComposer.getState().addAnnotation(sideChatAnnKey(id), { source: "message", text: id });
		}
		view.openBlankTab("unrelated");
		vi.resetModules();
		const restored = (await import("./viewStore")).useSideChatView.getState();
		expect(restored.openTabs).toEqual({ p1: [active], p2: [inactive, "child"] });
		expect(restored.openChild).toEqual({ p1: active, p2: "child" });
	});

	it("migrates older tab-close backups once, and doesn't bring back a discarded one", async () => {
		const draft = { tabId: "new:old", parentId: "p", text: "before upgrade" };
		sessionStorage.setItem("omp_closed_blank_sidechat_drafts", JSON.stringify({ p: [draft], wrong: [draft] }));
		const { useSideChatView } = await import("./viewStore");
		expect(useSideChatView.getState().closedDrafts.p[0]).toMatchObject(draft);
		expect(useSideChatView.getState().closedDrafts.wrong).toBeUndefined();
		sessionStorage.clear();
		vi.resetModules();
		const restored = (await import("./viewStore")).useSideChatView.getState();
		expect(restored.closedDrafts.p[0]).toMatchObject(draft);
		restored.discardClosedDraft("p", "new:old");
		vi.resetModules();
		expect((await import("./viewStore")).useSideChatView.getState().closedDrafts).toEqual({});
	});

	it("doesn't attach a different parent's draft through a stale active pointer", async () => {
		const view = (await import("./viewStore")).useSideChatView.getState();
		const blank = view.openBlankTab("source");
		(await import("../../stores/composer")).useComposer.getState().setSideChatDraft(blank, "source only");
		view.setOpenChild("other", "real");
		localStorage.setItem("omp_sidechat_open_child", JSON.stringify({ source: blank, other: blank }));
		vi.resetModules();
		const restored = (await import("./viewStore")).useSideChatView.getState();
		expect(restored.openChild).toEqual({ source: blank, other: "real" });
		expect(restored.openTabs.other).toEqual(["real"]);
	});

	it("a reload restores real side chats but not empty blank tabs", async () => {
		localStorage.setItem("omp_sidechat_open_tabs", JSON.stringify({ p1: ["c1", "new:a0", "new:b1"], p2: ["new:c2"] }));
		localStorage.setItem("omp_sidechat_open_child", JSON.stringify({ p1: "new:b1", p2: "new:c2" }));
		vi.resetModules();
		const fresh = await import("./viewStore");
		const s = fresh.useSideChatView.getState();
		expect(s.openTabs).toEqual({ p1: ["c1"] });
		expect(s.openChild).toEqual({ p1: "c1" });
	});
});

describe("side-chat memory expiry", () => {
	const DAY = 24 * 60 * 60 * 1000;

	it.each(["reload", "another parent"] as const)("keeps unsent blanks when old view memory expires on %s", async (trigger) => {
		localStorage.clear();
		vi.resetModules();
		const { useSideChatView: view } = await import("./viewStore");
		const { useComposer } = await import("../../stores/composer");
		const blank = view.getState().openBlankTab("old");
		useComposer.getState().setSideChatDraft(blank, "still needed");
		view.getState().openBlankTab("old");
		view.getState().setOpenChild("old", "child");
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * DAY);
		try {
			if (trigger === "another parent") {
				view.getState().setOpenChild("fresh", "other");
				expect(view.getState().openTabs.old).toEqual([blank]);
			}
			vi.resetModules();
			const restored = (await import("./viewStore")).useSideChatView.getState();
			expect(restored.openTabs.old).toEqual([blank]);
			expect(restored.openChild.old).toBe(blank);
		} finally {
			clock.mockRestore();
		}
	});

	it("drops parents unused for over 30 days and stamps legacy entries as now", () => {
		const now = 1_000_000_000_000;
		const r = expireSideChatMemory(
			{ old: "c1", fresh: "c2", legacy: "c3" },
			{ old: ["c1"], fresh: ["c2"], legacy: ["c3"] },
			{ old: now - 31 * DAY, fresh: now - 29 * DAY },
			now,
		);
		expect(r.openChild).toEqual({ fresh: "c2", legacy: "c3" });
		expect(r.openTabs).toEqual({ fresh: ["c2"], legacy: ["c3"] });
		expect(r.usedAt).toEqual({ fresh: now - 29 * DAY, legacy: now });
	});

	it("an expired parent starts blank after reload and the stale data leaves storage", async () => {
		localStorage.clear();
		localStorage.setItem("omp_sidechat_open_tabs", JSON.stringify({ old: ["c1"], fresh: ["c2"] }));
		localStorage.setItem("omp_sidechat_open_child", JSON.stringify({ old: "c1", fresh: "c2" }));
		localStorage.setItem(
			"omp_sidechat_used_at",
			JSON.stringify({ old: Date.now() - 31 * DAY, fresh: Date.now() - DAY }),
		);
		vi.resetModules();
		const fresh = await import("./viewStore");
		const s = fresh.useSideChatView.getState();
		expect(s.openTabs).toEqual({ fresh: ["c2"] });
		expect(s.openChild).toEqual({ fresh: "c2" });
		expect(JSON.parse(localStorage.getItem("omp_sidechat_open_tabs") ?? "{}")).toEqual({ fresh: ["c2"] });
	});

	it("using a parent refreshes its timestamp; pruneSessions drops parent and child tabs", () => {
		localStorage.clear();
		useSideChatView.setState({ openChild: {}, openTabs: {}, usedAt: {}, pending: {} });
		const v = useSideChatView.getState();
		v.setOpenChild("p1", "c1");
		v.setOpenChild("p2", "c2");
		v.setOpenChild("p2", "c9");
		expect(useSideChatView.getState().usedAt["p1"]).toBeGreaterThan(0);
		v.pruneSessions(["p1", "c9"]);
		const s = useSideChatView.getState();
		expect(s.openTabs).toEqual({ p2: ["c2"] });
		expect(s.openChild).toEqual({});
		expect(Object.keys(s.usedAt)).toEqual(["p2"]);
	});
});
