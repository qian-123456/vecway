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
import { parseLocalRows, serializeLocalRows, withLocalRows } from "./localRows";
import { withModelNotices } from "./modelChangeRows";
import { withRetryEpisodes } from "./retryEpisodes";
import { groupTurnBlocks } from "./turnGrouping";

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

	it("leaves live compaction to the composer without hiding handoff progress", () => {
		expect(withFlowNotices(items, [notice()])).toBe(items);
		expect(withFlowNotices(items, [notice({ kind: "handoff" })]).map((i) => i.id))
			.toEqual(["a", "flow-notice-1", "b"]);
	});

	it("splices the settled divider right after its anchor so later items append below", () => {
		const out = withFlowNotices(items, [notice({ status: "done" })]);
		expect(out.map((i) => i.id)).toEqual(["a", "flow-notice-1", "b"]);
		expect(isFlowItem(out[1])).toBe(true);
		expect(out[1].kind).toBe("compaction");
	});

	it("places restored rows by time, before later replies, without sorting real transcript items", () => {
		const before = item("u", "user", "2026-12-19T10:10:00Z");
		const after = item("a", "assistant", "2026-12-19T10:23:00Z");
		const start = Date.parse("2026-12-19T10:15:00Z");
		const done = notice({ anchorId: "gone", status: "done", startedAt: start, endedAt: start + 60_000 });
		const history = [before, after, item("late", "system", before.ts)];
		const visible = withFlowNotices(history, [
			notice({ id: 2, status: "done", anchorId: null, startedAt: start + 80_000 }),
			done, { ...done, id: 3 },
		]);
		expect(visible.map((it) => it.id)).toEqual(["u", "flow-notice-1", "flow-notice-2", "a", "late"]);
		expect(withFlowNotices([after], [done], { hasOlderHistory: true, hasNewerHistory: false })).toEqual([after]);
		expect(withFlowNotices([before], [done], { hasOlderHistory: false, hasNewerHistory: true })).toEqual([before]);
		expect(withFlowNotices([before, after], [{ ...done, anchorId: "a" }]).map((it) => it.id))
			.toEqual(["u", "flow-notice-1", "a"]);
	});

	it("keeps model, command, compaction and retry controls in event order before the next answer", () => {
		const base = notice().startedAt;
		const history = [item("a", "assistant"), item("reply", "assistant", "2026-10-18T03:10:00Z")];
		const models = withModelNotices(history, [{ id: 2, model: "p/new", ts: base - 500, anchorId: "gone" }]);
		const flows = withFlowNotices(models, [notice({ status: "done" })]);
		const retry = { id: "r", endedAt: base + 2_000, notices: [] };
		const retries = withRetryEpisodes(flows, [{ ...retry, id: "s", endedAt: base + 3_000 }, retry, retry]);
		const rows = withLocalRows(retries, [], [{ id: 3, ts: base + 1_000, anchorId: "a", text: "ok", kind: "app" }]);
		expect(groupTurnBlocks(rows).map((b) => b.id)).toEqual([
			"turn-a", "protocol-model-notice-2", "protocol-flow-notice-1", "protocol-local-output-3",
			"protocol-retry-episode-r", "protocol-retry-episode-s", "turn-reply",
		]);
	});

	it("matches the nearest settlement instead of stealing a preceding compaction inside clock skew", () => {
		const first = item("old", "compaction", "2026-10-18T03:00:08Z");
		const second = item("new", "compaction", "2026-10-18T03:00:18Z");
		const done = notice({ status: "done", endedAt: notice().startedAt + 8_000, instructions: "keep this" });
		const visible = withFlowNotices([items[0], first, second], [done]);
		expect(flowMetaOf(visible[1])).toBeUndefined();
		expect(flowMetaOf(visible[2])?.instructions).toBe("keep this");
	});

	it("does not give unrelated later compactions or handoffs another operation's metadata", () => {
		const later = item("later", "compaction", "2026-10-18T03:10:00Z");
		const done = notice({ status: "done", endedAt: notice().startedAt + 10_000, instructions: "first" });
		const visible = withFlowNotices([items[0], later], [done, { ...done, id: 2, kind: "handoff" }]);
		expect(visible.map((it) => it.id)).toEqual(["a", "flow-notice-1", "flow-notice-2", "later"]);
		expect(flowMetaOf(visible[3])).toBeUndefined();
	});

	it.each(["已取消", "上下文压缩已取消", "Cancelled", "Context compaction cancelled"])(
		"removes legacy cancellations (%s) on reopen without swallowing genuine failures", (detail) => {
			const failed = notice({ status: "error", detail });
			expect(serializeLocalRows([], [], [failed])).toEqual([]);
			expect(parseLocalRows([{ t: "flow", ...failed }])).toEqual([]);
			expect(withFlowNotices(items, [failed])).toBe(items);
			expect(parseLocalRows([{ t: "flow", ...failed, detail: "cancelled connection: HTTP 500" }]))
				.toMatchObject([{ status: "error" }]);
		},
	);

	it("yields to the persisted compaction entry of the same event, keeps errors, and preserves instructions/metadata", () => {
		const persisted = [...items, item("c", "compaction", "2026-10-18T03:00:20.000Z")];
		expect(withFlowNotices(persisted, [notice({ status: "done" })])).toBe(persisted);
		expect(withFlowNotices(persisted, [notice({ status: "error" })])).toHaveLength(4);
		// An older compaction entry does not hide a newer notice.
		const old = [...items, item("o", "compaction", "2026-10-18T02:00:00.000Z")];
		expect(withFlowNotices(old, [notice({ status: "done" })])).toHaveLength(4);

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
