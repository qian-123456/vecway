import { beforeEach, describe, expect, it } from "vitest";
import type { BacklogItem } from "../../lib/contracts";
import { useComposer } from "../../stores/composer";
import { transferDraft } from "../sessions/draftSession";
import { fillIdeasIntoComposer } from "./fillComposer";

const item = (id: string, text: string): BacklogItem => ({
	id, text, kind: "idea", status: "inbox", refs: [], deletedAt: null,
	targetSessionId: null, projectDir: null, createdAt: "", updatedAt: "",
});

const associations = (sessionId: string) => {
	const { draftIdeas, drafts } = useComposer.getState();
	return (draftIdeas[sessionId] ?? []).map(({ id, start, end }) => [id, drafts[sessionId].slice(start, end)]);
};

describe("fillIdeasIntoComposer", () => {
	beforeEach(() => {
		useComposer.setState({ drafts: {}, draftIdeas: {}, images: {}, files: {}, annotations: {} });
	});

	it("associates only the inserted copy and does not change the idea's status", () => {
		const idea = item("one", "相同内容");
		const composer = useComposer.getState();
		composer.setDraft("current", idea.text);
		fillIdeasIntoComposer("current", [idea]);
		expect(useComposer.getState().drafts.current).toBe("相同内容\n相同内容");
		expect(associations("current")).toEqual([["one", "相同内容"]]);
		expect(idea.status).toBe("inbox");
		composer.setDraft("current", idea.text);
		expect(associations("current")).toEqual([]);
	});

	it("retains distinct batch identities through draft edits and session handoff", () => {
		const composer = useComposer.getState();
		fillIdeasIntoComposer("draft", [item("one", "第一件事\n原说明"), item("two", "第二件事")]);
		const text = useComposer.getState().drafts.draft;
		composer.setDraft("draft", `补充：\n${text}`);
		composer.setDraft("draft", useComposer.getState().drafts.draft.replace("原说明", "新说明"));
		transferDraft("draft", "materialized");
		expect(associations("draft")).toEqual([]);
		expect(associations("materialized")).toEqual([["one", "第一件事\n   新说明"], ["two", "第二件事"]]);
		composer.setDraft("materialized", useComposer.getState().drafts.materialized.replace("第二件事", ""));
		expect(associations("materialized")).toEqual([["one", "第一件事\n   新说明"]]);
	});

	it("does not attach a restored or unrelated idea implicitly", () => {
		fillIdeasIntoComposer("current", [{ ...item("closed", "已关闭"), status: "closed" }]);
		useComposer.getState().setDraft("other", "已关闭");
		expect(associations("current")).toEqual([]);
		expect(associations("other")).toEqual([]);
	});
});
