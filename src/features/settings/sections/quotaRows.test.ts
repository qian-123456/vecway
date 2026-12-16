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
		const gemini5h = rows[0];
		expect(gemini5h.usedPct).toBeCloseTo(20); // mean of 10 and 30
		expect(gemini5h.statusText).toBe("已用 20.0%");
		expect(gemini5h.caption).toBe("2 小时后重置 · 2 个账号平均"); // earliest reset wins
	});

	it("sorts Free and Plus by period, with a separate mean, count and earliest reset for each window", () => {
		const free = report("openai-codex", [pct("openai-codex:primary", "30 Days", "30d", 100, NOW + 48 * H)]);
		const plus = (shortUsed: number, shortReset: number, weekReset: number) =>
			report("openai-codex", [
				pct("openai-codex:secondary", "7 Days", "7d", 100, weekReset),
				pct("openai-codex:primary", "5 Hours", "5h", shortUsed, shortReset),
			]);
		const rows = buildQuotaRows([free, plus(20, NOW - H, NOW + 96 * H), plus(60, NOW + 2 * H, NOW + 72 * H)], NOW);
		expect(rows).toMatchObject([
			{ label: "5 小时", usedPct: 40, statusText: "已用 40.0%", caption: "2 小时后重置 · 2 个账号平均", tone: "neutral" },
			{ label: "7 天", usedPct: 100, statusText: "100% 耗尽", caption: "3 天后恢复 · 2 个账号平均", tone: "rose" },
			{ label: "30 天", usedPct: 100, statusText: "100% 耗尽", caption: "2 天后恢复 · 1 个账号", tone: "rose" },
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

	it("marks a window exhausted only when every contributing account is blocked", () => {
		const account = (used: number, status: string) => report("openai-codex", [
			{ ...pct("openai-codex:primary", "5 Hours", "5h", used, NOW + H), status },
		]);
		expect(buildQuotaRows([account(100, "exhausted"), account(100, "warning")], NOW)[0])
			.toMatchObject({ statusText: "已用 100.0%", tone: "amber", caption: "1 小时后重置 · 2 个账号平均" });
		expect(buildQuotaRows([account(100, "exhausted"), account(98, "exhausted")], NOW)[0])
			.toMatchObject({ usedPct: 99, statusText: "已耗尽", tone: "rose", caption: "1 小时后恢复 · 2 个账号平均" });
	});

	it("shows non-percent credits as used / limit, summed across accounts", () => {
		const credits = (used: number): OmpUsageLimit => ({
			id: "devin:credits:prompt",
			label: "Prompt Credits",
			window: { id: "monthly", label: "monthly", durationMs: 0, resetsAt: 0 },
			amount: { unit: "unknown", used, limit: 2500, usedFraction: used / 2500 },
		});
		const [row] = buildQuotaRows([report("devin", [credits(500)]), report("devin", [credits(1000)])], NOW);
		expect(row.statusText).toBe("已用 1500 / 5000");
		expect(row.usedPct).toBeCloseTo(30);
		expect(row.caption).toBe("2 个账号合计");
	});

	it("marks exhausted rows", () => {
		const [row] = buildQuotaRows([report("anthropic", [pct("a:5h", "Claude 5 Hour", "5h", 100, NOW + H)])], NOW);
		expect(row).toMatchObject({ statusText: "100% 耗尽", tone: "rose", caption: "1 小时后恢复" });
	});
});
