// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

// Dynamic imports intentionally reload the store after seeding storage or simulating a new launch.
describe("right tab persistence", () => {
	beforeEach(() => {
		localStorage.clear();
		vi.resetModules();
	});

	it("never restores per-instance groups (sidechat/files) as ghost tabs", async () => {
		localStorage.setItem(
			"ompws:right-by-session",
			JSON.stringify({ "": { open: true, tabs: ["git", "sidechat", "files", "terminal"], at: Date.now() } }),
		);
		const { useUi } = await import("./ui");
		expect(useUi.getState().openRightTabs).toEqual(["git", "terminal"]);
		expect(useUi.getState().rightTab).toBe("terminal");
	});

	it("does not persist instance groups", async () => {
		const { useUi } = await import("./ui");
		useUi.getState().setRightTab("git");
		useUi.getState().setRightTab("sidechat");
		expect(JSON.parse(localStorage.getItem("ompws:right-by-session") ?? "{}")[""].tabs).toEqual(["git"]);
		expect(JSON.parse(localStorage.getItem("ompws:right-by-session") ?? "{}")[""].active).toBeNull();
	});

	it("closing the active tab activates the right neighbour, else the left", async () => {
		const { useUi } = await import("./ui");
		for (const t of ["git", "explorer", "plan"] as const) useUi.getState().setRightTab(t);
		useUi.getState().setRightTab("explorer");
		useUi.getState().closeRightTab("explorer");
		expect(useUi.getState().rightTab).toBe("plan");
		useUi.getState().closeRightTab("plan");
		expect(useUi.getState().rightTab).toBe("git");
	});

	it("closing the last tab collapses the whole panel; closing a non-last tab keeps it open", async () => {
		const { useUi } = await import("./ui");
		useUi.getState().setRightTab("git");
		useUi.getState().setRightTab("plan");
		useUi.getState().closeRightTab("plan");
		expect(useUi.getState().rightOpen).toBe(true);
		useUi.getState().closeRightTab("git");
		expect(useUi.getState().rightOpen).toBe(false);
		expect(useUi.getState().rightTab).toBeNull();
		expect(localStorage.getItem("ompws:right-by-session")).toBe("{}");
	});

	it("a session never opened before starts closed with no tabs", async () => {
		const { useUi } = await import("./ui");
		useUi.getState().selectSession("a");
		useUi.getState().setRightTab("git");
		useUi.getState().selectSession("b");
		expect(useUi.getState().rightOpen).toBe(false);
		expect(useUi.getState().openRightTabs).toEqual([]);
		expect(useUi.getState().rightTab).toBeNull();
	});

	it("remembers open state and tabs independently per session", async () => {
		const { useUi } = await import("./ui");
		useUi.getState().selectSession("a");
		useUi.getState().setRightTab("git");
		useUi.getState().selectSession("b");
		useUi.getState().setRightTab("terminal");
		useUi.getState().toggleRight(); // collapse b
		useUi.getState().selectSession("a");
		expect(useUi.getState().openRightTabs).toEqual(["git"]);
		expect(useUi.getState().rightTab).toBe("git");
		expect(useUi.getState().rightOpen).toBe(true);
		useUi.getState().selectSession("b");
		expect(useUi.getState().openRightTabs).toEqual(["terminal"]);
		expect(useUi.getState().rightOpen).toBe(false);
	});

	it("restores the persisted active tab per session on the next launch", async () => {
		let m = await import("./ui");
		m.useUi.getState().selectSession("a");
		m.useUi.getState().setRightTab("git");
		m.useUi.getState().setRightTab("plan");
		m.useUi.getState().setRightTab("git");
		m.useUi.getState().selectSession("b");
		m.useUi.getState().setRightTab("terminal");
		vi.resetModules();
		m = await import("./ui");
		m.useUi.getState().selectSession("a");
		expect(m.useUi.getState().openRightTabs).toEqual(["git", "plan"]);
		expect(m.useUi.getState().rightOpen).toBe(true);
		expect(m.useUi.getState().rightTab).toBe("git");
		m.useUi.getState().selectSession("b");
		expect(m.useUi.getState().openRightTabs).toEqual(["terminal"]);
		expect(m.useUi.getState().rightTab).toBe("terminal");
	});

	it.each([undefined, "files", "sidechat", "ask", "unknown", null])(
		"falls back to the last open tab when stored active is %s",
		async (active) => {
			localStorage.setItem(
				"ompws:right-by-session",
				JSON.stringify({ "": { open: true, tabs: ["git", "terminal", "files"], active, at: Date.now() } }),
			);
			const { useUi } = await import("./ui");
			expect(useUi.getState().rightOpen).toBe(true);
			expect(useUi.getState().openRightTabs).toEqual(["git", "terminal"]);
			expect(useUi.getState().rightTab).toBe("terminal");
		},
	);

	it("restores no active tab when no persistent tabs remain", async () => {
		localStorage.setItem(
			"ompws:right-by-session",
			JSON.stringify({ "": { open: true, tabs: ["files", "sidechat", "ask"], active: "files", at: Date.now() } }),
		);
		const { useUi } = await import("./ui");
		expect(useUi.getState().openRightTabs).toEqual([]);
		expect(useUi.getState().rightTab).toBeNull();
	});

	it("keeps home and the most recently touched sessions within the 100-entry limit", async () => {
		const now = Date.now();
		const entries = Object.fromEntries(
			Array.from({ length: 99 }, (_, i) => [
				`session-${i}`,
				{ open: true, tabs: ["git"], active: "git", at: now - 100 + i },
			]),
		);
		localStorage.setItem(
			"ompws:right-by-session",
			JSON.stringify({ "": { open: true, tabs: ["terminal"], at: now - 1000 }, ...entries }),
		);
		const { useUi } = await import("./ui");
		useUi.getState().selectSession("session-0"); // Touch the oldest session before adding another.
		useUi.getState().setRightTab("plan");
		useUi.getState().selectSession("new-session");
		useUi.getState().setRightTab("explorer");
		const stored = JSON.parse(localStorage.getItem("ompws:right-by-session") ?? "{}");
		expect(Object.keys(stored)).toHaveLength(100);
		expect(stored[""]).toBeDefined();
		expect(stored["session-0"].active).toBe("plan");
		expect(stored["session-98"]).toBeDefined();
		expect(stored["session-1"]).toBeUndefined();
		expect(stored["session-2"]).toBeDefined();
		useUi.getState().selectSession("session-1");
		expect(useUi.getState().openRightTabs).toEqual([]);
		expect(useUi.getState().rightTab).toBeNull();
		expect(useUi.getState().rightOpen).toBe(false);
	});

	it("prunes deleted sessions from storage and memory while retaining home and other sessions", async () => {
		const at = Date.now();
		localStorage.setItem(
			"ompws:right-by-session",
			JSON.stringify({
				"": { open: true, tabs: ["git"], active: "git", at },
				deleted: { open: true, tabs: ["terminal"], active: "terminal", at },
				kept: { open: true, tabs: ["plan"], active: "plan", at },
			}),
		);
		const { useUi, pruneRightSessions } = await import("./ui");
		pruneRightSessions(["", "deleted", "deleted", "missing"]);
		const stored = JSON.parse(localStorage.getItem("ompws:right-by-session") ?? "{}");
		expect(Object.keys(stored)).toEqual(["", "kept"]);
		useUi.getState().selectSession("deleted");
		expect(useUi.getState().openRightTabs).toEqual([]);
		expect(useUi.getState().rightTab).toBeNull();
		expect(useUi.getState().rightOpen).toBe(false);
		useUi.getState().selectSession("kept");
		expect(useUi.getState().rightTab).toBe("plan");
		useUi.getState().selectSession(null);
		expect(useUi.getState().rightTab).toBe("git");
	});

	it("does not write storage when pruning only missing sessions or home", async () => {
		const { pruneRightSessions } = await import("./ui");
		const write = vi.spyOn(Storage.prototype, "setItem");
		try {
			pruneRightSessions(["", "missing"]);
			pruneRightSessions([]);
			expect(write).not.toHaveBeenCalled();
		} finally {
			write.mockRestore();
		}
	});

	it("the new-session placeholder hands its panel to the session it becomes", async () => {
		const { useUi } = await import("./ui");
		useUi.setState({ selectedSessionId: null, centerView: "session" });
		useUi.getState().setRightTab("git");
		useUi.getState().selectSession("fresh");
		expect(useUi.getState().openRightTabs).toEqual(["git"]);
		expect(useUi.getState().rightOpen).toBe(true);
		// The home view must not keep the placeholder's panel.
		useUi.getState().leaveSession();
		expect(useUi.getState().rightOpen).toBe(false);
		expect(useUi.getState().openRightTabs).toEqual([]);
	});

	it("drops the pre-per-session global keys", async () => {
		localStorage.setItem("ompws:right-open", "true");
		localStorage.setItem("ompws:right-tabs", JSON.stringify(["git"]));
		localStorage.setItem("ompws:right-by-mode", JSON.stringify({ code: { open: true, tabs: ["git"] } }));
		const { useUi } = await import("./ui");
		expect(useUi.getState().rightOpen).toBe(false);
		expect(useUi.getState().openRightTabs).toEqual([]);
		expect(localStorage.getItem("ompws:right-by-mode")).toBeNull();
	});

	it("forgets a session's panel state after 14 days, keeps it before", async () => {
		const day = 24 * 60 * 60 * 1000;
		const now = Date.now();
		localStorage.setItem(
			"ompws:right-by-session",
			JSON.stringify({
				old: { open: true, tabs: ["git"], at: now - 15 * day },
				recent: { open: true, tabs: ["terminal"], at: now - 13 * day },
			}),
		);
		const { useUi } = await import("./ui");
		useUi.getState().selectSession("old");
		expect(useUi.getState().openRightTabs).toEqual([]);
		expect(useUi.getState().rightOpen).toBe(false);
		useUi.getState().selectSession("recent");
		expect(useUi.getState().openRightTabs).toEqual(["terminal"]);
	});

	it("drops expired entries from storage on the next write", async () => {
		const day = 24 * 60 * 60 * 1000;
		vi.useFakeTimers();
		try {
			const { useUi } = await import("./ui");
			useUi.getState().selectSession("a");
			useUi.getState().setRightTab("git");
			useUi.getState().selectSession("b");
			vi.setSystemTime(Date.now() + 15 * day);
			useUi.getState().setRightTab("terminal");
			const stored = JSON.parse(localStorage.getItem("ompws:right-by-session") ?? "{}");
			expect(Object.keys(stored)).toEqual(["b"]);
		} finally {
			vi.useRealTimers();
		}
	});
});
