// @vitest-environment jsdom
import { act, render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { QuotaPage } from "./QuotaPage";
import * as apiModule from "../../core/api";
import type { ResetList } from "../../../src/lib/quotaResets";

vi.mock("../../core/api", async (importOriginal) => {
	const actual = await importOriginal<typeof apiModule>();
	return { ...actual, api: vi.fn(), errorMessage: vi.fn((e: unknown) => String(e)) };
});

const NOW = 1700000000000;

const MOCK_QUOTA_RESPONSE = {
	providers: [
		{
			id: "anthropic",
			name: "Anthropic Claude",
			badge: "Claude Pro/Max",
			accounts: [
				{
					id: "acct-claude-1",
					credentialId: 17,
					email: "developer@example.com",
					plan: "Claude Pro",
					limits: [
						{
							name: "5 Hour Rolling",
							used: 40.0,
							remaining: 60.0,
							total: 100.0,
							unit: "percent",
							resetAt: NOW + 2 * 3600 * 1000 + 15 * 60 * 1000, // 2h 15m
						},
						{
							name: "7 Day Limit",
							used: 65.0,
							total: 100.0,
							unit: "percent",
							resetAt: NOW + 3 * 86400 * 1000, // 3d
						},
					],
				},
			],
		},
		{
			id: "openai-codex",
			name: "ChatGPT Plus/Pro",
			badge: "Codex Subscription",
			accounts: [
				{
					id: "acct-openai-1",
					credentialId: 23,
					email: "team@company.org",
					plan: "Plus",
					limits: [
						{
							name: "5-Hour Window",
							used: 85.0,
							total: 100.0,
							unit: "percent",
							resetAt: NOW + 45 * 60 * 1000, // 45m
						},
					],
				},
			],
		},
	],
	updatedAt: NOW,
};

describe("QuotaPage (/quota)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(Date, "now").mockReturnValue(NOW);
	});
	afterEach(() => {
		cleanup();
	});


	it("fetches /quota and displays unified provider cards with 5h/7d limits", async () => {
		vi.mocked(apiModule.api).mockResolvedValueOnce(MOCK_QUOTA_RESPONSE);

		render(<QuotaPage />);

		// Verify title
		expect(screen.getByText("订阅与配额")).toBeDefined();

		// Wait for providers
		expect(await screen.findByText("Anthropic Claude")).toBeDefined();
		expect(screen.getByText("Codex")).toBeDefined();

		// Verify 5h and 7d rolling window labels
		expect(screen.getAllByText("5 小时滚动限额").length).toBe(2);
		expect(screen.getByText("7 天周期限额")).toBeDefined();

		expect(screen.getByText("已用 40%")).toBeDefined();
		expect(screen.getByText("已用 65%")).toBeDefined();
		expect(screen.getByText("已用 85%")).toBeDefined();
		expect(screen.queryByText(/剩余.*%/)).toBeNull();

		// Verify reset countdowns
		expect(screen.getByText("2h 15m 后重置")).toBeDefined();
		expect(screen.getByText("3d 后重置")).toBeDefined();
		expect(screen.getByText("45m 后重置")).toBeDefined();

		// Verify account details
		expect(screen.getByText("developer@example.com")).toBeDefined();
		expect(screen.getByText("套餐：Claude Pro")).toBeDefined();
		expect(screen.getByText("team@company.org")).toBeDefined();
		expect(screen.getByText("套餐：Plus")).toBeDefined();
	});

	it("triggers manual refresh when clicking the refresh button", async () => {
		vi.mocked(apiModule.api)
			.mockResolvedValueOnce(MOCK_QUOTA_RESPONSE)
			.mockResolvedValueOnce({
				...MOCK_QUOTA_RESPONSE,
				updatedAt: NOW + 60000,
			});

		render(<QuotaPage />);

		await screen.findByText("Anthropic Claude");

		const refreshBtn = screen.getByLabelText("刷新配额");
		fireEvent.click(refreshBtn);

		await waitFor(() => {
			expect(apiModule.api).toHaveBeenCalledWith("GET", "/quota?refresh=true", undefined, { signal: expect.any(AbortSignal) });
		});
	});

	it("renders empty state when no providers returned", async () => {
		vi.mocked(apiModule.api).mockResolvedValueOnce({
			providers: [],
			updatedAt: NOW,
		});

		render(<QuotaPage />);

		expect(await screen.findByText("暂无订阅或配额")).toBeDefined();
	});

	it("renders error state with retry on network failure", async () => {
		vi.mocked(apiModule.api).mockRejectedValueOnce(new Error("网络连接超时"));

		render(<QuotaPage />);

		expect(await screen.findByText("加载失败")).toBeDefined();
		const retryBtn = screen.getByText("重试");
		expect(retryBtn).toBeDefined();

		vi.mocked(apiModule.api).mockResolvedValueOnce(MOCK_QUOTA_RESPONSE);
		fireEvent.click(retryBtn);

		expect(await screen.findByText("Anthropic Claude")).toBeDefined();
	});

	it("keeps useful quota data visible after refresh failure and recovers on retry", async () => {
		vi.mocked(apiModule.api).mockResolvedValueOnce(MOCK_QUOTA_RESPONSE).mockRejectedValueOnce(new Error("quota refresh offline"));
		render(<QuotaPage />);
		await screen.findByText("Anthropic Claude");
		fireEvent.click(screen.getByRole("button", { name: "刷新配额" }));
		expect(await screen.findByText(/quota refresh offline/)).toBeTruthy();
		expect(screen.getByText("已用 40%")).toBeTruthy();
		vi.mocked(apiModule.api).mockResolvedValueOnce(MOCK_QUOTA_RESPONSE);
		fireEvent.click(screen.getByRole("button", { name: "重试刷新" }));
		await waitFor(() => expect(screen.queryByText(/quota refresh offline/)).toBeNull());
		expect(screen.getByText("Anthropic Claude")).toBeTruthy();
	});

	it("keeps unreported accounts and separates measured quota, balance, status, and timing", async () => {
		vi.mocked(apiModule.api).mockResolvedValueOnce({
			generatedAt: NOW,
			reports: [{
				provider: "openai-codex",
				metadata: { email: "codex@example.com", planType: "free", orgName: "plus" },
				limits: [{
					label: "Unknown meter", amount: { unit: "percent" }, status: "exhausted",
				}],
			}, {
				provider: "openai-codex",
				limits: [{
					label: "Server throttle", amount: { unit: "percent", used: 100 },
					window: { id: "retry-after", resetsAt: NOW + 120_000 },
					status: "exhausted",
				}],
			}, {
				provider: "devin",
				metadata: { email: "work@example.com", planType: "Team", orgName: "Example Studio", planEnd: NOW + 86_400_000 },
				limits: [{
					label: "Flex credits", amount: { unit: "credits", used: 30, limit: 40, remaining: 10 },
					window: { resetsAt: NOW + 600_000, resetLabel: "regen" },
					status: "warning",
				}, {
					label: "Credit balance", amount: { unit: "credits", remaining: 25 },
				}, {
					label: "Grant", amount: { unit: "credits", used: 2, limit: 2, remaining: 0 },
					window: { resetsAt: NOW - 60_000, resetLabel: "expires" },
				}, {
					label: "Requests", amount: { unit: "requests", remainingFraction: 0.5 },
				}, {
					label: "Request headroom", amount: { unit: "requests", remaining: 3, limit: 10 },
				}, {
					label: "Remaining only", amount: { unit: "percent", remaining: 40 },
				}, {
					label: "Unscaled headroom", amount: { unit: "requests", remaining: 3 },
				}, {
					label: "Percentage balance", amount: { unit: "percent", remainingFraction: 0.2 },
				}, {
					label: "Adjusted limit", amount: { unit: "percent", used: 25, remaining: 60 },
				}],
			}],
			accountsWithoutUsage: [{ provider: "devin" }, {
				provider: "github-copilot", enterpriseUrl: "github.example.com", usageAuthRejected: NOW - 60_000,
			}],
		});
		render(<QuotaPage />);
		expect(await screen.findByText("套餐：free")).toBeTruthy();
		expect(screen.queryByText(/组织：plus/i)).toBeNull();
		expect(screen.getByText("组织：Example Studio")).toBeTruthy();
		expect(screen.getByText(/账期结束：/)).toBeTruthy();
		expect(screen.getByText("已连接 · 暂无用量")).toBeTruthy();
		expect(screen.getByText("github.example.com")).toBeTruthy();
		expect(screen.getByText(/5 个账号/)).toBeTruthy();
		const copilot = within(screen.getByTestId("provider-card-github-copilot"));
		expect(copilot.getByText("需重新登录")).toBeTruthy();
		expect(copilot.queryByText("已连接 · 暂无用量")).toBeNull();

		const throttle = within(screen.getByTestId("limit-Server throttle"));
		expect(throttle.getByText("暂受限")).toBeTruthy();
		expect(throttle.getByText("2m 后可再尝试")).toBeTruthy();
		expect(throttle.queryByRole("progressbar")).toBeNull();

		const missing = within(screen.getByTestId("limit-Unknown meter"));
		expect(missing.getByText("暂无用量数据")).toBeTruthy();
		expect(missing.getByText("已用尽")).toBeTruthy();
		expect(missing.queryByRole("progressbar")).toBeNull();
		const balance = within(screen.getByTestId("limit-Credit balance"));
		expect(balance.getByText("余额 25 积分")).toBeTruthy();
		expect(balance.queryByRole("progressbar")).toBeNull();
		const flex = within(screen.getByTestId("limit-Flex credits"));
		expect(flex.getByText("已用 30 / 40 积分 · 剩余 10 积分")).toBeTruthy();
		expect(flex.getByText("已用 75%")).toBeTruthy();
		expect(flex.queryByText("剩余 25%")).toBeNull();
		const requests = within(screen.getByTestId("limit-Requests"));
		expect(requests.getByText("已用 50%")).toBeTruthy();
		expect(requests.queryByText("剩余 50%")).toBeNull();
		expect(requests.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
		const headroom = within(screen.getByTestId("limit-Request headroom"));
		expect(headroom.getByText("已用 70%")).toBeTruthy();
		expect(headroom.getByText("上限 10 次请求 · 剩余 3 次请求")).toBeTruthy();
		expect(screen.getByText("已用 60%")).toBeTruthy();
		const unscaled = within(screen.getByTestId("limit-Unscaled headroom"));
		expect(unscaled.getByText("剩余 3 次请求")).toBeTruthy();
		expect(unscaled.queryByText(/已用/)).toBeNull();
		expect(unscaled.queryByRole("progressbar")).toBeNull();
		expect(screen.getByText("余额 20%")).toBeTruthy();
		expect(screen.getByText("已用 25% · 剩余 60%")).toBeTruthy();
		expect(screen.getByText("10m 后回补")).toBeTruthy();
		expect(screen.getByText("到期时间已过")).toBeTruthy();
		expect(screen.getByText("供应商提示")).toBeTruthy();
	});

	it("shows a Codex login-time plan only as a fallback and does not present it as an organization", async () => {
		vi.mocked(apiModule.api).mockResolvedValueOnce({
			reports: [
				{ provider: "openai-codex", metadata: { email: "old@example.com", orgName: "Future Tier", orgId: "workspace-17" } },
				{ provider: "openai-codex", metadata: { email: "live@example.com", planType: "free", orgName: "Old Tier" } },
			],
		});
		render(<QuotaPage />);
		expect(await screen.findByText("登录时套餐：Future Tier")).toBeTruthy();
		expect(screen.queryByText(/workspace-17/)).toBeNull();
		expect(screen.getByText("套餐：free")).toBeTruthy();
		expect(screen.queryByText(/Old Tier|组织：Future Tier/)).toBeNull();
	});

	it("shows full Codex workspace IDs only for shared emails and distinguishes rows without a unique workspace", async () => {
		const first = "22123cec-e6f9-4a25-afc9-ee202ba10001";
		const second = "22123cec-e6f9-4a25-afc9-ee202ba10002";
		vi.mocked(apiModule.api).mockResolvedValueOnce({
			reports: [
				{ provider: "openai-codex", metadata: { email: "shared@example.com", orgId: first } },
				{ provider: "openai-codex", metadata: { email: "shared@example.com", orgId: second } },
				{ provider: "openai-codex", metadata: { email: "SHARED@example.com", orgId: second } },
			],
			accountsWithoutUsage: [{ provider: "openai-codex", email: "shared@example.com" }],
		});
		render(<QuotaPage />);
		expect(await screen.findByText(`工作区 ID：${first}`)).toBeTruthy();
		expect(screen.getAllByText(`工作区 ID：${second}`)).toHaveLength(2);
		expect(screen.queryByText(/组织：/)).toBeNull();
		expect(screen.queryByText("账号 1")).toBeNull();
		expect(screen.getByText("账号 2")).toBeTruthy();
		expect(screen.getByText("账号 3")).toBeTruthy();
		expect(screen.getByText("账号 4")).toBeTruthy();
	});

	it("does not show the empty state when connected accounts have no reports", async () => {
		vi.mocked(apiModule.api).mockResolvedValueOnce({
			accountsWithoutUsage: [{ provider: "github-copilot" }, { provider: "github-copilot" }],
		});
		render(<QuotaPage />);
		expect(await screen.findByText("GitHub Copilot")).toBeTruthy();
		expect(screen.getAllByText("已连接 · 暂无用量")).toHaveLength(2);
		expect(screen.queryByText("暂无订阅或配额")).toBeNull();
	});

	it("hides reset credits for rejected Codex accounts in rows, discovery, and an open confirmation", async () => {
		const account = { provider: "openai-codex", credentialId: 23, email: "codex@example.test" };
		const rejected = { ...account, credentialId: 24, email: "rejected@example.test" };
		const unlinked = { ...account, credentialId: 25, email: "unlinked@example.test" };
		const inventory: ResetList = {
			generatedAt: NOW,
			accounts: [
				{ ...account, availableCount: 1, redeemableCount: 1, selectedCreditId: "grant", token: "preview",
					credits: [{ id: "grant", title: "Codex grant", usable: true }] },
				{ ...rejected, availableCount: 3, blocked: "unknown", credits: [] },
				{ ...unlinked, availableCount: 1, credits: [] },
			],
		};
		let finishRefresh!: () => void;
		const refresh = new Promise<void>((resolve) => { finishRefresh = resolve; });
		vi.mocked(apiModule.api).mockImplementation(async (_method, path) => {
			if (path === "/quota/resets?provider=openai-codex") return inventory;
			if (path.startsWith("/quota/resets?")) return { generatedAt: NOW, accounts: [] };
			const refreshing = path === "/quota?refresh=true";
			if (refreshing) await refresh;
			return { accountsWithoutUsage: [
				refreshing ? { ...account, usageAuthRejected: NOW } : account,
				{ ...rejected, credentialIds: [24, 26], usageAuthRejected: NOW },
			] };
		});
		render(<QuotaPage />);
		const provider = within(await screen.findByTestId("provider-card-openai-codex"));
		expect(provider.getByText("需重新登录")).toBeTruthy();
		expect(provider.queryByRole("button", { name: /rejected@example.test.*重置券/ })).toBeNull();

		const discovery = within(screen.getByRole("region", { name: "未关联用量的重置券账号" }));
		fireEvent.click(discovery.getByRole("button", { name: "查询未关联用量的重置券账号" }));
		await discovery.findByRole("button", { name: /unlinked@example.test.*重置券/ });
		expect(discovery.queryByText(rejected.email)).toBeNull();
		expect(provider.queryByText(/使用结果未确认/)).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "刷新配额" }));
		fireEvent.click(provider.getByRole("button", { name: /codex@example.test.*重置券/ }));
		fireEvent.click(await screen.findByRole("button", { name: "使用 1 张" }));
		expect(screen.getByRole("region", { name: "本次使用详情" })).toBeTruthy();
		finishRefresh();

		await waitFor(() => expect(provider.getAllByText("需重新登录")).toHaveLength(2));
		expect(provider.queryByRole("button", { name: /重置券/ })).toBeNull();
		expect(discovery.queryByText(account.email)).toBeNull();
		expect(screen.queryByText("确认使用")).toBeNull();
		expect(screen.queryByText(/Codex grant/)).toBeNull();
		expect(await discovery.findByRole("button", { name: /unlinked@example.test.*重置券/ })).toBeTruthy();
	});

	it("loads reset inventory without spending, requires confirmation, and never resubmits an unknown result", async () => {
		const expiry = new Date(NOW + 24 * 3600_000);
		const inventory: ResetList = {
			generatedAt: NOW,
			accounts: [{
				provider: "anthropic", credentialId: 17, email: "Developer@Example.com",
				availableCount: 2, redeemableCount: 1,
				soonestExpiry: expiry.toISOString(),
				nextCreditId: "reset-17", token: "single-use-confirmation",
				credits: [{
					id: "reset-17", usable: true, clears: ["5h", "7d"],
					expiresAt: expiry.toISOString(),
				}],
			}, {
				provider: "anthropic", credentialId: 18, email: "blocked@example.com",
				availableCount: 1, redeemableCount: 0, credits: [],
				unavailableReason: "尚未满足供应商的额度条件",
			}, {
				provider: "anthropic", credentialId: 19, email: "other@example.com",
				availableCount: 1, redeemableCount: 1, nextCreditId: "reset-19", token: "other-confirmation",
				credits: [{ id: "reset-19", usable: true, clears: ["5h"] }],
			}],
		};
		let submitted = false;
		vi.mocked(apiModule.api).mockImplementation(async (method, path) => {
			if (method === "POST") {
				submitted = true;
				throw new Error("网络断开");
			}
			if (path === "/quota/resets?provider=anthropic") {
				if (!submitted) return inventory;
				const [target, ...others] = inventory.accounts;
				return { ...inventory, accounts: [{
					...target, nextCreditId: "another-credit", token: "new-confirmation",
					credits: [{ id: "another-credit", usable: true, clears: ["5h"] }],
				}, ...others] };
			}
			const [anthropic, codex] = MOCK_QUOTA_RESPONSE.providers;
			return { ...MOCK_QUOTA_RESPONSE, providers: [{
				...anthropic, accounts: [
					...anthropic.accounts,
					{ id: "blocked", email: "blocked@example.com", credentialId: 18, limits: [] },
					{ id: "other", email: "other@example.com", credentialId: 19, limits: [] },
				],
			}, codex] };
		});
		render(<QuotaPage />);
		const provider = await screen.findByTestId("provider-card-anthropic");
		expect(screen.queryByText(/使用结果未确认/)).toBeNull();
		expect(within(within(provider).getByRole("heading").closest("header")!).queryByRole("button")).toBeNull();
		fireEvent.click(within(provider).getByRole("button", { name: /developer@example.com.*凭据 #17.*重置券/ }));
		const readyAccount = within(await screen.findByRole("region", { name: "此账号的重置券" }));
		expect(readyAccount.getByText("Developer@Example.com")).toBeTruthy();
		expect(readyAccount.getByText("库存 2 · 当前可用 1")).toBeTruthy();
		expect(readyAccount.getByText(`最早到期：${expiry.toLocaleString()}`)).toBeTruthy();
		expect(readyAccount.queryByText("other@example.com")).toBeNull();
		fireEvent.click(readyAccount.getByRole("button", { name: "使用 1 张" }));
		expect(screen.getByText(/尚未使用的额度/)).toBeTruthy();
		expect(screen.getByText("当前查询的覆盖范围：5 小时滚动限额、7 天周期限额")).toBeTruthy();
		expect(within(screen.getByRole("region", { name: "本次使用详情" })).getByText("凭据 #17")).toBeTruthy();
		expect(within(screen.getByRole("region", { name: "本次使用详情" })).getByText("Developer@Example.com")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "取消" }));
		expect(readyAccount.getByText("Developer@Example.com")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "确认使用" })).toBeNull();
		expect(vi.mocked(apiModule.api).mock.calls.filter(([method]) => method === "POST")).toHaveLength(0);
		expect(screen.queryByText(/使用结果未确认/)).toBeNull();
		fireEvent.click(readyAccount.getByRole("button", { name: "使用 1 张" }));
		const confirm = screen.getByRole("button", { name: "确认使用" });
		fireEvent.click(confirm);
		fireEvent.click(confirm);
		const resetSheet = within(await screen.findByRole("dialog", { name: "重置券" }));
		expect((await resetSheet.findByRole("alert")).textContent).toBe("使用结果未确认。请勿重试，可查看库存和用量核对。");
		expect(await screen.findByText("库存 2 · 当前可用 1")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "查询最新状态" }));
		expect(await screen.findByText("库存 2 · 当前可用 1")).toBeTruthy();
		const unresolved = within(screen.getByRole("region", { name: "此账号的重置券" }));
		expect(unresolved.queryByRole("button", { name: "使用 1 张" })).toBeNull();
		expect(unresolved.getByText("上次使用结果未确认，请勿重试。")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "关闭" }));
		expect(within(provider).getByRole("alert").textContent).toContain("使用结果未确认");
		fireEvent.click(within(provider).getByRole("button", { name: /blocked@example.com.*库存 1 · 当前可用 0/ }));
		const blocked = within(await screen.findByRole("region", { name: "此账号的重置券" }));
		expect(blocked.getByText("库存 1 · 当前可用 0")).toBeTruthy();
		expect(blocked.queryByText(/使用结果未确认/)).toBeNull();
		expect(blocked.getByText("尚未满足供应商的额度条件")).toBeTruthy();
		expect(blocked.queryByRole("button", { name: "使用 1 张" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "关闭" }));
		fireEvent.click(within(provider).getByRole("button", { name: /other@example.com.*凭据 #19.*重置券/ }));
		fireEvent.click(await screen.findByRole("button", { name: "使用 1 张" }));
		expect(within(screen.getByRole("region", { name: "本次使用详情" })).getByText("凭据 #19")).toBeTruthy();
		expect(vi.mocked(apiModule.api).mock.calls.filter(([method]) => method === "POST")).toEqual([
			["POST", "/quota/resets/redeem", { token: "single-use-confirmation", confirmed: true }, { timeoutMs: 130_000 }],
		]);
	});

	it.each<[string, () => apiModule.ApiError]>([
		["HTTP authentication refusal", () => new apiModule.ApiError(401, "unauthorized")],
		["HTTP route missing", () => new apiModule.ApiError(404, "not found")],
		["native pre-dispatch failure", () => new apiModule.ApiError(0, "尚未配对电脑", undefined, true)],
	])("does not warn about an unknown result after a known %s", async (_reason, failure) => {
		let token = "preview";
		vi.mocked(apiModule.api).mockImplementation(async (method, path) => {
			if (method === "POST") {
				token = "fresh-preview";
				throw failure();
			}
			if (path === "/quota") return MOCK_QUOTA_RESPONSE;
			return { generatedAt: NOW, accounts: [{
				provider: "anthropic", credentialId: 17, email: "developer@example.com", token,
				availableCount: 1, redeemableCount: 1, nextCreditId: "reset", credits: [{ id: "reset", usable: true }],
			}] };
		});
		render(<QuotaPage />);
		const provider = within(await screen.findByTestId("provider-card-anthropic"));
		fireEvent.click(provider.getByRole("button", { name: /developer@example.com.*重置券/ }));
		fireEvent.click(await screen.findByRole("button", { name: "使用 1 张" }));
		fireEvent.click(screen.getByRole("button", { name: "确认使用" }));
		expect((await screen.findByRole("alert")).textContent).toContain("未提交重置请求");
		expect(screen.queryByText(/使用结果未确认/)).toBeNull();
		expect(await screen.findByRole("button", { name: "使用 1 张" })).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "关闭" }));
		expect(screen.queryByText(/使用结果未确认/)).toBeNull();
	});

	it("keeps an ambiguous service error on the original account instead of a replacement credential row", async () => {
		let replace = false;
		const email = () => replace ? "replacement@example.test" : "original@example.test";
		vi.mocked(apiModule.api).mockImplementation(async (method, path) => {
			if (method === "POST") throw new apiModule.ApiError(503, "Gateway unavailable");
			if (path.startsWith("/quota/resets?")) return { generatedAt: NOW, accounts: [{
				provider: "anthropic", credentialId: 17, email: email(), accountId: email(),
				token: email(), availableCount: 1, redeemableCount: 1, nextCreditId: "reset",
				credits: [{ id: "reset", usable: true }],
			}] };
			return { providers: [{ id: "anthropic", accounts: [{
				id: "credential-17", credentialId: 17, email: email(), accountId: email(), limits: [],
			}] }] };
		});
		render(<QuotaPage />);
		const provider = within(await screen.findByTestId("provider-card-anthropic"));
		fireEvent.click(provider.getByRole("button", { name: /original@example.test.*重置券/ }));
		fireEvent.click(await screen.findByRole("button", { name: "使用 1 张" }));
		fireEvent.click(screen.getByRole("button", { name: "确认使用" }));
		const sheet = within(await screen.findByRole("dialog", { name: "重置券" }));
		expect((await sheet.findByRole("alert")).textContent).toContain("使用结果未确认");
		fireEvent.click(sheet.getByRole("button", { name: "关闭" }));
		expect(provider.getByRole("alert").textContent).toContain("使用结果未确认");
		replace = true;
		fireEvent.click(screen.getByRole("button", { name: "刷新配额" }));
		fireEvent.click(await provider.findByRole("button", { name: /replacement@example.test.*重置券/ }));
		expect(await screen.findByRole("button", { name: "使用 1 张" })).toBeTruthy();
		expect(screen.queryByText(/使用结果未确认/)).toBeNull();
	});

	it("requires confirmation with a loss warning when Codex does not specify coverage", async () => {
		const inventory: ResetList = {
			generatedAt: NOW,
			accounts: [{
				provider: "openai-codex", credentialId: 23, email: "team@company.org",
				orgId: "22123cec-e6f9-4a25-afc9-ee202ba10023",
				availableCount: 1, redeemableCount: 1, selectedCreditId: "reset-23",
				token: "codex-confirmation", credits: [
					{ id: "reset-23", title: "当前可用券", usable: true },
					{ id: "expired-credit", title: "历史过期券", status: "expired" },
					{ id: "redeemed-credit", title: "历史已用券", status: "redeemed" },
				],
			}],
		};
		let applied = false;
		vi.mocked(apiModule.api).mockImplementation(async (method, path) => {
			if (method === "POST") {
				applied = true;
				return { status: "applied" };
			}
			if (path === "/quota/resets?provider=openai-codex") return applied ? {
				...inventory,
				accounts: [{ ...inventory.accounts[0], availableCount: 0, redeemableCount: 0, credits: [], token: undefined }],
			} : inventory;
			return MOCK_QUOTA_RESPONSE;
		});
		render(<QuotaPage />);
		const provider = await screen.findByTestId("provider-card-openai-codex");
		fireEvent.click(within(provider).getByRole("button", { name: /team@company.org.*凭据 #23.*重置券/ }));
		expect(await screen.findByText(/当前可用券 · 可用/)).toBeTruthy();
		expect(screen.getByText("凭据 #23 · 工作区 ID：22123cec-e6f9-4a25-afc9-ee202ba10023")).toBeTruthy();
		expect(screen.queryByText(/组织：/)).toBeNull();
		expect(screen.queryByText(/历史过期券|历史已用券/)).toBeNull();
		fireEvent.click(await screen.findByRole("button", { name: "使用 1 张" }));
		expect(within(screen.getByRole("region", { name: "本次使用详情" }))
			.getByText("凭据 #23 · 工作区 ID：22123cec-e6f9-4a25-afc9-ee202ba10023")).toBeTruthy();
		expect(screen.getByText("当前查询的覆盖范围：供应商未说明")).toBeTruthy();
		expect(screen.getByText(/在执行时为此账号选择一张重置券并立即使用，不能指定哪张/)).toBeTruthy();
		expect(screen.getByText(/不保证实际使用的券、到期时间或重置窗口/)).toBeTruthy();
		expect(screen.getByText(/提前使用仍可能损失尚未使用的额度/)).toBeTruthy();
		expect(vi.mocked(apiModule.api).mock.calls.some(([method]) => method === "POST")).toBe(false);
		fireEvent.click(screen.getByRole("button", { name: "确认使用" }));
		const sheet = within(await screen.findByRole("dialog", { name: "使用结果" }));
		await waitFor(() => expect(sheet.queryByRole("button", { name: "查询最新状态" })).toBeNull());
		expect(sheet.getByText("额度重置已完成。")).toBeTruthy();
		expect(sheet.queryByRole("region", { name: "此账号的重置券" })).toBeNull();
		expect(within(provider).queryByRole("button", { name: /凭据 #23.*重置券/ })).toBeNull();
		expect(apiModule.api).toHaveBeenCalledWith("POST", "/quota/resets/redeem", {
			token: "codex-confirmation", confirmed: true,
		}, { timeoutMs: 130_000 });
	});

	it("does not associate a usage row by email, display ID, or a multi-credential report", async () => {
		vi.mocked(apiModule.api).mockImplementation(async (_method, path) => {
			if (path === "/quota") return { reports: [
				{ provider: "anthropic", metadata: { email: "same@example.com", accountId: "17" }, resetCredits: { availableCount: 0 } },
				{ provider: "anthropic", metadata: { email: "merged@example.com", credentialId: 17, credentialIds: [17, 18] }, resetCredits: { availableCount: 3 } },
				{ provider: "anthropic", metadata: { email: "overlap@example.com", credentialId: 17 }, resetCredits: { availableCount: 3 } },
				{ provider: "anthropic", metadata: { email: "duplicate-1@example.com", credentialId: 19 } },
				{ provider: "anthropic", metadata: { email: "duplicate-2@example.com", credentialId: 19 } },
			] };
			if (path === "/quota/resets?provider=anthropic") return { accounts: [{
				provider: "anthropic", credentialId: 17, email: "same@example.com", accountId: "17",
				availableCount: 3, redeemableCount: 1, nextCreditId: "grant", token: "preview",
				credits: [{ id: "grant", title: "独立查询的券", usable: true }],
			}, {
				provider: "anthropic", credentialId: 19, email: "duplicate-stock@example.com",
				availableCount: 1, redeemableCount: 1, nextCreditId: "duplicate-grant", token: "duplicate-preview",
				credits: [{ id: "duplicate-grant", usable: true }],
			}] };
			return { accounts: [] };
		});
		render(<QuotaPage />);
		const provider = await screen.findByTestId("provider-card-anthropic");
		const sameEmail = within(provider).getByRole("button", { name: /same@example.com.*库存 未知 · 当前可用 未知/ });
		expect(within(provider).getByRole("button", { name: /merged@example.com.*库存 未知 · 当前可用 未知/ })).toBeTruthy();
		expect(within(provider).getByRole("button", { name: /overlap@example.com.*库存 未知 · 当前可用 未知/ })).toBeTruthy();
		expect(within(provider).getAllByRole("button", { name: /duplicate-.*库存 未知/ })).toHaveLength(2);
		fireEvent.click(sameEmail);
		expect(await screen.findByText(/无法将重置券与此账号可靠匹配/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "使用 1 张" })).toBeNull();
		expect(apiModule.api).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByRole("button", { name: "关闭" }));
		const discovery = within(screen.getByRole("region", { name: "未关联用量的重置券账号" }));
		fireEvent.click(discovery.getByRole("button", { name: "查询未关联用量的重置券账号" }));
		fireEvent.click(await discovery.findByRole("button", { name: /same@example.com.*凭据 #17.*库存 3/ }));
		expect(await screen.findByText(/独立查询的券 · 可用/)).toBeTruthy();
		expect(within(provider).getByRole("button", { name: /same@example.com.*库存 未知/ })).toBe(sameEmail);
		fireEvent.click(screen.getByRole("button", { name: "关闭" }));
		fireEvent.click(await discovery.findByRole("button", { name: /duplicate-stock@example.com.*凭据 #19.*库存 1/ }));
		fireEvent.click(await screen.findByRole("button", { name: "使用 1 张" }));
		const confirmation = within(screen.getByRole("region", { name: "本次使用详情" }));
		expect(confirmation.getByText("duplicate-stock@example.com")).toBeTruthy();
		expect(confirmation.getByText("凭据 #19")).toBeTruthy();
		expect(vi.mocked(apiModule.api).mock.calls.some(([method]) => method === "POST")).toBe(false);
	});

	it.each([
		{ email: "wrong@example.com" },
		{ accountId: "other-account" },
		{ orgId: "other-workspace" },
	])("blocks a usage entry that conflicts with its inventory identity (%j)", async (conflict) => {
		const identity = { email: "stock@example.com", accountId: "account-a", orgId: "workspace-a" };
		vi.mocked(apiModule.api).mockImplementation(async (_method, path) => {
			if (path === "/quota") return { providers: [{ id: "openai-codex", accounts: [
				{ id: "usage-17", credentialId: 17, ...identity, ...conflict, limits: [] },
			] }] };
			return { accounts: path === "/quota/resets?provider=openai-codex" ? [{
				provider: "openai-codex", credentialId: 17, ...identity,
				token: "stock-token", selectedCreditId: "stock", credits: [{ id: "stock", title: "实际库存的券", usable: true }],
				availableCount: 2, redeemableCount: 1,
			}] : [] };
		});
		render(<QuotaPage />);
		const provider = within(await screen.findByTestId("provider-card-openai-codex"));
		fireEvent.click(provider.getByRole("button", { name: /凭据 #17.*重置券/ }));
		const sheet = within(await screen.findByRole("dialog", { name: "重置券" }));
		expect(await sheet.findByText(/用量账号与重置券账号的身份信息不一致/)).toBeTruthy();
		expect(sheet.queryByText(/实际库存的券/)).toBeNull();
		expect(sheet.queryByRole("button", { name: "使用 1 张" })).toBeNull();
		expect(provider.getByRole("button", { name: /库存 未知 · 当前可用 未知/ })).toBeTruthy();
		fireEvent.click(sheet.getByRole("button", { name: "关闭" }));
		const discovery = within(screen.getByRole("region", { name: "未关联用量的重置券账号" }));
		fireEvent.click(discovery.getByRole("button", { name: "查询未关联用量的重置券账号" }));
		fireEvent.click(await discovery.findByRole("button", { name: /stock@example.com.*凭据 #17.*库存 2/ }));
		fireEvent.click(await screen.findByRole("button", { name: "使用 1 张" }));
		const confirmation = within(screen.getByRole("region", { name: "本次使用详情" }));
		expect(confirmation.getByText("stock@example.com")).toBeTruthy();
		expect(confirmation.getByText("account-a · 凭据 #17 · 工作区 ID：workspace-a")).toBeTruthy();
		expect(vi.mocked(apiModule.api).mock.calls.some(([method]) => method === "POST")).toBe(false);
	});

	it("treats repeated or cross-provider inventory IDs as unknown rather than offering a token", async () => {
		vi.mocked(apiModule.api).mockImplementation(async (_method, path) => {
			if (path === "/quota") return { providers: [{ id: "anthropic", accounts: [
				{ id: "one", credentialId: 17, email: "duplicate@example.com", limits: [] },
				{ id: "two", credentialId: 18, email: "wrong-provider@example.com", limits: [] },
			] }] };
			return { accounts: [
				{ provider: "anthropic", credentialId: 17, token: "first", nextCreditId: "grant", credits: [{ id: "grant" }] },
				{ provider: "anthropic", credentialId: 17, token: "second", nextCreditId: "grant", credits: [{ id: "grant" }] },
				{ provider: "stencil", credentialId: 18, token: "foreign", nextCreditId: "grant", credits: [{ id: "grant" }] },
			] };
		});
		render(<QuotaPage />);
		const provider = await screen.findByTestId("provider-card-anthropic");
		for (const name of [/duplicate@example.com/, /wrong-provider@example.com/]) {
			fireEvent.click(within(provider).getByRole("button", { name }));
			const sheet = within(screen.getByRole("dialog", { name: "重置券" }));
			expect(await sheet.findByText(/未找到与此账号凭据唯一匹配/)).toBeTruthy();
			expect(sheet.queryByRole("button", { name: "使用 1 张" })).toBeNull();
			fireEvent.click(sheet.getByRole("button", { name: "关闭" }));
		}
		expect(vi.mocked(apiModule.api).mock.calls.some(([method]) => method === "POST")).toBe(false);
	});

	it("keeps quota rows but hides reset entries when a trusted report or a retried inventory confirms zero stock", async () => {
		let failed = false;
		vi.mocked(apiModule.api).mockImplementation(async (_method, path) => {
			if (path === "/quota") return {
				reports: [{
					provider: "stencil", metadata: { email: "reported@example.com", credentialId: 44 },
					resetCredits: { availableCount: 0, redeemableCount: 0 }, resetOutcomeUnknown: true,
				}],
				accountsWithoutUsage: [{ provider: "stencil", email: "connected@example.com", credentialId: 45 }],
			};
			if (!failed) {
				failed = true;
				throw new Error("库存查询失败");
			}
			return { accounts: [44, 45].map((credentialId) => ({
				provider: "stencil", credentialId, availableCount: 0, redeemableCount: 0, credits: [],
			})) };
		});
		render(<QuotaPage />);
		const provider = within(await screen.findByTestId("provider-card-stencil"));
		expect(provider.getByText("reported@example.com")).toBeTruthy();
		expect(provider.queryByRole("button", { name: /reported@example.com.*重置券/ })).toBeNull();
		expect(provider.getByRole("alert").textContent).toContain("使用结果未确认");
		fireEvent.click(provider.getByRole("button", { name: /connected@example.com.*库存 未知/ }));
		const sheet = within(await screen.findByRole("dialog", { name: "重置券" }));
		expect((await sheet.findByRole("alert")).textContent).toContain("库存查询失败");
		expect(sheet.queryByText(/使用结果未确认/)).toBeNull();
		expect(provider.queryByRole("button", { name: /reported@example.com.*重置券/ })).toBeNull();
		fireEvent.click(sheet.getByRole("button", { name: "查询最新状态" }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "重置券" })).toBeNull());
		expect(provider.getByText("connected@example.com")).toBeTruthy();
		expect(provider.queryByRole("button", { name: /重置券/ })).toBeNull();
		expect(screen.getByRole("button", { name: "查询未关联用量的重置券账号" })).toBeTruthy();
	});

	it("keeps live-zero stock hidden during provider queries and does not override a newer zero report with old stock", async () => {
		// The mobile ES2021 target does not expose Promise.withResolvers.
		let finishLookup!: (value: ResetList) => void;
		const pendingLookup = new Promise<ResetList>((resolve) => { finishLookup = resolve; });
		const empty = { id: "empty", credentialId: 44, email: "empty@example.com", limits: [] };
		const paused = { id: "paused", credentialId: 45, email: "paused@example.com", limits: [] };
		const firstList = { generatedAt: 2, accounts: [
			{ provider: "stencil", credentialId: 44, availableCount: 0, redeemableCount: 0, credits: [] },
			{ provider: "stencil", credentialId: 45, availableCount: 2, redeemableCount: 0, credits: [] },
		] };
		let queried = false;
		vi.mocked(apiModule.api).mockImplementation(async (_method, path) => {
			if (path === "/quota") return { providers: [{ id: "stencil", accounts: [empty, paused] }] };
			if (path === "/quota?refresh=true") return { providers: [{ id: "stencil", accounts: [
				{ ...empty, fetchedAt: 3 }, { ...paused, fetchedAt: 3, resetCredits: { availableCount: 0 } },
			] }] };
			if (!queried) {
				queried = true;
				return firstList;
			}
			return pendingLookup;
		});
		render(<QuotaPage />);
		const provider = within(await screen.findByTestId("provider-card-stencil"));
		fireEvent.click(provider.getByRole("button", { name: /empty@example.com.*库存 未知/ }));
		const pausedAction = await provider.findByRole("button", { name: /paused@example.com.*库存 2 · 当前可用 0/ });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(provider.queryByRole("button", { name: /empty@example.com.*重置券/ })).toBeNull();
		fireEvent.click(pausedAction);
		expect(provider.queryByRole("button", { name: /empty@example.com.*重置券/ })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "关闭" }));
		fireEvent.click(screen.getByRole("button", { name: "刷新配额" }));
		await waitFor(() => expect(provider.queryByRole("button", { name: /paused@example.com.*重置券/ })).toBeNull());
		await act(async () => { finishLookup(firstList); });
		expect(provider.queryByRole("button", { name: /paused@example.com.*重置券/ })).toBeNull();
		expect(provider.queryByRole("button", { name: /empty@example.com.*重置券/ })).toBeNull();
		expect(provider.queryByText(/库存 0/)).toBeNull();
		expect(vi.mocked(apiModule.api).mock.calls.some(([method]) => method === "POST")).toBe(false);
	});

	it("shows a failed retry instead of falling back to an older zero that live inventory superseded", async () => {
		const banked = { id: "banked", credentialId: 44, email: "banked@example.com", limits: [], fetchedAt: 1,
			resetCredits: { availableCount: 0 } };
		const sibling = { id: "sibling", credentialId: 45, email: "sibling@example.com", limits: [] };
		let queried = false;
		vi.mocked(apiModule.api).mockImplementation(async (_method, path) => {
			if (path === "/quota") return { providers: [{ id: "stencil", accounts: [banked, sibling] }] };
			if (queried) throw new Error("重新查询失败");
			queried = true;
			return { generatedAt: 2, accounts: [
				{ provider: "stencil", credentialId: 44, availableCount: 2, redeemableCount: 0, credits: [] },
				{ provider: "stencil", credentialId: 45, availableCount: 0, redeemableCount: 0, credits: [] },
			] };
		});
		render(<QuotaPage />);
		const provider = within(await screen.findByTestId("provider-card-stencil"));
		expect(provider.queryByRole("button", { name: /banked@example.com.*重置券/ })).toBeNull();
		fireEvent.click(provider.getByRole("button", { name: /sibling@example.com.*重置券/ }));
		const action = await provider.findByRole("button", { name: /banked@example.com.*库存 2/ });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		fireEvent.click(action);
		const sheet = within(await screen.findByRole("dialog", { name: "重置券" }));
		expect((await sheet.findByRole("alert")).textContent).toContain("重新查询失败");
		expect(sheet.getByRole("button", { name: "查询最新状态" })).toBeTruthy();
		expect(provider.getByRole("button", { name: /banked@example.com.*库存 未知/ })).toBeTruthy();
		expect(provider.queryByRole("button", { name: /sibling@example.com.*重置券/ })).toBeNull();
		expect(vi.mocked(apiModule.api).mock.calls.some(([method]) => method === "POST")).toBe(false);
	});

	it.each([
		{ name: "no usage reports", providers: [] },
		{ name: "an ambiguous report with one retained member", providers: [{
			id: "stencil", accounts: [{ id: "ambiguous", credentialIds: [45], email: "usage@example.com", limits: [] }],
		}] },
	])("only hides confirmed empty inventory in discovery with $name", async ({ providers }) => {
		vi.mocked(apiModule.api).mockImplementation(async (_method, path) => {
			if (path === "/quota") return { providers };
			if (path === "/quota/resets?provider=stencil") return { accounts: [{
				provider: "stencil", credentialId: 45, email: "empty@example.com",
				availableCount: 0, redeemableCount: 0, credits: [],
			}, {
				provider: "stencil", credentialId: 46, email: "not-redeemable@example.com",
				availableCount: 2, redeemableCount: 0, credits: [],
			}, {
				provider: "stencil", credentialId: 47, email: "failed@example.com",
				availableCount: 0, redeemableCount: 0, credits: [], error: "库存读取失败",
			}, {
				provider: "stencil", credentialId: 48, email: "unverified@example.com",
				availableCount: 0, redeemableCount: 0, credits: [], blocked: "identity",
			}, {
				provider: "stencil", credentialId: 49, email: "unknown@example.com",
				redeemableCount: 0, credits: [],
			}, {
				provider: "stencil", credentialId: 50, email: "pending-empty@example.com",
				availableCount: 0, redeemableCount: 0, credits: [], blocked: "unknown",
			}] };
			return { accounts: [] };
		});
		render(<QuotaPage />);
		fireEvent.click(await screen.findByRole("button", { name: "查询未关联用量的重置券账号" }));
		if (providers.length) {
			const usage = within(screen.getByTestId("provider-card-stencil"));
			expect(usage.getByRole("button", { name: /usage@example.com.*库存 未知 · 当前可用 未知/ })).toBeTruthy();
			expect(usage.queryByRole("button", { name: /usage@example.com.*凭据 #45/ })).toBeNull();
		}
		const discovery = within(screen.getByRole("region", { name: "未关联用量的重置券账号" }));
		expect(await discovery.findByRole("button", { name: /not-redeemable@example.com.*库存 2 · 当前可用 0/ })).toBeTruthy();
		expect(discovery.queryByText("empty@example.com")).toBeNull();
		expect(discovery.queryByRole("button", { name: /empty@example.com/ })).toBeNull();
		const pending = within(discovery.getByText("pending-empty@example.com").parentElement!);
		expect(pending.getByRole("alert").textContent).toContain("使用结果未确认");
		expect(pending.queryByRole("button")).toBeNull();
		expect(pending.queryByText(/重置券|库存 0/)).toBeNull();
		expect(discovery.getByRole("button", { name: /unverified@example.com.*库存 未知/ })).toBeTruthy();
		expect(discovery.getByRole("button", { name: /unknown@example.com.*库存 未知 · 当前可用 0/ })).toBeTruthy();
		fireEvent.click(discovery.getByRole("button", { name: /failed@example.com.*库存 未知/ }));
		const sheet = within(await screen.findByRole("region", { name: "此账号的重置券" }));
		expect(sheet.getByText("库存读取失败")).toBeTruthy();
		expect(sheet.queryByRole("button", { name: "使用 1 张" })).toBeNull();
	});
});
