// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { confirmDialog as showConfirmDialog } from "../../../lib/dialogs";

const { confirmDialog, oauthLogout, oauthLoginProviders, ompResetList, ompResetRedeem, ompUsageReport } = vi.hoisted(() => ({
	confirmDialog: vi.fn(),
	oauthLogout: vi.fn(),
	oauthLoginProviders: vi.fn(),
	ompResetList: vi.fn(),
	ompResetRedeem: vi.fn(),
	ompUsageReport: vi.fn(),
}));

vi.mock("../../../lib/dialogs", () => ({ confirmDialog, errMsg: (e: unknown) => String(e) }));
vi.mock("../../../lib/ipc", () => ({ oauthLogout, oauthLoginProviders, ompResetList, ompResetRedeem, ompUsageReport }));
vi.mock("../../../lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../../providers/OauthLoginDialog", () => ({ OauthLoginDialog: () => null }));
vi.mock("../../providers/ProviderDialog", () => ({ ProviderDialog: () => null }));
vi.mock("../../providers/store", () => ({
	useProviders: (sel: (s: unknown) => unknown) =>
		sel({
			rows: [],
			loaded: true,
			load: vi.fn(),
		}),
}));
vi.mock("./ProviderBrandLogo", () => ({ ProviderBrandLogo: () => null }));

import { useLanguageStore } from "../../../stores/language";
import { QuotaAccountSheet, QuotaBar, type AccountSheetProvider } from "./QuotaAccountSheet";
import { QuotaDashboardCard } from "./QuotaDashboardCard";

describe("QuotaDashboardCard", () => {
	afterEach(() => {
		cleanup();
		vi.clearAllMocks();
	});

	it("keeps named organizations but omits the sole Codex workspace ID from the provider summary", async () => {
		useLanguageStore.setState({ locale: "zh-CN" });
		ompUsageReport.mockResolvedValue({
			generatedAt: 1,
			reports: [{
				provider: "anthropic", fetchedAt: 1, limits: [],
				metadata: { email: "org@example.com", orgName: "Research", orgId: "internal-org" },
			}],
			accountsWithoutUsage: [{
				provider: "openai-codex", type: "oauth", email: "codex@example.com", orgName: "plus", orgId: "internal-workspace",
			}],
		});
		render(<QuotaDashboardCard />);
		expect(await screen.findByText("codex@example.com · 登录时套餐：plus")).toBeTruthy();
		expect(screen.getByText("org@example.com · 组织：Research")).toBeTruthy();
		expect(screen.queryByText(/internal-workspace/)).toBeNull();
	});

	it("shows a Codex average progress bar without treating an authorization failure as zero usage", async () => {
		useLanguageStore.setState({ locale: "zh-CN" });
		ompUsageReport.mockResolvedValue({
			generatedAt: 1,
			reports: [9, 100].map((used) => ({
				provider: "openai-codex",
				fetchedAt: 1,
				limits: [{
					id: "openai-codex:primary",
					label: "5 Hours",
					scope: { shared: true },
					window: { id: "5h" },
					amount: { unit: "percent", used },
				}],
			})),
			accountsWithoutUsage: [{ provider: "openai-codex", type: "oauth", usageAuthRejected: 1 }],
		});
		const { container } = render(<QuotaDashboardCard />);
		expect(await screen.findByText("已用 54.5%")).toBeTruthy();
		expect(screen.getByText("2 个账号平均")).toBeTruthy();
		const fill = container.querySelector<HTMLElement>(".h-1.w-full > div");
		expect(fill?.style.width).toBe("54.5%");
		expect(screen.getByText("1 个账号的用量查询授权被拒绝，请重新登录")).toBeTruthy();
	});
});

const provider = {
	providerId: "anthropic",
	brand: { name: "Anthropic", badge: "OAuth", badgeClass: "", color: "#000", progressColor: "#000" },
	reports: [
		{
			fetchedAt: 1,
			limits: [],
			metadata: { email: "a@b.com", planType: "Max" },
		},
	],
	unmetered: [],
} as unknown as AccountSheetProvider;

function setup(onRefresh = vi.fn(), onClose = vi.fn()) {
	render(
		<QuotaAccountSheet
			isOpen
			onClose={onClose}
			provider={provider}
			now={1000}
			refreshing={false}
			onRefresh={onRefresh}
		/>,
	);
	return { onRefresh, onClose };
}

describe("QuotaAccountSheet", () => {
	beforeEach(() => {
		useLanguageStore.setState({ locale: "zh-CN" });
		oauthLoginProviders.mockResolvedValue([{ id: "anthropic", available: true }]);
		oauthLogout.mockResolvedValue(1);
	});
	afterEach(() => {
		cleanup();
		useLanguageStore.setState({ locale: "zh-CN" });
		vi.clearAllMocks();
	});

	it("renders email and plan type", () => {
		setup();
		expect(screen.getByText("a@b.com")).toBeTruthy();
		expect(screen.getByText("套餐：Max")).toBeTruthy();
	});

	it("keeps a single meter and its voucher entry together, with expanded details below", async () => {
		const email = "bartholomew.fitzgerald@northwind-industries-holdings.example.com";
		const title = "EnterpriseModelRequestsAcrossAllWorkspaces";
		const id = 12;
		const creditTitle = "Organization-wide model usage reset voucher";
		ompResetList.mockResolvedValue({ generatedAt: 2, accounts: [{
			provider: "anthropic", credentialId: id, email, availableCount: 2, redeemableCount: 1,
			token: "account-preview", nextCreditId: "grant", credits: [{ id: "grant", title: creditTitle, usable: true }],
		}] });
		render(<QuotaAccountSheet isOpen onClose={vi.fn()} now={1000} refreshing={false} onRefresh={vi.fn()}
			provider={{ ...provider, reports: [{
				provider: "anthropic", fetchedAt: 1, metadata: { credentialId: id, email },
				limits: [{ id: "requests", label: title, amount: { unit: "requests", used: 1_234_567, limit: 10_000_000 } }],
				resetCredits: { availableCount: 2, redeemableCount: 1 },
			}] }} />);

		const account = screen.getByText(email).closest("li")!;
		const summary = within(account).getByRole("list");
		const [meter, voucher] = within(summary).getAllByRole("listitem");
		expect(within(meter).getByText(title)).toBeTruthy();
		expect(within(meter).getByText(/1,234,567.*10,000,000/)).toBeTruthy();
		const entry = within(voucher).getByRole("button", { name: "重置券 2" });
		expect(entry.getAttribute("aria-expanded")).toBe("false");
		expect(within(account).queryByText(/现在可用|重置券数量未知/)).toBeNull();
		expect(within(account).queryByRole("button", { name: "使用 1 张" })).toBeNull();
		expect(ompResetList).not.toHaveBeenCalled();

		fireEvent.click(entry);
		const details = await within(account).findByText(new RegExp(creditTitle));
		const panel = document.getElementById(entry.getAttribute("aria-controls")!);
		expect(entry.getAttribute("aria-expanded")).toBe("true");
		expect(panel?.contains(details)).toBe(true);
		expect(summary.contains(panel)).toBe(false);
		expect(within(panel!).getByText("库存 2 · 现在可用 1")).toBeTruthy();
		expect(within(panel!).queryByText(/到期时间未知|未说明覆盖范围/)).toBeNull();
		expect(within(panel!).getByRole("button", { name: "刷新重置券" })).toBeTruthy();
		expect(within(panel!).getByRole("button", { name: "使用 1 张" })).toBeTruthy();
		fireEvent.click(entry);
		expect(entry.getAttribute("aria-expanded")).toBe("false");
		expect(within(account).queryByText(new RegExp(creditTitle))).toBeNull();
		expect(within(account).queryByRole("button", { name: "使用 1 张" })).toBeNull();
		expect(confirmDialog).not.toHaveBeenCalled();
		expect(ompResetRedeem).not.toHaveBeenCalled();
	});

	it.each([2, 3, 4])("places the unknown-stock voucher after %i meters, sharing the last row only for odd counts", (count) => {
		const email = "layout@example.test";
		const limits = Array.from({ length: count }, (_, index) => ({
			id: `requests-${index}`, label: `Request window ${index + 1}`, amount: { unit: "percent", used: 30 },
		}));
		render(<QuotaAccountSheet isOpen onClose={vi.fn()} now={1000} refreshing={false} onRefresh={vi.fn()}
			provider={{ ...provider, reports: [{
				provider: "anthropic", fetchedAt: 1, metadata: { credentialId: 12, email }, limits,
			}] }} />);

		const account = within(screen.getByText(email).closest("li")!);
		const summary = account.getByRole("list");
		const items = within(summary).getAllByRole("listitem");
		for (const [index, limit] of limits.entries()) {
			expect(within(items[index]).getByText(limit.label)).toBeTruthy();
		}
		const entry = account.getByRole("button", { name: "查看重置券" });
		if (count % 2 === 1) {
			expect(within(items[count]).getByRole("button", { name: "查看重置券" })).toBe(entry);
		} else {
			expect(summary.nextElementSibling).toBe(entry);
		}
		expect(account.queryByText("重置券数量未知")).toBeNull();
		expect(ompResetList).not.toHaveBeenCalled();
	});

	it("keeps a query in the unmetered account row, without attaching an inventory row by email", async () => {
		ompResetList.mockResolvedValue({ accounts: [{
			provider: "anthropic", credentialId: 12, email: "a@b.com", availableCount: 3,
			redeemableCount: 1, token: "other-login", credits: [{ id: "grant", title: "Private grant" }],
		}] });
		render(
			<QuotaAccountSheet isOpen onClose={vi.fn()} now={1000} refreshing={false} onRefresh={vi.fn()}
				provider={{ ...provider, reports: [], unmetered: [{ provider: "anthropic", type: "oauth", email: "a@b.com" }] }} />,
		);
		const row = within(screen.getByText("a@b.com").closest("li")!);
		expect(ompResetList).not.toHaveBeenCalled();
		fireEvent.click(row.getByRole("button", { name: "查看重置券" }));
		await waitFor(() => expect(row.getByRole("button", { name: "刷新重置券" }).hasAttribute("disabled")).toBe(false));
		expect(ompResetList).toHaveBeenCalledTimes(1);
		expect(ompResetList).toHaveBeenCalledWith("anthropic");
		expect(row.getByText(/无法将重置券与此账号可靠匹配/)).toBeTruthy();
		expect(screen.queryByText(/库存 3|Private grant/)).toBeNull();
		expect(screen.queryByRole("button", { name: "使用 1 张" })).toBeNull();
		expect(ompResetRedeem).not.toHaveBeenCalled();
	});

	it("uses uniquely attributed initial stock, keeps unowned counts unknown, and preserves a durable warning without a zero-stock entry", async () => {
		const report = { provider: "anthropic", fetchedAt: 5, limits: [] };
		const zero = { id: "weekly", label: "Request window", amount: { unit: "percent", used: 0 } };
		const reports = [
			{ ...report, limits: [zero], metadata: { credentialId: 12, email: "empty@example.com" }, resetCredits: { availableCount: 0 } },
			{ ...report, limits: [zero], metadata: { credentialId: 13, email: "pending@example.com" }, resetCredits: { availableCount: 0 }, resetOutcomeUnknown: true },
			{ ...report, metadata: { credentialId: 14, email: "paused@example.com" }, resetCredits: { availableCount: 2, redeemableCount: 0 } },
			{ ...report, metadata: { credentialId: 15, credentialIds: [15, 16], email: "merged@example.com" }, resetCredits: { availableCount: 0 } },
		];
		render(<QuotaAccountSheet isOpen onClose={vi.fn()} now={1000} refreshing={false} onRefresh={vi.fn()}
			provider={{ ...provider, reports }} />);
		const row = (name: string) => within(screen.getByText(`${name}@example.com`).closest("li")!);
		for (const name of ["empty", "pending"]) {
			expect(row(name).queryByText(/库存 0|重置券数量未知/)).toBeNull();
			expect(row(name).queryByRole("button", { name: "查看重置券" })).toBeNull();
			const meter = row(name).getByText("Request window").closest("li")!;
			expect(within(meter).getByText("已用 0.0%")).toBeTruthy();
			expect(meter.querySelector("span[aria-hidden='true']")?.childElementCount).toBe(0);
		}
		expect(row("empty").queryByRole("alert")).toBeNull();
		expect(row("pending").getByRole("alert").textContent).toContain("不要重复使用");
		const meterSummary = row("pending").getByRole("list");
		expect(meterSummary.nextElementSibling).toBe(row("pending").getByRole("alert"));
		expect(row("paused").queryByRole("list")).toBeNull();
		expect(row("paused").getByText("已连接，暂无用量数据").nextElementSibling)
			.toBe(row("paused").getByRole("button", { name: "重置券 2" }));
		expect(row("paused").queryByText(/现在可用/)).toBeNull();
		expect(row("merged").getByRole("button", { name: "查看重置券" })).toBeTruthy();
		expect(ompResetList).not.toHaveBeenCalled();
		expect(ompResetRedeem).not.toHaveBeenCalled();
	});

	it("does not keep older inventory visible over a refreshed zero-stock report", async () => {
		const meta = { credentialId: 93, email: "refreshed@example.com" };
		const reports = [{ provider: "anthropic", metadata: meta, fetchedAt: 1, limits: [] }];
		ompResetList.mockResolvedValueOnce({ generatedAt: 2, accounts: [
			{ provider: "anthropic", ...meta, availableCount: 2, redeemableCount: 0, credits: [] },
		] }).mockResolvedValueOnce({ generatedAt: 4, accounts: [
			{ provider: "anthropic", ...meta, availableCount: 0, redeemableCount: 0, credits: [] },
		] });
		const onRefresh = vi.fn();
		const onClose = vi.fn();
		const { rerender } = render(<QuotaAccountSheet isOpen onClose={onClose} now={1000} refreshing={false}
			onRefresh={onRefresh} provider={{ ...provider, reports }} />);
		const row = within(screen.getByText(meta.email).closest("li")!);
		fireEvent.click(row.getByRole("button", { name: "查看重置券" }));
		await row.findByText("库存 2 · 现在可用 0");
		rerender(<QuotaAccountSheet isOpen onClose={onClose} now={1000} refreshing={false}
			onRefresh={onRefresh} provider={{ ...provider, reports: [{ ...reports[0], fetchedAt: 3, resetCredits: { availableCount: 0 } }] }} />);
		expect(row.queryByText(/重置券|库存/)).toBeNull();
		await waitFor(() => expect(ompResetList).toHaveBeenCalledTimes(2));
		expect(row.queryByRole("button", { name: /重置券/ })).toBeNull();
		expect(ompResetRedeem).not.toHaveBeenCalled();
	});

	it("keeps the query and error when newer stock superseded the report's initial zero", async () => {
		const banked = { credentialId: 91, email: "banked@example.com" };
		const sibling = { credentialId: 92, email: "sibling@example.com" };
		const report = { provider: "anthropic", fetchedAt: 1, limits: [] };
		ompResetList.mockResolvedValueOnce({ generatedAt: 2, accounts: [
			{ provider: "anthropic", ...banked, availableCount: 2, redeemableCount: 0, credits: [] },
		] }).mockRejectedValueOnce(new Error("offline"));
		render(<QuotaAccountSheet isOpen onClose={vi.fn()} now={1000} refreshing={false} onRefresh={vi.fn()}
			provider={{ ...provider, reports: [
				{ ...report, metadata: banked, resetCredits: { availableCount: 0 } },
				{ ...report, metadata: sibling },
			] }} />);
		const row = within(screen.getByText(banked.email).closest("li")!);
		expect(row.queryByRole("button", { name: "查看重置券" })).toBeNull();
		const other = within(screen.getByText(sibling.email).closest("li")!);
		fireEvent.click(other.getByRole("button", { name: "查看重置券" }));
		fireEvent.click(await row.findByRole("button", { name: "重置券 2" }));
		await row.findByRole("alert");
		expect(row.getByText("重置券查询失败")).toBeTruthy();
		expect(row.getByRole("button", { name: "刷新重置券" })).toBeTruthy();
		expect(row.queryByText(/库存 0/)).toBeNull();
		expect(ompResetRedeem).not.toHaveBeenCalled();
	});

	it("only attaches grants to the unique reported credential, not to an aggregate that names it", async () => {
		ompResetList.mockResolvedValue({ accounts: [
			{ provider: "anthropic", credentialId: 91, availableCount: 7, redeemableCount: 0, credits: [] },
			{ provider: "anthropic", credentialId: 92, availableCount: 2, redeemableCount: 0, credits: [] },
			{ provider: "anthropic", credentialId: 93, availableCount: 0, redeemableCount: 0, credits: [] },
		] });
		const reports = [
			{ provider: "anthropic", fetchedAt: 1, limits: [], metadata: { email: "aggregate@example.test", credentialId: 91, credentialIds: [91, 92] } },
			{ provider: "anthropic", fetchedAt: 1, limits: [], metadata: { email: "repeated@example.test", credentialId: 92 } },
			{ provider: "anthropic", fetchedAt: 1, limits: [], metadata: { email: "unique@example.test", credentialId: 93, credentialIds: [93] } },
		];
		render(
			<QuotaAccountSheet isOpen onClose={vi.fn()} now={1000} refreshing={false} onRefresh={vi.fn()}
				provider={{ ...provider, reports }} />,
		);
		const aggregate = within(screen.getByText("aggregate@example.test").closest("li")!);
		const repeated = within(screen.getByText("repeated@example.test").closest("li")!);
		const unique = within(screen.getByText("unique@example.test").closest("li")!);
		fireEvent.click(aggregate.getByRole("button", { name: "查看重置券" }));
		await waitFor(() => expect(aggregate.getByRole("button", { name: "刷新重置券" }).hasAttribute("disabled")).toBe(false));
		expect(unique.queryByRole("button", { name: "查看重置券" })).toBeNull();
		expect(unique.queryByText(/库存 0/)).toBeNull();
		expect(aggregate.getByText(/无法将重置券与此账号可靠匹配/)).toBeTruthy();
		expect(repeated.getByRole("button", { name: "查看重置券" })).toBeTruthy();
		expect(screen.queryByText(/库存 [72]/)).toBeNull();
	});

	it("matches an unmetered credential only when it is unique across unmetered and aggregate usage rows", async () => {
		ompResetList.mockResolvedValue({ accounts: [
			{ provider: "anthropic", credentialId: 25, email: "linked@example.test", availableCount: 4, redeemableCount: 1,
				token: "linked-preview", nextCreditId: "grant", credits: [{ id: "grant", title: "Linked grant" }] },
			{ provider: "anthropic", credentialId: 26, availableCount: 9, redeemableCount: 0, credits: [] },
			{ provider: "anthropic", credentialId: 27, availableCount: 8, redeemableCount: 0, credits: [] },
			{ provider: "anthropic", credentialId: 28, availableCount: 0, credits: [] },
			{ provider: "anthropic", credentialId: 29, availableCount: 6, redeemableCount: 0, credits: [] },
			{ provider: "anthropic", credentialId: 30, availableCount: 0, redeemableCount: 0, credits: [] },
		] });
		const unmetered = [
			{ provider: "anthropic", credentialId: 25, credentialIds: [25], email: "linked@example.test" },
			{ provider: "anthropic", credentialId: 26, email: "aggregate-member@example.test" },
			{ provider: "anthropic", credentialId: 27, email: "duplicate-a@example.test" },
			{ provider: "anthropic", credentialId: 27, email: "duplicate-b@example.test" },
			{ provider: "anthropic", credentialId: 28, email: "empty@example.test" },
			{ provider: "anthropic", credentialId: 29, credentialIds: [29, 30], email: "unmetered-aggregate@example.test" },
		];
		const reports = [
			{ provider: "anthropic", fetchedAt: 1, limits: [],
				metadata: { email: "aggregate@example.test", credentialId: 90, credentialIds: [90, 26] } },
			{ provider: "anthropic", fetchedAt: 1, limits: [], metadata: { email: "reported-duplicate@example.test", credentialId: 27 } },
			{ provider: "anthropic", fetchedAt: 1, limits: [], resetCredits: { availableCount: 0 },
				metadata: { email: "unmetered-aggregate-member@example.test", credentialId: 30 } },
		];
		render(
			<QuotaAccountSheet isOpen onClose={vi.fn()} now={1000} refreshing={false} onRefresh={vi.fn()}
				provider={{ ...provider, reports, unmetered }} />,
		);
		const linked = within(screen.getByText("linked@example.test").closest("li")!);
		fireEvent.click(linked.getByRole("button", { name: "查看重置券" }));
		await linked.findByText(/Linked grant/);
		expect(linked.getByText("库存 4 · 现在可用 1")).toBeTruthy();
		expect(linked.getByRole("button", { name: "使用 1 张" })).toBeTruthy();
		const empty = within(screen.getByText("empty@example.test").closest("li")!);
		expect(empty.queryByRole("button", { name: "查看重置券" })).toBeNull();
		expect(empty.queryByText(/库存 0/)).toBeNull();
		for (const email of ["aggregate-member", "duplicate-a", "duplicate-b", "reported-duplicate", "unmetered-aggregate", "unmetered-aggregate-member"]) {
			const row = within(screen.getByText(`${email}@example.test`).closest("li")!);
			expect(row.getByRole("button", { name: "查看重置券" })).toBeTruthy();
		}
		expect(screen.queryByText(/库存 [689]/)).toBeNull();
	});

	it("hides a Codex account's open reset credits when usage authorization is rejected", async () => {
		const { confirmDialog: showConfirmation } = await vi.importActual<{ confirmDialog: typeof showConfirmDialog }>("../../../lib/dialogs");
		confirmDialog.mockImplementationOnce(showConfirmation);
		const account = { provider: "openai-codex", type: "oauth" as const, credentialId: 23, email: "codex@example.test" };
		const sibling = { ...account, credentialId: 24, email: "other@example.test" };
		ompResetList.mockResolvedValue({ generatedAt: 1, accounts: [
			{ ...account, availableCount: 2, redeemableCount: 1, token: "preview", selectedCreditId: "grant",
				credits: [{ id: "grant", title: "Codex grant", usable: true }] },
			{ ...sibling, availableCount: 1, credits: [] },
		] });
		const view = (unmetered: AccountSheetProvider["unmetered"]) => (
			<QuotaAccountSheet isOpen onClose={vi.fn()} now={1000} refreshing={false} onRefresh={vi.fn()}
				provider={{ ...provider, providerId: "openai-codex", reports: [], unmetered }} />
		);
		const { rerender } = render(view([account, sibling]));
		const row = within(screen.getByText(account.email).closest("li")!);
		fireEvent.click(row.getByRole("button", { name: "查看重置券" }));
		await row.findByText(/Codex grant/);
		fireEvent.click(row.getByRole("button", { name: "使用 1 张" }));
		const confirmation = await screen.findByRole("dialog", { name: "确认使用 1 张重置券？" });

		rerender(view([{ ...account, usageAuthRejected: 403, resetOutcomeUnknown: true }, sibling]));
		expect(confirmation.isConnected).toBe(false);
		expect(row.getByText("供应商拒绝了用量查询授权，请重新登录")).toBeTruthy();
		expect(row.queryByRole("button", { name: /重置券/ })).toBeNull();
		expect(row.queryByText(/Codex grant|库存|使用结果未确认/)).toBeNull();
		const siblingEntry = within(screen.getByText(sibling.email).closest("li")!).getByRole("button", { name: "重置券 1" });
		await waitFor(() => expect(siblingEntry.hasAttribute("disabled")).toBe(false));
		expect(ompResetRedeem).not.toHaveBeenCalled();
	});

	it("keeps the full email and plan without displaying a unique Codex account's internal workspace ID", () => {
		const email = "bartholomew.fitzgerald@northwind-industries-holdings.example.com";
		const freeProvider: AccountSheetProvider = {
			...provider,
			providerId: "openai-codex",
			reports: [{
				provider: "openai-codex",
				fetchedAt: 1,
				limits: [],
				metadata: { email, planType: "free", orgName: "plus", orgId: "internal-workspace" },
			}],
		};
		render(<QuotaAccountSheet isOpen onClose={vi.fn()} provider={freeProvider} now={1000} refreshing={false} onRefresh={vi.fn()} />);
		expect(screen.getByText(email)).toBeTruthy();
		expect(screen.getByText("套餐：free")).toBeTruthy();
		expect(screen.queryByText("组织：plus")).toBeNull();
		expect(screen.queryByText(/internal-workspace/)).toBeNull();
	});

	it("hides a unique Codex workspace ID when no report is available", () => {
		const connected: AccountSheetProvider = {
			...provider,
			providerId: "openai-codex",
			reports: [],
			unmetered: [{
				provider: "openai-codex", type: "oauth", email: "a@example.com", orgName: "pro_lite", orgId: "internal-workspace",
			}],
		};
		render(<QuotaAccountSheet isOpen onClose={vi.fn()} provider={connected} now={1000} refreshing={false} onRefresh={vi.fn()} />);
		expect(screen.getByText("a@example.com")).toBeTruthy();
		expect(screen.getByText("登录时套餐：pro_lite")).toBeTruthy();
		expect(screen.getByText("已连接，暂无用量数据")).toBeTruthy();
		expect(screen.queryByText(/internal-workspace/)).toBeNull();
	});

	it("shows full workspace IDs for same-email Codex accounts without changing their sign-out selectors", async () => {
		confirmDialog.mockResolvedValue(true);
		const firstWorkspace = "org-a27a5a31b59b49d3a0527a92b206cd61";
		const secondWorkspace = "org-a27a5a31b59b49d3a0527a92b206cd62";
		const connected: AccountSheetProvider = {
			...provider,
			providerId: "openai-codex",
			reports: [{
				provider: "openai-codex", fetchedAt: 1, limits: [],
				metadata: { email: "same@example.com", accountId: "acct-1", orgId: firstWorkspace },
			}],
			unmetered: [{
				provider: "openai-codex", type: "oauth", email: " SAME@example.com ", accountId: "acct-2", orgId: secondWorkspace,
			}],
		};
		render(<QuotaAccountSheet isOpen onClose={vi.fn()} provider={connected} now={1000} refreshing={false} onRefresh={vi.fn()} />);
		const first = within(screen.getByText(`工作区 ID：${firstWorkspace}`).closest("li")!);
		const second = within(screen.getByText(`工作区 ID：${secondWorkspace}`).closest("li")!);
		expect(first.getByText("same@example.com")).toBeTruthy();
		expect(second.getByText("SAME@example.com")).toBeTruthy();
		expect(second.getByText("已连接，暂无用量数据")).toBeTruthy();
		expect(screen.queryByText(/^组织/)).toBeNull();
		fireEvent.click(second.getByRole("button", { name: "退出登录" }));
		expect(confirmDialog).toHaveBeenCalledWith(expect.stringContaining(`SAME@example.com · 工作区 ID：${secondWorkspace}`), expect.anything());
		await waitFor(() => expect(oauthLogout).toHaveBeenCalledWith("openai-codex", undefined, "acct-2"));
	});

	it("shows unreported account identity without claiming it has no quota or using a shared logout selector", () => {
		const linked = {
			...provider,
			reports: [],
			unmetered: [
				{ provider: "anthropic", type: "oauth", email: "same@example.com", orgName: "Research" },
				{ provider: "anthropic", type: "oauth", email: "same@example.com", orgName: "Personal", usageAuthRejected: 403 },
			],
		};
		render(<QuotaAccountSheet isOpen onClose={vi.fn()} provider={linked} now={1000} refreshing={false} onRefresh={vi.fn()} />);
		const research = within(screen.getByText("组织：Research").closest("li")!);
		expect(research.getByText("same@example.com")).toBeTruthy();
		expect(research.getByText("已连接，暂无用量数据")).toBeTruthy();
		expect(research.getByText("无法唯一识别此授权，不能单独退出")).toBeTruthy();
		expect(research.queryByRole("button", { name: "退出登录" })).toBeNull();
		const personal = within(screen.getByText("组织：Personal").closest("li")!);
		expect(personal.getByText("供应商拒绝了用量查询授权，请重新登录")).toBeTruthy();
		expect(personal.queryByText("已连接，暂无用量数据")).toBeNull();
	});

	it("distinguishes a balance, an unknown meter, a true zero, and a remaining-only reading", () => {
		const reportWithUsage: AccountSheetProvider = {
			...provider,
			reports: [{
				provider: "anthropic",
				fetchedAt: 1,
				metadata: { email: "a@b.com", overageBalanceUsd: -2 },
				limits: [
					{ id: "balance", label: "Balance", scope: { windowId: "balance" }, amount: { unit: "credits", remaining: 0 } },
					{ id: "missing", label: "Missing", amount: { unit: "percent" }, window: { id: "monthly", label: "Monthly" } },
					{ id: "known", label: "Known", amount: { unit: "percent", remainingFraction: 1 } },
					{ id: "rollover", label: "Rollover", amount: { unit: "percent", remaining: 125 } },
				],
			}],
		};
		render(<QuotaAccountSheet isOpen onClose={vi.fn()} provider={reportWithUsage} now={1000} refreshing={false} onRefresh={vi.fn()} />);
		const balanceRow = screen.getByText("Balance").closest("li")!;
		const missingRow = screen.getByText("Missing").closest("li")!;
		const knownRow = screen.getByText("Known").closest("li")!;
		expect(within(balanceRow).getByText("0 点额度")).toBeTruthy();
		expect(within(missingRow).getByText("暂无用量数据")).toBeTruthy();
		expect(balanceRow.querySelector(".w-10")).toBeNull();
		expect(missingRow.querySelector(".w-10")).toBeNull();
		expect(knownRow.querySelector(".w-10")).toBeTruthy();
		expect(within(knownRow).getByText("已用 0.0%")).toBeTruthy();
		expect(within(knownRow).queryByText("剩余 100.0%")).toBeNull();
		expect(knownRow.getAttribute("title")).toBe("已用 0.0%");
		const rolloverRow = screen.getByText("Rollover").closest("li")!;
		expect(within(rolloverRow).getByText("剩余 125.0%")).toBeTruthy();
		expect(rolloverRow.querySelector(".w-10")).toBeNull();
		expect(screen.getByText(/^超额余额/).textContent).toContain("-$2.00");
	});

	it.each([
		{ locale: "zh-CN", normal: "正常", warning: "高用量", exhausted: "已耗尽", regularUsed: "已用 23.5%", exhaustedUsed: "已用 42.0%", reset: "2d 18h 后重置", recovery: "4h 20m 后恢复", soon: "19s 后重置" },
		{ locale: "en-US", normal: "Normal", warning: "High usage", exhausted: "Exhausted", regularUsed: "23.5% used", exhaustedUsed: "42.0% used", reset: "Resets in 2d 18h", recovery: "recovers in 4h 20m", soon: "Resets in 19s" },
	] as const)("$locale: compacts countdowns and labels only exhausted windows", (copy) => {
		useLanguageStore.setState({ locale: copy.locale });
		const now = 1_000;
		const reportWithUsage: AccountSheetProvider = {
			...provider,
			reports: [{
				provider: "anthropic",
				fetchedAt: 1,
				limits: [
					{
						id: "regular",
						label: "Regular requests",
						amount: { unit: "percent", used: 23.5 },
						window: { id: "7d", label: "7d", durationMs: 604_800_000, resetsAt: now + 237_600_000 },
					},
					{
						id: "high",
						label: "Model requests",
						amount: { unit: "percent", used: 87 },
						window: { id: "5h", label: "5h", durationMs: 18_000_000, resetsAt: now + 19_000 },
					},
					{
						id: "exhausted",
						label: "SharedEnterpriseModelRequestsAcrossAllWorkspaces",
						amount: { unit: "percent", used: 42 },
						status: "exhausted",
						window: { id: "1d", label: "1d", durationMs: 86_400_000, resetsAt: now + 15_600_000 },
					},
				],
			}],
		};
		render(<QuotaAccountSheet isOpen onClose={vi.fn()} provider={reportWithUsage} now={now} refreshing={false} onRefresh={vi.fn()} />);
		const regular = within(screen.getByText("Regular requests").closest("li")!);
		const high = within(screen.getByText("Model requests").closest("li")!);
		const exhausted = within(screen.getByText("SharedEnterpriseModelRequestsAcrossAllWorkspaces").closest("li")!);
		expect(regular.queryByText(copy.normal)).toBeNull();
		expect(regular.getByText(copy.regularUsed)).toBeTruthy();
		expect(regular.getByText(copy.reset)).toBeTruthy();
		expect(high.queryByText(copy.warning)).toBeNull();
		expect(high.getByText(copy.soon)).toBeTruthy();
		expect(exhausted.getByText(copy.exhausted)).toBeTruthy();
		expect(exhausted.getByText(copy.exhaustedUsed)).toBeTruthy();
		expect(exhausted.getByText(copy.recovery)).toBeTruthy();
	});

	it("shows the shared sync time once and keeps older account sync times", () => {
		const now = 3_600_000;
		const mixedProvider: AccountSheetProvider = {
			...provider,
			reports: [
				{ provider: "anthropic", fetchedAt: now, limits: [], metadata: { email: "latest@example.com" } },
				{ provider: "anthropic", fetchedAt: now, limits: [], metadata: { email: "same@example.com" } },
				{ provider: "anthropic", fetchedAt: now - 300_000, limits: [], metadata: { email: "older@example.com" } },
			],
		};
		render(<QuotaAccountSheet isOpen onClose={vi.fn()} provider={mixedProvider} now={now} refreshing={false} onRefresh={vi.fn()} />);
		expect(screen.getByText("用量更新于 刚刚同步")).toBeTruthy();
		expect(screen.queryByText("刚刚同步")).toBeNull();
		const older = within(screen.getByText("older@example.com").closest("li")!);
		expect(older.getByText("5 分钟前同步")).toBeTruthy();
	});

	it("logs out after confirm and refreshes", async () => {
		confirmDialog.mockResolvedValue(true);
		const { onRefresh } = setup();
		fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
		expect(confirmDialog).toHaveBeenCalled();
		await waitFor(() => expect(oauthLogout).toHaveBeenCalledWith("anthropic", "a@b.com", undefined));
		await waitFor(() => expect(onRefresh).toHaveBeenCalled());
	});

	it("does nothing when canceled", async () => {
		confirmDialog.mockResolvedValue(false);
		setup();
		fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
		await waitFor(() => expect(confirmDialog).toHaveBeenCalled());
		expect(oauthLogout).not.toHaveBeenCalled();
	});

	it("shows 添加账号 in footer", async () => {
		setup();
		expect(await screen.findByRole("button", { name: "添加账号" })).toBeTruthy();
	});
	it("clears all provider credentials only after explicit confirmation", async () => {
		confirmDialog.mockResolvedValue(true);
		const onClose = vi.fn();
		const onRefresh = vi.fn();
		render(
			<QuotaAccountSheet
				isOpen
				onClose={onClose}
				provider={provider}
				now={1000}
				refreshing={false}
				onRefresh={onRefresh}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: "清除全部授权" }));
		await waitFor(() => expect(oauthLogout).toHaveBeenCalledWith("anthropic", null, null, true));
		expect(onClose).toHaveBeenCalled();
		expect(onRefresh).toHaveBeenCalled();
	});

	it("does not clear all credentials when the user cancels", async () => {
		confirmDialog.mockResolvedValue(false);
		setup();
		fireEvent.click(screen.getByRole("button", { name: "清除全部授权" }));
		await waitFor(() => expect(confirmDialog).toHaveBeenCalled());
		expect(oauthLogout).not.toHaveBeenCalled();
	});


	it("handles multi-account logout without closing sheet until last account", async () => {
		confirmDialog.mockResolvedValue(true);
		const multiProvider = {
			...provider,
			reports: [
				{ fetchedAt: 1, limits: [], metadata: { email: "same@b.com", accountId: "acct-1", planType: "Pro" } },
				{ fetchedAt: 1, limits: [], metadata: { email: "same@b.com", accountId: "acct-2", planType: "Max" } },
			],
		} as unknown as AccountSheetProvider;
		const onRefresh = vi.fn();
		const onClose = vi.fn();
		render(
			<QuotaAccountSheet
				isOpen
				onClose={onClose}
				provider={multiProvider}
				now={1000}
				refreshing={false}
				onRefresh={onRefresh}
			/>,
		);
		const account = within(screen.getByText("acct-1").closest("li")!);
		fireEvent.click(account.getByRole("button", { name: "退出登录" }));
		await waitFor(() => expect(oauthLogout).toHaveBeenCalledWith("anthropic", undefined, "acct-1"));
		expect(onClose).not.toHaveBeenCalled();
		expect(onRefresh).toHaveBeenCalled();
	});
});

describe("QuotaBar", () => {
	afterEach(() => {
		cleanup();
	});

	it("renders an empty full-width contrast track without a fill stub at 0%", () => {
		const { container } = render(
			<QuotaBar
				label="7 天"
				usedPct={0}
				statusText="已用 0.0%"
				caption="6 天 23 小时后重置"
				tone="neutral"
				brandColor="#10A37F"
			/>,
		);
		const track = container.querySelector(".h-1.w-full");
		expect(track).toBeTruthy();
		expect(track?.className).toContain("bg-[var(--track-bg)]");
		expect(track?.children).toHaveLength(0);
	});

	it("preserves a 1.5% minimum pill for small positive usage and clamps over 100%", () => {
		const { container, rerender } = render(
			<QuotaBar
				label="7 天"
				usedPct={0.4}
				statusText="已用 0.4%"
				tone="neutral"
				brandColor="#10A37F"
			/>,
		);
		const fill = container.querySelector(".h-1.w-full > div") as HTMLElement | null;
		expect(fill).toBeTruthy();
		expect(fill?.style.width).toBe("1.5%");

		rerender(
			<QuotaBar
				label="5 小时"
				usedPct={120}
				statusText="100% 耗尽"
				tone="rose"
				brandColor="#10A37F"
			/>,
		);
		const clamped = container.querySelector(".h-1.w-full > div") as HTMLElement | null;
		expect(clamped?.style.width).toBe("100%");
	});
});
