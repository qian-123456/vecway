// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { forkDraftId } from "../features/sessions/forkDraftKey";
import type { ComposerState } from "./composer";

// Reset module initialization to exercise the storage read that a new WebView performs.
async function coldComposerStore() {
	vi.resetModules();
	return (await import("./composer")).useComposer;
}

async function coldComposer() {
	return (await coldComposerStore()).getState();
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

	it("releases recovered content from the startup snapshot after clearing and pruning", async () => {
		const fresh = await coldComposerStore();
		const snapshotBytes = (state: ComposerState) =>
			new TextEncoder().encode(JSON.stringify(state)).length;
		const emptyBytes = snapshotBytes(fresh.getInitialState());
		const syntheticText = "Synthetic text\n".repeat(4096);
		const ideaRange = { id: "range-1", start: 0, end: 9 };
		const attached = { id: "attached-1", kind: "idea" as const, text: "Idea notes", images: ["/example/idea.png"], files: ["/example/idea.md"] };
		const fork = forkDraftId("deleted", "answer");
		const seed = fresh.getState();
		seed.setDraft("sent", syntheticText, [ideaRange]);
		seed.addAnnotation("sent", { source: "message", text: "Recovered quote" });
		seed.setImages("sent", [{ id: "cimg-100", path: "/example/image.png" }]);
		seed.setFiles("sent", [{ id: "cfile-500", path: "/example/notes.md" }]);
		seed.addAttachedIdeas("sent", [attached]);
		seed.setDraft(fork, "Unsent fork");
		seed.setSideChatDraft("deleted", "Unsent follow-up");
		seed.addAnnotation("sidechat:deleted", { source: "diff", text: "Auxiliary quote" });
		seed.setDraft("keep", "Unrelated draft");
		seed.pushHistory("Previous prompt");

		const write = vi.spyOn(Storage.prototype, "setItem");
		const remove = vi.spyOn(Storage.prototype, "removeItem");
		let reopened;
		try {
			reopened = await coldComposerStore();
			expect(write).not.toHaveBeenCalled();
			expect(remove).not.toHaveBeenCalled();
		} finally {
			write.mockRestore();
			remove.mockRestore();
		}
		const recovered = reopened.getState();
		expect(recovered).toMatchObject({
			drafts: { sent: syntheticText, [fork]: "Unsent fork", keep: "Unrelated draft" },
			draftIdeas: { sent: [ideaRange] },
			sideChatDrafts: { deleted: "Unsent follow-up" },
			annotations: {
				sent: [{ text: "Recovered quote" }],
				"sidechat:deleted": [{ text: "Auxiliary quote" }],
			},
			images: { sent: [{ id: "cimg-100", path: "/example/image.png" }] },
			files: { sent: [{ id: "cfile-500", path: "/example/notes.md" }] },
			attachedIdeas: { sent: [attached] },
			history: ["Previous prompt"],
		});
		expect(recovered.addImage("sent", "/example/new.png").id).toBe("cimg-501");
		recovered.clearSession("sent");
		recovered.pruneSessions(["deleted"]);
		recovered.clearHistory();
		for (const cleared of [reopened.getState(), await coldComposer()]) {
			expect(cleared.drafts).toEqual({ keep: "Unrelated draft" });
			for (const map of [cleared.draftIdeas, cleared.sideChatDrafts, cleared.annotations, cleared.images, cleared.files, cleared.attachedIdeas]) {
				expect(map).toEqual({});
			}
			expect(cleared.history).toEqual([]);
		}
		expect(snapshotBytes(reopened.getInitialState()), "serialized startup snapshot after clearing (UTF-8 bytes)").toBe(emptyBytes);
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