// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

// Reset module initialization to exercise the storage read that a new WebView performs.
async function coldComposer() {
	vi.resetModules();
	return (await import("./composer")).useComposer.getState();
}

beforeEach(() => localStorage.clear());

describe("desktop draft recovery", () => {
	it("reopens the latest main and auxiliary text without waiting or an unload event", async () => {
		const composer = await coldComposer();
		vi.useFakeTimers();
		try {
			composer.setDraft("chat-a", "Do not change this project");
			composer.setDraft("chat-b", "  Keep this\n  indentation", [{ id: "idea-1", start: 2, end: 11 }]);
			composer.setSideChatDraft("new:aux", "Unsaved follow-up");
			const reopened = await coldComposer();
			expect(reopened.drafts["chat-a"]).toBe("Do not change this project");
			expect(reopened.drafts["chat-b"]).toBe("  Keep this\n  indentation");
			expect(reopened.draftIdeas["chat-b"]).toEqual([{ id: "idea-1", start: 2, end: 11 }]);
			expect(reopened.sideChatDrafts["new:aux"]).toBe("Unsaved follow-up");
		} finally {
			vi.useRealTimers();
		}
	});

	it("restores unsent quotes, including without any typed text", async () => {
		const composer = await coldComposer();
		composer.addAnnotation("board", { source: "message", text: "Original quote", comment: "Follow up" });
		composer.addAnnotation("sidechat:board", { source: "diff", text: "Review this", file: "/repo/a.ts" });
		const reopened = await coldComposer();
		expect(reopened.annotations.board?.[0]).toMatchObject({ text: "Original quote", comment: "Follow up" });
		expect(reopened.annotations["sidechat:board"]?.[0]).toMatchObject({ text: "Review this", file: "/repo/a.ts" });
		reopened.addAnnotation("board", { source: "terminal", text: "New quote" });
		const again = await coldComposer();
		const [original, added] = again.annotations.board;
		expect(added.id).not.toBe(original.id);
	});

	it("restores attached idea file paths rather than only text and image paths", async () => {
		(await coldComposer()).addAttachedIdeas("chat", [{ id: "idea-1", kind: "idea", text: "See notes", images: [], files: ["/repo/notes.md"] }]);
		expect((await coldComposer()).attachedIdeas.chat?.[0]?.files).toEqual(["/repo/notes.md"]);
	});

	it("restores drafts from existing installs without resurrecting cleared or deleted content", async () => {
		localStorage.setItem("omp_composer_drafts", JSON.stringify({ keep: "Old draft", clear: "Sent", gone: "Deleted" }));
		localStorage.setItem("omp_sidechat_drafts", JSON.stringify({ "new:aux": "Cleared auxiliary draft" }));
		const composer = await coldComposer();
		expect(composer.drafts.keep).toBe("Old draft");
		expect(composer.sideChatDrafts["new:aux"]).toBe("Cleared auxiliary draft");
		composer.setDraft("clear", "");
		composer.clearSideChatDraft("new:aux");
		composer.addAnnotation("gone", { source: "message", text: "Deleted quote" });
		composer.pruneSessions(["gone"]);
		const reopened = await coldComposer();
		expect(reopened.drafts.keep).toBe("Old draft");
		expect(reopened.drafts.clear).toBeUndefined();
		expect(reopened.sideChatDrafts["new:aux"]).toBeUndefined();
		expect(reopened.drafts.gone).toBeUndefined();
		expect(reopened.annotations.gone).toBeUndefined();
	});
});