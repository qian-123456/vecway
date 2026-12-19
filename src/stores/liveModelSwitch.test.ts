import { beforeEach, describe, expect, it } from "vitest";
import type { TranscriptItem } from "../lib/contracts";
import { withModelNotices } from "../features/chat/modelChangeRows";
import { useLive } from "./live";

const SID = "s1";
const frame = (f: Record<string, unknown>) => useLive.getState().reduceFrame({ sessionId: SID, frame: f });
const live = () => useLive.getState().sessions[SID];
const state = (model: unknown, extra: Record<string, unknown> = {}) =>
	frame({ type: "response", command: "get_state", success: true, data: { model, isStreaming: false, ...extra } });

const item = (id: string, kind: TranscriptItem["kind"], extra: Partial<TranscriptItem> = {}) =>
	({
		id,
		parentId: null,
		ts: "2026-10-29T10:00:00.000Z",
		kind,
		text: null,
		thinking: null,
		toolCalls: [],
		toolResult: null,
		usage: null,
		model: null,
		stopReason: null,
		hidden: false,
		...extra,
	}) as TranscriptItem;

beforeEach(() => {
	useLive.setState({ sessions: {} });
});

describe("model switch notice", () => {
	const seed = () => {
		useLive.getState().setItems(SID, [item("u1", "user"), item("a1", "assistant")], 10);
		state({ provider: "p", id: "m1" });
	};

	it("payload-less model_changed + new get_state yields exactly one notice", () => {
		seed();
		frame({ type: "model_changed" });
		expect(live().modelNotices ?? []).toHaveLength(0);
		state({ provider: "p", id: "m2" });
		expect(live().modelNotices).toMatchObject([{ model: "p/m2", anchorId: "a1" }]);
		// The same state reported again (e.g. after turn_end) adds nothing.
		state({ provider: "p", id: "m2" });
		expect(live().modelNotices).toHaveLength(1);
	});

	it("a no-op get_state (same model) adds no notice", () => {
		seed();
		frame({ type: "model_changed" });
		state({ provider: "p", id: "m1" });
		expect(live().modelNotices ?? []).toHaveLength(0);
	});

	it("the first snapshot of a session and an empty session never notice", () => {
		state({ provider: "p", id: "m1" });
		state({ provider: "p", id: "m2" });
		expect(live().modelNotices ?? []).toHaveLength(0);
	});

	it("a successful set_model notices once; the following get_state does not repeat it", () => {
		seed();
		frame({ type: "response", command: "set_model", success: true, data: { provider: "p", id: "m3" } });
		expect(live().modelNotices).toHaveLength(1);
		state({ provider: "p", id: "m3" });
		expect(live().modelNotices).toHaveLength(1);
		expect(live().state?.model).toEqual({ provider: "p", id: "m3" });
	});

	it("replaces the model on a blank session without reusing the previous capacity", () => {
		state({ provider: "p", id: "small", contextWindow: 128_000 }, { contextUsage: { tokens: 89_700, contextWindow: 128_000, percent: 70.1 } });
		const chosen = { provider: "p", id: "large", contextWindow: 4_000_000 };
		frame({ type: "response", command: "set_model", success: true, data: chosen });
		expect(live().state?.model).toEqual(chosen);
		expect(live().state?.contextUsage).toEqual({ tokens: 89_700 });
		state(chosen, { contextUsage: { tokens: 90_000, contextWindow: 4_000_000, percent: 2.25 } });
		expect(live().state?.contextUsage).toEqual({ tokens: 90_000, contextWindow: 4_000_000, percent: 2.25 });
	});

	it("drops the previous capacity on an unsolicited model update", () => {
		state({ provider: "p", id: "small", contextWindow: 128_000 }, { contextUsage: { tokens: 30_000, contextWindow: 128_000, percent: 23.4 } });
		frame({ type: "config_update", model: { provider: "p", id: "different" } });
		expect(live().state?.contextUsage).toEqual({ tokens: 30_000 });
	});

	it("a failed set_model changes nothing", () => {
		seed();
		frame({ type: "response", command: "set_model", success: false, error: "Model not found" });
		expect(live().modelNotices ?? []).toHaveLength(0);
	});

	it("notices mid-turn too (applies from the next request)", () => {
		seed();
		state({ provider: "p", id: "m2" }, { isStreaming: true });
		expect(live().modelNotices).toHaveLength(1);
	});
});

describe("withModelNotices", () => {
	const items = [item("u1", "user"), item("a1", "assistant"), item("u2", "user")];
	const notice = { id: 1, model: "p/m2", anchorId: "a1", ts: Date.parse("2026-10-29T10:00:05.000Z") };

	it("splices a model_change divider right after its anchor", () => {
		const out = withModelNotices(items, [notice]);
		expect(out.map((i) => i.id)).toEqual(["u1", "a1", "model-notice-1", "u2"]);
		expect(out[2]).toMatchObject({ kind: "model_change", model: "p/m2" });
	});

	it("finds a persisted model change even when its anchor is gone and a reply already arrived", () => {
		const persisted = [
			item("m", "model_change", { model: "p/m2", ts: "2026-10-29T10:00:04.000Z" }),
			item("reply", "assistant", { ts: "2026-10-29T10:00:04.500Z" }),
			item("later", "user", { ts: "2026-10-29T10:01:00.000Z" }),
		];
		expect(withModelNotices(persisted, [{ ...notice, anchorId: "gone" }])).toBe(persisted);
	});

	it("is replaced by the persisted model_change for the same model", () => {
		const persisted = [...items, item("m", "model_change", { model: "p/m2" })];
		expect(withModelNotices(persisted, [notice])).toBe(persisted);
	});

	it.each([false, true])("renders one divider when history reaches the model switch before confirmation (reply=%s)", (withReply) => {
		state({ provider: "p", id: "m1" });
		const divider = item("m", "model_change", { model: "p/m2" });
		const reply = item("a2", "assistant", { model: "p/m2", text: "Reply after the switch" });
		const persisted = [...items, divider, ...(withReply ? [reply] : [])];
		useLive.getState().setItems(SID, persisted, persisted.length);
		state({ provider: "p", id: "m2" });
		const visible = withModelNotices(persisted, live().modelNotices);
		expect(visible.map((it) => it.id)).toEqual(withReply ? ["u1", "a1", "u2", "m", "a2"] : ["u1", "a1", "u2", "m"]);
	});

	it("still shows a switch back to the last persisted model", () => {
		state({ provider: "p", id: "m1" });
		const persisted = [...items, item("m", "model_change", { model: "p/m1" })];
		useLive.getState().setItems(SID, persisted, persisted.length);
		state({ provider: "p", id: "m2" });
		state({ provider: "p", id: "m1" });
		const visible = withModelNotices(persisted, live().modelNotices);
		expect(visible.filter((it) => it.kind === "model_change").map((it) => it.model)).toEqual(["p/m1", "p/m2", "p/m1"]);
	});

	it("a persisted entry for another model does not hide the notice", () => {
		const persisted = [...items, item("m", "model_change", { model: "p/other" })];
		expect(withModelNotices(persisted, [notice])).toHaveLength(5);
	});

	it("an older persisted entry before the anchor does not hide it", () => {
		const persisted = [item("m", "model_change", { model: "p/m2" }), ...items];
		expect(withModelNotices(persisted, [notice])).toHaveLength(5);
	});
});
