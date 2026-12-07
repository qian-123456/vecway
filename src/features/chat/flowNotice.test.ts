import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "../../lib/contracts";
import type { FlowNotice } from "../../stores/live";
import {
	flowMetaOf,
	flowNoticeText,
	isFlowItem,
	persistedCompactionText,
	withFlowNotices,
} from "./flowNotice";
import { parseLocalRows, serializeLocalRows } from "./localRows";

const item = (id: string, kind: TranscriptItem["kind"], ts = "2026-10-18T03:00:00.000Z"): TranscriptItem => ({
	id,
	parentId: null,
	ts,
	kind,
	text: null,
	thinking: null,
	toolCalls: [],
	toolResult: null,
	usage: null,
	model: null,
	stopReason: null,
	hidden: false,
});

const notice = (over: Partial<FlowNotice> = {}): FlowNotice => ({
	id: 1,
	kind: "compaction",
	status: "running",
	startedAt: Date.parse("2026-10-18T03:00:10.000Z"),
	anchorId: "a",
	...over,
});

describe("flowNoticeText", () => {
	it("running / done with tokens / error / timedOut / handoff", () => {
		expect(flowNoticeText(notice())).toBe("正在压缩上下文");
		expect(flowNoticeText(notice({ tokensBefore: 195_000 }))).toBe("正在压缩上下文 · 195.0k tok");
		const done = flowNoticeText(
			notice({ status: "done", endedAt: Date.now(), tokensBefore: 200_000, tokensAfter: 40_000 }),
		);
		expect(done).toMatch(/^已压缩 · \d{2}:\d{2} · 200\.0k tok → 40\.0k tok$/);
		expect(flowNoticeText(notice({ status: "error", detail: "boom" }))).toBe("压缩失败：boom");
		expect(flowNoticeText(notice({ status: "error", timedOut: true, detail: "waited 15m" }))).toBe(
			"压缩超时：waited 15m",
		);
		expect(flowNoticeText(notice({ kind: "handoff" }))).toBe("正在生成交接文档");
		expect(flowNoticeText(notice({ kind: "handoff", status: "done", endedAt: Date.now() }))).toMatch(
			/^已交接 · \d{2}:\d{2}$/,
		);
	});

	it("persisted compaction items show their time and any attached token delta", () => {
		expect(persistedCompactionText(item("c", "compaction"))).toMatch(/^已压缩 · \d{2}:\d{2}$/);
		expect(persistedCompactionText(item("c", "compaction", "garbage"))).toBe("已压缩");
		const enriched = withFlowNotices(
			[item("c", "compaction", "2026-10-18T03:00:20.000Z")],
			[
				notice({
					status: "done",
					tokensBefore: 195_000,
					tokensAfter: 28_000,
					instructions: "保留接口契约",
				}),
			],
		);
		expect(persistedCompactionText(enriched[0])).toMatch(
			/^已压缩 · \d{2}:\d{2} · 195\.0k tok → 28\.0k tok$/,
		);
	});
});

describe("withFlowNotices", () => {
	const items = [item("a", "assistant"), item("b", "user")];

	it("splices the divider right after its anchor so later items append below", () => {
		const out = withFlowNotices(items, [notice()]);
		expect(out.map((i) => i.id)).toEqual(["a", "flow-notice-1", "b"]);
		expect(isFlowItem(out[1])).toBe(true);
		expect(out[1].kind).toBe("compaction");
	});

	it("head anchor and unknown anchor", () => {
		expect(withFlowNotices(items, [notice({ anchorId: null })]).map((i) => i.id)).toEqual([
			"flow-notice-1",
			"a",
			"b",
		]);
		expect(withFlowNotices(items, [notice({ anchorId: "gone" })]).map((i) => i.id)).toEqual([
			"a",
			"b",
			"flow-notice-1",
		]);
	});

	it("yields to the persisted compaction entry of the same event, keeps errors, and preserves instructions/metadata", () => {
		const persisted = [...items, item("c", "compaction", "2026-10-18T03:00:20.000Z")];
		expect(withFlowNotices(persisted, [notice({ status: "done" })])).toBe(persisted);
		expect(withFlowNotices(persisted, [notice({ status: "error" })])).toHaveLength(4);
		// An older compaction entry does not hide a newer notice.
		const old = [...items, item("o", "compaction", "2026-10-18T02:00:00.000Z")];
		expect(withFlowNotices(old, [notice()])).toHaveLength(4);

		// Custom instructions & metadata survive onto the persisted compaction item.
		const withMeta = withFlowNotices(persisted, [
			notice({
				status: "done",
				instructions: "重点保留最近三次修改",
				modelLabel: "Claude Sonnet",
				tokensBefore: 195_000,
				tokensAfter: 28_000,
				elapsedMs: 14_200,
			}),
		]);
		expect(withMeta).toHaveLength(3);
		expect(isFlowItem(withMeta[2])).toBe(false);
		expect(flowMetaOf(withMeta[2])).toMatchObject({
			instructions: "重点保留最近三次修改",
			modelLabel: "Claude Sonnet",
			tokensBefore: 195_000,
			tokensAfter: 28_000,
			elapsedMs: 14_200,
		});
	});

	it("matches multiple compactions to their corresponding persisted items in order", () => {
		const c1 = item("c1", "compaction", "2026-10-18T03:00:20.000Z");
		const c2 = item("c2", "compaction", "2026-10-18T03:05:20.000Z");
		const n1 = notice({
			id: 1,
			status: "done",
			startedAt: Date.parse("2026-10-18T03:00:10.000Z"),
			instructions: "第一轮指令",
		});
		const n2 = notice({
			id: 2,
			status: "done",
			startedAt: Date.parse("2026-10-18T03:05:10.000Z"),
			instructions: "第二轮指令",
		});
		const out = withFlowNotices([item("a", "assistant"), c1, item("b", "user"), c2], [n1, n2]);
		expect(out).toHaveLength(4);
		expect(flowMetaOf(out[1])?.instructions).toBe("第一轮指令");
		expect(flowMetaOf(out[3])?.instructions).toBe("第二轮指令");
	});

	it("persists and parses compaction metadata across restarts via localRows", () => {
		const doneNotice = notice({
			id: 10,
			status: "done",
			endedAt: Date.parse("2026-10-18T03:00:25.000Z"),
			tokensBefore: 195_000,
			tokensAfter: 28_000,
			instructions: "保留架构决策",
			modelLabel: "Claude Sonnet 4",
			elapsedMs: 15_000,
		});
		const timeoutNotice = notice({
			id: 11,
			status: "error",
			endedAt: Date.parse("2026-10-18T03:15:10.000Z"),
			tokensBefore: 210_000,
			detail: "上下文压缩超时",
			instructions: "保留报错上下文",
			modelLabel: "Claude Opus",
			elapsedMs: 900_000,
			timedOut: true,
		});
		const serialized = serializeLocalRows([], [], [doneNotice, timeoutNotice]);
		const parsed = parseLocalRows(JSON.parse(JSON.stringify(serialized)));
		expect(parsed).toEqual(serialized);
		expect(parsed[0]).toMatchObject({
			t: "flow",
			status: "done",
			instructions: "保留架构决策",
			modelLabel: "Claude Sonnet 4",
			elapsedMs: 15_000,
		});
		expect(parsed[1]).toMatchObject({
			t: "flow",
			status: "error",
			instructions: "保留报错上下文",
			modelLabel: "Claude Opus",
			elapsedMs: 900_000,
			timedOut: true,
		});
	});
});
