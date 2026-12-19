import { describe, expect, it } from "vitest";
import type { OmpUsageLimit } from "../../lib/contracts";
import { useLanguageStore } from "../../stores/language";
import {
	dedupeLimits,
	formatHumanWindowName,
	limitUsedPct,
	formatRelativeTime,
	quotaAccountDetails,
	quotaAccountIdentity,
	quotaAmounts,
	quotaResetText,
	resolveProviderMeta,
} from "./sections/quotaHelpers";

describe("quotaHelpers", () => {
	describe("resolveProviderMeta", () => {
		it("resolves known providers with specialized badges", () => {
			expect(resolveProviderMeta("anthropic")).toEqual({
				name: "Anthropic Claude",
				badge: "Claude",
			});
			expect(resolveProviderMeta("devin")).toEqual({
				name: "Devin AI",
				badge: "Cognition Devin",
			});
		});

		it.each(["google-antigravity", "antigravity-cli", "antigravity-next"])("uses Antigravity quota metadata for %s", (id) => {
			expect(resolveProviderMeta(id)).toEqual({
				name: "Google Antigravity",
				badge: "Gemini / Claude / GPT",
			});
		});

		it("formats unknown provider ids cleanly", () => {
			expect(resolveProviderMeta("custom-agent-service")).toEqual({
				name: "Custom Agent Service",
				badge: "账号用量",
			});
		});
	});

	describe("dedupeLimits", () => {
		it("deduplicates limits with identical sharedGroup", () => {
			const limits: OmpUsageLimit[] = [
				{
					id: "antigravity:anthropic:default:3p-weekly",
					label: "Claude & GPT (shared)",
					scope: { sharedGroup: "3p-weekly:weekly" },
					amount: { unit: "percent", usedFraction: 0 },
				},
				{
					id: "antigravity:openai:default:3p-weekly",
					label: "Claude & GPT (shared)",
					scope: { sharedGroup: "3p-weekly:weekly" },
					amount: { unit: "percent", usedFraction: 0 },
				},
				{
					id: "antigravity:gemini-5h",
					label: "Gemini (5 Hour)",
					scope: { windowId: "5h" },
					amount: { unit: "percent", usedFraction: 0.4 },
				},
			];

			const deduped = dedupeLimits(limits);
			expect(deduped).toHaveLength(2);
			expect(deduped[0].id).toBe("antigravity:anthropic:default:3p-weekly");
			expect(deduped[1].id).toBe("antigravity:gemini-5h");
		});
	});

	describe("formatRelativeTime", () => {
		const now = 1000000;

		it("formats relative elapsed time accurately", () => {
			expect(formatRelativeTime(now - 10000, now)).toBe("刚刚同步");
			expect(formatRelativeTime(now - 120000, now)).toBe("2 分钟前同步");
			expect(formatRelativeTime(now - 7200000, now)).toBe("2 小时前同步");
			expect(formatRelativeTime(now - 86400000 * 3, now)).toBe("3 天前同步");
		});
	});
});

describe("quota amount and time semantics", () => {
	it("expresses different provider events without inventing a time or full reset", () => {
		const now = 1_000;
		const window = { id: "5h", label: "5h", resetsAt: now + 45 * 60_000 };
		expect(quotaResetText(window, now, false)).toBe("45 分钟后重置");
		expect(quotaResetText(window, now, true)).toBe("45 分钟后恢复");
		expect(quotaResetText({ ...window, resetsAt: now + 299 * 60_000 }, now, false, true)).toBe("4h 59m 后重置");
		expect(quotaResetText({ ...window, resetLabel: "regen" }, now, true, true)).toBe("45m 后补充额度");
		expect(quotaResetText({ ...window, resetLabel: "tick" }, now, false)).toBe("45 分钟后按周期更新");
		expect(quotaResetText({ ...window, resetLabel: "refills" }, now, false, true)).toBe("45m 后「refills」");
		expect(quotaResetText({ ...window, id: "retry-after" }, now, true, true)).toBe("45m 后可再尝试");
		expect(quotaResetText({ ...window, resetsAt: now - 1 }, now, true)).toBeNull();
		expect(quotaResetText(undefined, now, true)).toBeNull();
	});

	it.each([
		{ locale: "zh-CN", tick: "4h 59m 后按周期更新", providerEvent: "4h 59m 后「refills」", retry: "4h 59m 后可再尝试" },
		{ locale: "en-US", tick: "Next scheduled update in 4h 59m", providerEvent: "refills in 4h 59m", retry: "Can retry in 4h 59m" },
	] as const)("$locale: compact provider events have exactly the expected spacing", ({ locale, tick, providerEvent, retry }) => {
		const previous = useLanguageStore.getState().locale;
		useLanguageStore.setState({ locale });
		try {
			const now = 1_000;
			const window = { id: "5h", label: "5h", resetsAt: now + 299 * 60_000 };
			expect(quotaResetText({ ...window, resetLabel: "tick" }, now, false, true)).toBe(tick);
			expect(quotaResetText({ ...window, resetLabel: "refills" }, now, false, true)).toBe(providerEvent);
			expect(quotaResetText({ ...window, id: "retry-after" }, now, true, true)).toBe(retry);
		} finally {
			useLanguageStore.setState({ locale: previous });
		}
	});

	it("localizes exact named periods", () => {
		expect(formatHumanWindowName("30 Days")).toBe(formatHumanWindowName("30d"));
		expect(formatHumanWindowName("30 Days")).not.toBe(formatHumanWindowName("daily"));
	});

	it("calculates a percentage only when supported, preserving real zero and overage", () => {
		expect(
			limitUsedPct({
				id: "t1",
				label: "t1",
				amount: { unit: "percent", used: 42 },
			}),
		).toBe(42);
		expect(
			limitUsedPct({
				id: "t2",
				label: "t2",
				amount: { unit: "percent", usedFraction: 0.68 },
			}),
		).toBe(68);
		expect(
			limitUsedPct({
				id: "t3",
				label: "t3",
				amount: { unit: "tokens", used: 150, limit: 200 },
			}),
		).toBe(75);
		expect(
			limitUsedPct({
				id: "t4",
				label: "t4",
				amount: { unit: "percent", used: 150 },
			}),
		).toBe(150);
		const meter = (amount: OmpUsageLimit["amount"]): OmpUsageLimit => ({ id: "meter", label: "Meter", amount });
		expect(limitUsedPct(meter({ unit: "percent" }))).toBeNull();
		expect(limitUsedPct(meter({ unit: "requests", limit: 200 }))).toBeNull();
		expect(limitUsedPct(meter({ unit: "credits", remaining: 55 }))).toBeNull();
		expect(limitUsedPct(meter({ unit: "requests", remaining: 150, limit: 200 }))).toBe(25);
		expect(limitUsedPct(meter({ unit: "percent", remainingFraction: 1 }))).toBe(0);
	});
});

describe("provider account metadata", () => {
	it("prefers subscriptionPlan and does not mistake an old Codex tier for an organization", () => {
		expect(quotaAccountDetails("openai-codex", { email: "a@example.com", orgName: "plus", orgId: "workspace-1" }, { subscriptionPlan: "Free", planType: "free" }))
			.toMatchObject({ label: "a@example.com", plan: "Free", planAtLogin: false, qualifier: undefined });
		expect(quotaAccountDetails("openai-codex", { email: "a@example.com", orgName: "pro_lite" }))
			.toMatchObject({ plan: "pro_lite", planAtLogin: true, qualifier: undefined });
		expect(quotaAccountDetails("openai-codex", { orgId: "workspace-1", accountId: "workspace-1" }))
			.toMatchObject({ label: undefined, qualifier: undefined });
		expect(quotaAccountDetails("anthropic", { orgId: "org-1", orgName: "Research" }).qualifier).toBe("组织：Research");
		expect(quotaAccountDetails("anthropic", { orgId: "org-1" }).qualifier).toBeUndefined();
	});

	it("keeps same-email accounts distinguishable even when workspace data is missing or repeated", () => {
		const identities = [
			{ email: "a@example.com", orgId: "workspace-1", accountId: "account-1" },
			{ email: "a@example.com", orgId: "workspace-1" },
			{ email: "a@example.com" },
		];
		expect(identities.map((identity, index) =>
			quotaAccountDetails("openai-codex", identity, undefined, { identities, index }).qualifier,
		)).toEqual(["工作区 ID：workspace-1 · account-1", "工作区 ID：workspace-1 · 账号 2", "账号 3"]);
		expect(quotaAccountDetails("anthropic", identities[0], undefined, { identities, index: 0 }).qualifier)
			.toBe("组织 ID：workspace-1 · account-1");
	});

	it("uses provider-specific billing labels, but omits the static OpenCode Go label", () => {
		expect(quotaAccountDetails("github-copilot", {}, { plan: "Copilot Pro", planType: "generic" }).plan).toBe("Copilot Pro");
		expect(quotaAccountDetails("umans", {}, { plan: "Builder" }).plan).toBe("Builder");
		expect(quotaAccountDetails("muse-code", {}, { tier: "Premium" }).plan).toBe("Premium");
		expect(quotaAccountDetails("opencode-go", {}, { planType: "OpenCode Go" }).plan).toBeUndefined();
	});

	it("uses consistent scope identity for display without arbitrarily choosing one of two accounts", () => {
		const limit = (id: string, accountId: string): OmpUsageLimit => ({
			id, label: id, amount: { unit: "percent" }, scope: { accountId },
		});
		const base = { provider: "custom", fetchedAt: 1 };
		expect(quotaAccountIdentity({ ...base, limits: [limit("5h", "first"), limit("7d", "first")] }).accountId).toBe("first");
		expect(quotaAccountIdentity({ ...base, limits: [limit("5h", "first"), limit("7d", "second")] }).accountId).toBeUndefined();
	});
});

it("does not turn a prepaid balance into quota usage", () => {
	expect(quotaAmounts({
		id: "charm-hyper:balance", label: "Credit balance",
		scope: { windowId: "balance", shared: true },
		amount: { unit: "credits", remaining: 0 },
	})).toEqual({ usedPct: null, statusText: "0 点额度", remainingText: null });
});
