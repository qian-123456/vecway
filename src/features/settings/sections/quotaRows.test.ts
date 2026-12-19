import { describe, expect, it } from "vitest";
import type { OmpUsageLimit, OmpUsageProviderReport } from "../../../lib/contracts";
import { buildQuotaRows } from "./quotaRows";

const H = 3_600_000;
const NOW = 1_000_000;

function pct(id: string, label: string, windowId: string, used: number, resetsAt: number, shared?: string): OmpUsageLimit {
	return {
		id,
		label,
		scope: { windowId, ...(shared ? { sharedGroup: shared, shared: true } : {}) },
		window: { id: windowId, label: windowId, durationMs: 0, resetsAt },
		amount: { unit: "percent", used, limit: 100, usedFraction: used / 100 },
	};
}

const report = (provider: string, limits: OmpUsageLimit[]): OmpUsageProviderReport => ({
	provider,
	fetchedAt: NOW,
	limits,
});

describe("buildQuotaRows", () => {
	it("keeps Gemini and Claude & GPT as separate rows and disambiguates repeated labels by window", () => {
		const acct = (used: number, reset: number) =>
			report("google-antigravity", [
				pct("ag:gemini-weekly", "Gemini", "weekly", used, NOW + 100 * H),
				pct("ag:gemini-5h", "Gemini", "5h", used, NOW + reset),
				pct("ag:anthropic:3p-5h", "Claude & GPT (shared)", "5h", 0, NOW + reset, "3p-5h:5h"),
				pct("ag:openai:3p-5h", "Claude & GPT (shared)", "5h", 0, NOW + reset, "3p-5h:5h"),
			]);
		const rows = buildQuotaRows([acct(10, 4 * H), acct(30, 2 * H)], NOW);
		expect(rows.map((r) => r.label)).toEqual([
			"Gemini · 5 小时滚动限额",
			"Claude & GPT（共享）",
			"Gemini · 7 天周期限额",
		]);
		expect(rows[0]).toMatchObject({
			usedPct: 20,
			statusText: "已用 20.0%",
			caption: "最早 2 小时后重置 · 2 个账号平均",
		});
		expect(rows[1]).toMatchObject({
			usedPct: 0,
			statusText: "已用 0.0%",
			caption: "最早 2 小时后重置 · 2 个账号平均",
		});
	});

	it("sorts Free and Plus by period without aggregating unlike plan entitlements", () => {
		const free = report("openai-codex", [pct("openai-codex:primary", "30 Days", "30d", 100, NOW + 48 * H)]);
		const plus = (shortUsed: number, shortReset: number, weekReset: number) =>
			report("openai-codex", [
				pct("openai-codex:secondary", "7 Days", "7d", 100, weekReset),
				pct("openai-codex:primary", "5 Hours", "5h", shortUsed, shortReset),
			]);
		const rows = buildQuotaRows([free, plus(20, NOW - H, NOW + 96 * H), plus(60, NOW + 2 * H, NOW + 72 * H)], NOW);
		expect(rows).toMatchObject([
			{ label: "5 小时", usedPct: 40, statusText: "已用 40.0%", caption: "最早 2 小时后重置 · 2 个账号平均", tone: "neutral" },
			{ label: "7 天", usedPct: 100, statusText: "已用 100.0%", caption: "最早 3 天后重置 · 2 个账号平均", tone: "amber" },
			{ label: "30 天", usedPct: 100, statusText: "已用 100.0% · 已耗尽", caption: "2 天后恢复 · 账号 1", tone: "rose" },
		]);
	});

	it("uses an arbitrary reported duration across Codex slots without merging other meters", () => {
		const meter = (name: string, slot: string, hours: number, used: number): OmpUsageLimit => ({
			...pct(`openai-codex:${name}${slot}`, name ? "Spark" : `${hours} Hours`, slot, used, NOW + H),
			window: { id: slot, label: slot, durationMs: hours * H, resetsAt: NOW + H },
		});
		const rows = buildQuotaRows([
			report("openai-codex", [meter("", "primary", 15, 60), meter("spark:", "primary", 15, 80)]),
			report("openai-codex", [meter("", "primary", 2, 20), meter("", "secondary", 15, 20)]),
		], NOW);
		expect(rows.map(({ label, usedPct }) => [label, usedPct])).toEqual([["2 小时", 20], ["15 小时", 40], ["Spark", 80]]);
	});

	it("keeps the average in warning colors unless all accounts report exhaustion", () => {
		const account = (used: number, status: string) => report("openai-codex", [
			{ ...pct("openai-codex:primary", "5 Hours", "5h", used, NOW + H), status },
		]);
		expect(buildQuotaRows([account(100, "exhausted"), account(100, "warning")], NOW)[0])
			.toMatchObject({ usedPct: 100, statusText: "已用 100.0%", caption: "1 小时后重置 · 2 个账号平均", tone: "amber" });
		expect(buildQuotaRows([account(100, "exhausted"), account(98, "exhausted")], NOW)[0])
			.toMatchObject({ usedPct: 99, statusText: "已用 99.0% · 均已耗尽", caption: "1 小时后恢复 · 2 个账号平均", tone: "rose" });
	});

	it("averages known percentages per window, including true zero but not missing values", () => {
		const reports = [0, 10, 18, 30, 50, 98].map((used) => report("provider", [
			pct("short", "5 Hours", "5h", used, NOW + H),
			pct("long", "7 Days", "7d", used + 1, NOW + 48 * H),
		]));
		reports.push(report("provider", [
			{ ...pct("short", "5 Hours", "5h", 0, NOW + H), amount: { unit: "percent" } },
			{ ...pct("long", "7 Days", "7d", 0, NOW + 48 * H), amount: { unit: "percent", usedFraction: Infinity } },
		]));
		const [short, long] = buildQuotaRows(reports, NOW, [{ provider: "provider", type: "oauth" }]);
		expect(short.usedPct).toBeCloseTo(206 / 6);
		expect(long.usedPct).toBeCloseTo(212 / 6);
		expect(short).toMatchObject({
			statusText: "已用 34.33%",
			caption: "最早 1 小时后重置 · 6 个账号平均",
		});
		expect(long).toMatchObject({
			statusText: "已用 35.33%",
			caption: "最早 2 天后重置 · 6 个账号平均",
		});
	});

	it("averages Codex accounts without assuming they share a quota", () => {
		const codex = (used: number) => {
			const limit = pct("openai-codex:primary", "5 Hours", "5h", used, NOW + H);
			return report("openai-codex", [{ ...limit, scope: { ...limit.scope, shared: true } }]);
		};
		const [row] = buildQuotaRows([codex(0), codex(98)], NOW, [{ provider: "openai-codex", type: "oauth" }]);
		expect(row).toMatchObject({
			usedPct: 49,
			statusText: "已用 49.0%",
			caption: "最早 1 小时后重置 · 2 个账号平均",
		});
	});

	it("renders no percentage when every percentage is unknown", () => {
		const base = pct("short", "5 Hours", "5h", 0, NOW + H);
		const missing = report("provider", [{ ...base, amount: { unit: "percent", limit: 100 } }]);
		const invalid = report("provider", [{ ...base, amount: { unit: "percent", usedFraction: Infinity } }]);
		const [row] = buildQuotaRows([missing, invalid], NOW);
		expect(row).toMatchObject({
			usedPct: null,
			statusText: "暂无用量数据",
			caption: null,
		});
	});

	it.each([
		{ shared: true },
		{ orgId: "organization" },
		{ projectId: "project" },
	] as const)("does not pool absolute amounts whose scope can overlap (%j)", (scope) => {
		const base = pct("openai-codex:primary", "5 Hours", "5h", 0, NOW + H);
		const account = (amount: OmpUsageLimit["amount"]) =>
			report("openai-codex", [{ ...base, amount, scope: { ...base.scope, ...scope } }]);
		const [row] = buildQuotaRows([
			account({ unit: "credits", used: 0, limit: 100 }),
			account({ unit: "credits", used: 120, limit: 100 }),
		], NOW);
		expect(row).toMatchObject({
			usedPct: 60,
			statusText: "已用 60.0%",
			caption: "1 小时后重置 · 2 个账号平均",
		});
	});

	it("weights compatible absolute meters by their actual limit, not by account count", () => {
		const credits = (used: number, limit: number): OmpUsageLimit => ({
			id: "devin:credits:prompt",
			label: "Prompt Credits",
			window: { id: "monthly", label: "monthly", durationMs: 0, resetsAt: 0 },
			amount: { unit: "credits", used, limit },
		});
		const [row] = buildQuotaRows([report("devin", [credits(1, 10)]), report("devin", [credits(80, 100)])], NOW);
		expect(row.statusText).toBe("已用 81 点额度 / 110 点额度");
		expect(row.usedPct).toBeCloseTo(81 / 110 * 100);
		expect(row.caption).toBe("剩余 29 点额度 · 2 个账号合计");
	});

	it("shows the earliest known pooled event without implying a later reset happens at the same time", () => {
		const credits = (resetsAt: number, resetLabel: string): OmpUsageLimit => ({
			id: "devin:credits:prompt",
			label: "Prompt Credits",
			window: { id: "monthly", label: "monthly", resetsAt, resetLabel },
			amount: { unit: "credits", used: 1, limit: 10 },
		});
		const [row] = buildQuotaRows([
			report("devin", [credits(NOW + 2 * H, "reset")]),
			report("devin", [credits(NOW + H, "regenerate")]),
		], NOW);
		expect(row.caption).toBe("剩余 18 点额度 · 最早 1 小时后补充额度 · 2 个账号合计");
	});

	it("does not count duplicate reports as extra accounts or add their absolute amounts", () => {
		const credits = (accountId: string, used: number, fetchedAt: number) => ({
			...report("provider", [{ id: "credits", label: "Credits", amount: { unit: "credits", used, limit: 100 } }]),
			fetchedAt,
			metadata: { accountId },
		});
		const oldReport = credits("account-1", 99, NOW - 1);
		const latest = credits("account-1", 20, NOW);
		const other = credits("account-2", 40, NOW);
		expect(buildQuotaRows([latest, oldReport], NOW)[0]).toMatchObject({
			usedPct: 20, statusText: "已用 20 点额度 / 100 点额度", caption: "剩余 80 点额度 · account-1",
		});
		expect(buildQuotaRows([oldReport, other, latest], NOW)[0]).toMatchObject({
			usedPct: 30, statusText: "已用 30.0%", caption: "2 个账号平均",
		});
	});

	it("shows a normal bar and the source when only one account has usage for the window", () => {
		const base = pct("short", "5 Hours", "5h", 0, NOW + H);
		const missing = {
			...report("openai-codex", [{ ...base, amount: { unit: "percent", limit: 100 } }]),
			metadata: { email: "unknown@example.com" },
		};
		const known = { ...report("openai-codex", [base]), metadata: { email: "known@example.com" } };
		const [row] = buildQuotaRows([missing, known], NOW);
		expect(row).toMatchObject({
			usedPct: 0, statusText: "已用 0.0%", caption: "1 小时后重置 · known@example.com", tone: "neutral",
		});
	});

	it("does not invent usage for a partial absolute meter or sum balances", () => {
		const credits = (amount: OmpUsageLimit["amount"], scope?: OmpUsageLimit["scope"]): OmpUsageLimit => ({
			id: "credits", label: "Plan credits", amount, scope,
		});
		const account = (limit: OmpUsageLimit) => report("provider", [limit]);
		const unreported = credits({ unit: "credits", limit: 100 });
		const [single] = buildQuotaRows([account(unreported)], NOW);
		expect(single).toMatchObject({ usedPct: null, statusText: "总量 100 点额度" });
		const [pooled] = buildQuotaRows([account(unreported), account(credits({ unit: "credits", used: 10, limit: 100 }))], NOW);
		expect(pooled).toMatchObject({
			usedPct: 10, statusText: "已用 10 点额度 / 100 点额度", caption: "剩余 90 点额度 · 账号 2",
		});
		const balance = (remaining: number) => account(credits({ unit: "credits", remaining }, { windowId: "balance", shared: true }));
		expect(buildQuotaRows([balance(5), balance(10)], NOW)[0]).toMatchObject({
			usedPct: null, statusText: "", caption: "预付余额",
		});
	});

	it("keeps synthetic retry-after signals per account without plotting their binary values", () => {
		const retry = (blocked: boolean): OmpUsageProviderReport => ({
			provider: "api", fetchedAt: NOW, metadata: { email: blocked ? "blocked@example.com" : "other@example.com" },
			limits: [{
				id: "model-throttle", label: "Model throttle", status: blocked ? "exhausted" : "ok",
				window: { id: "retry-after", label: "Retry after", resetsAt: blocked ? NOW + H : undefined },
				amount: { unit: "percent", usedFraction: blocked ? 1 : 0 },
			}],
		});
		expect(buildQuotaRows([retry(true), retry(false)], NOW)).toMatchObject([
			{ usedPct: null, statusText: "暂时受限", caption: "1 小时后可再尝试 · blocked@example.com", tone: "rose" },
			{ usedPct: null, statusText: "未报告限流", caption: "other@example.com", tone: "neutral" },
		]);
	});

	it("identifies a throttled Codex workspace only when another linked account shares its email", () => {
		const throttled: OmpUsageProviderReport = {
			provider: "openai-codex", fetchedAt: NOW,
			metadata: { email: "same@example.com", orgId: "workspace-1", orgName: "plus" },
			limits: [{
				id: "model-throttle", label: "Model throttle", status: "exhausted",
				window: { id: "retry-after", label: "Retry after", resetsAt: NOW + H },
				amount: { unit: "percent", usedFraction: 1 },
			}],
		};
		const other = { provider: "openai-codex", type: "oauth", orgId: "workspace-2" } as const;
		expect(buildQuotaRows([throttled], NOW, [{ ...other, email: "other@example.com" }])[0].caption)
			.toBe("1 小时后可再尝试 · same@example.com");
		expect(buildQuotaRows([throttled], NOW, [{ ...other, email: "SAME@example.com" }])[0].caption)
			.toBe("1 小时后可再尝试 · same@example.com · 工作区 ID：workspace-1");
	});

	it("marks exhausted rows", () => {
		const [row] = buildQuotaRows([report("anthropic", [pct("a:5h", "Claude 5 Hour", "5h", 100, NOW + H)])], NOW);
		expect(row).toMatchObject({ statusText: "已用 100.0% · 已耗尽", tone: "rose", caption: "1 小时后恢复" });
	});
});
