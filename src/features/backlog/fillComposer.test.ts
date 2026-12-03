import { beforeEach, describe, expect, it } from "vitest";
import type { BacklogItem } from "../../lib/contracts";
import { useComposer } from "../../stores/composer";
import { transferDraft } from "../sessions/draftSession";
import { fillIdeasIntoComposer } from "./fillComposer";

const item = (id: string, text: string): BacklogItem => ({
	id, text, kind: "idea", status: "inbox", refs: [], deletedAt: null,
	targetSessionId: null, projectDir: null, createdAt: "", updatedAt: "",
});

describe("fillIdeasIntoComposer", () => {
	beforeEach(() => {
		useComposer.setState({
			drafts: {},
			draftIdeas: {},
			attachedIdeas: {},
			images: {},
			files: {},
			annotations: {},
			collapsed: {},
			focusNonce: {},
		});
	});

	it("attaches a discrete copy without overwriting draft text or changing the idea's status", () => {
		const idea = item("one", "相同内容");
		const composer = useComposer.getState();
		composer.setDraft("current", idea.text);
		fillIdeasIntoComposer("current", [idea]);
		expect(useComposer.getState().drafts.current).toBe("相同内容");
		expect(useComposer.getState().attachedIdeas.current).toEqual([
			{ id: "one", kind: "idea", text: "相同内容", images: [] },
		]);
		expect(useComposer.getState().focusNonce.current).toBeGreaterThan(0);
		expect(idea.status).toBe("inbox");
		composer.setDraft("current", "补充说明");
		expect(useComposer.getState().attachedIdeas.current).toHaveLength(1);
		composer.removeAttachedIdea("current", "one");
		expect(useComposer.getState().attachedIdeas.current ?? []).toEqual([]);
	});

	it("retains distinct batch identities through inline edits, dedupe, and session handoff", () => {
		const composer = useComposer.getState();
		fillIdeasIntoComposer("draft", [item("one", "第一件事\n原说明"), item("two", "第二件事")]);
		composer.updateAttachedIdea("draft", "one", { text: "完全重写的新说明", images: [] });
		// Re-attaching the same id must preserve the already-edited copy.
		fillIdeasIntoComposer("draft", [item("one", "第一件事\n原说明")]);
		transferDraft("draft", "materialized");
		expect(useComposer.getState().attachedIdeas.draft ?? []).toEqual([]);
		expect(useComposer.getState().attachedIdeas.materialized).toEqual([
			{ id: "one", kind: "idea", text: "完全重写的新说明", images: [] },
			{ id: "two", kind: "idea", text: "第二件事", images: [] },
		]);
		composer.removeAttachedIdea("materialized", "two");
		expect(useComposer.getState().attachedIdeas.materialized).toEqual([
			{ id: "one", kind: "idea", text: "完全重写的新说明", images: [] },
		]);
	});

	it("converts inline and legacy ref images into discrete item tokens without mutating composer images", () => {
		fillIdeasIntoComposer("current", [
			{
				...item("img", "看图 [图片: /a.png]"),
				refs: [{ kind: "image", path: "/b.png", sessionId: null, text: null, lines: null }],
			},
		]);
		expect(useComposer.getState().attachedIdeas.current).toEqual([
			{ id: "img", kind: "idea", text: "看图 🖼️ #1 🖼️ #2", images: ["/a.png", "/b.png"] },
		]);
		expect(useComposer.getState().images.current).toBeUndefined();
	});

	it("does not attach closed or trashed ideas implicitly", () => {
		fillIdeasIntoComposer("current", [
			{ ...item("closed", "已关闭"), status: "closed" },
			{ ...item("trashed", "废纸篓"), deletedAt: "2026-01-01T00:00:00Z" },
		]);
		useComposer.getState().setDraft("other", "已关闭");
		expect(useComposer.getState().attachedIdeas.current ?? []).toEqual([]);
		expect(useComposer.getState().attachedIdeas.other ?? []).toEqual([]);
	});
});
