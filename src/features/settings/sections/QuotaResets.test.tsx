// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ompResetRedeem as nativeRedeem } from "../../../lib/ipc";
import { useLanguageStore } from "../../../stores/language";
import { QuotaResetInventory, QuotaResets } from "./QuotaResets";

const { confirmDialog, ompResetList, ompResetRedeem } = vi.hoisted(() => ({
	confirmDialog: vi.fn(), ompResetList: vi.fn(), ompResetRedeem: vi.fn(),
}));
vi.mock("../../../lib/dialogs", () => ({ confirmDialog }));
vi.mock("../../../lib/ipc", () => ({ ompResetList, ompResetRedeem }));
vi.mock("../../../lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const account = {
	provider: "anthropic", credentialId: 12, email: "same@example.test", accountId: "member-b", orgId: "team-b", orgName: "Shared Team",
	availableCount: 3, redeemableCount: 1, nextCreditId: "grant", token: "preview-b",
	credits: [{ id: "grant", usable: true, clears: ["anthropic:5h"], expiresAt: "2037-03-05T10:00:00Z" }],
};

function setup() {
	const refresh = vi.fn();
	render(
		<QuotaResetInventory providerId="anthropic" onRefresh={refresh}>
			<div aria-label="Team A"><QuotaResets rowKey="a" credentialId={11} label="same@example.test · Team A" /></div>
			<div aria-label="Team B"><QuotaResets rowKey="b" credentialId={12}
				identity={{ email: "Same@example.test", accountId: "member-b", orgId: "team-b" }}
				label="same@example.test · Team B" /></div>
		</QuotaResetInventory>,
	);
	const rowA = within(screen.getByLabelText("Team A"));
	const rowB = within(screen.getByLabelText("Team B"));
	fireEvent.click(rowB.getByRole("button", { name: "查看重置券" }));
	return { refresh, rowA, rowB };
}

describe("QuotaResets", () => {
	beforeEach(() => {
		useLanguageStore.setState({ locale: "zh-CN" });
		ompResetList.mockResolvedValue({ generatedAt: 1, accounts: [account] });
	});
	afterEach(() => {
		cleanup();
		vi.resetAllMocks();
	});

	it("previews inventory and only spends the explicitly selected same-email credential after confirmation", async () => {
		ompResetList.mockResolvedValueOnce({ generatedAt: 1, accounts: [
			{ ...account, credentialId: 11, orgId: "team-a", token: "preview-a", availableCount: 7,
				credits: [{ id: "grant", title: "Team A private grant" }] },
			account,
		] }).mockResolvedValueOnce({ generatedAt: 2, accounts: [
			{ ...account, availableCount: 0, redeemableCount: 0, token: undefined, credits: [] },
		] });
		confirmDialog.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		ompResetRedeem.mockResolvedValue({ status: "applied" });
		const { refresh, rowA, rowB } = setup();
		const button = await rowB.findByRole("button", { name: "使用 1 张" });
		expect(rowA.getByRole("button", { name: "重置券 7" }).getAttribute("aria-expanded")).toBe("false");
		expect(rowA.queryByText(/现在可用/)).toBeNull();
		expect(rowB.getByText("库存 3 · 现在可用 1")).toBeTruthy();
		expect(rowB.getByText(/覆盖 5h · 到期/)).toBeTruthy();
		expect(screen.queryByText("Team A private grant")).toBeNull();
		expect(rowA.queryByRole("button", { name: "使用 1 张" })).toBeNull();
		expect(ompResetRedeem).not.toHaveBeenCalled();
		expect(screen.queryByRole("alert")).toBeNull();
		fireEvent.click(button);
		await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
		const [message, options] = confirmDialog.mock.calls[0];
		expect(message).toContain("账号：same@example.test · Team B");
		expect(message).toContain("库存确认的目标：anthropic/12 · same@example.test · member-b · Shared Team · team-b");
		expect(message).not.toContain("Team A");
		expect(message).toContain("库存 3 · 现在可用 1");
		expect(message).toContain("覆盖 5h");
		expect(message).toContain("执行时为此账号选择");
		expect(message).not.toContain("2037");
		expect(message).toContain("额度可能会丢失");
		expect(options.danger).toBe(true);
		expect(ompResetRedeem).not.toHaveBeenCalled();
		expect(screen.queryByRole("alert")).toBeNull();
		fireEvent.click(button);
		fireEvent.click(button);
		await rowB.findByText("额度重置已完成。");
		expect(ompResetRedeem).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(rowB.queryByRole("button")).toBeNull());
		expect(rowB.queryByText(/库存 0/)).toBeNull();
		expect(rowB.getByRole("status").textContent?.trim()).toBe("额度重置已完成。");
		expect(rowA.getByRole("button", { name: "查看重置券" })).toBeTruthy();
		expect(ompResetRedeem).toHaveBeenCalledWith({ token: "preview-b", confirmed: true });
		expect(ompResetList).toHaveBeenCalledTimes(2);
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("does not spend if the selected row loses its credential identity while confirmation is open", async () => {
		let resolveConfirmation!: (confirmed: boolean) => void;
		confirmDialog.mockReturnValue(new Promise<boolean>((resolve) => { resolveConfirmation = resolve; }));
		const refresh = vi.fn();
		const row = (credentialId?: number) => (
			<QuotaResetInventory providerId="anthropic" onRefresh={refresh}>
				<QuotaResets rowKey="b" credentialId={credentialId} label="same@example.test" />
			</QuotaResetInventory>
		);
		const view = render(row(12));
		fireEvent.click(screen.getByRole("button", { name: "查看重置券" }));
		fireEvent.click(await screen.findByRole("button", { name: "使用 1 张" }));
		expect(confirmDialog).toHaveBeenCalledTimes(1);
		view.rerender(row());
		await act(async () => resolveConfirmation(true));
		expect(screen.getByText(/无法将重置券与此账号可靠匹配/)).toBeTruthy();
		expect(ompResetRedeem).not.toHaveBeenCalled();
	});

	it("reports a pre-dispatch failure without locking the account against a fresh preview", async () => {
		const { ompResetRedeem: redeemViaIpc } = await vi.importActual<{ ompResetRedeem: typeof nativeRedeem }>("../../../lib/ipc");
		vi.stubGlobal("__TAURI_INTERNALS__", {
			invoke: vi.fn().mockRejectedValue("Command omp_reset_redeem not found"),
		});
		try {
			confirmDialog.mockResolvedValue(true);
			ompResetRedeem.mockImplementationOnce(redeemViaIpc);
			const { rowB } = setup();
			fireEvent.click(await rowB.findByRole("button", { name: "使用 1 张" }));
			expect((await rowB.findByRole("status")).textContent).toContain("未提交重置请求");
			expect(rowB.queryByRole("alert")).toBeNull();
			expect(screen.queryByText(/不要重复使用/)).toBeNull();
			ompResetList.mockResolvedValueOnce({ generatedAt: 2, accounts: [{ ...account, token: "fresh-preview" }] });
			fireEvent.click(rowB.getByRole("button", { name: "刷新重置券" }));
			expect(await rowB.findByRole("button", { name: "使用 1 张" })).toBeTruthy();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("does not carry an unknown result over to a different identity in the same credential row", async () => {
		confirmDialog.mockResolvedValue(true);
		ompResetRedeem.mockRejectedValue(new Error("disconnected"));
		const refresh = vi.fn();
		const viewFor = (identity: typeof account) => (
			<QuotaResetInventory providerId="anthropic" onRefresh={refresh}>
				<QuotaResets rowKey="credential-12" credentialId={12} label={identity.email} identity={identity} />
			</QuotaResetInventory>
		);
		const view = render(viewFor(account));
		fireEvent.click(screen.getByRole("button", { name: "查看重置券" }));
		fireEvent.click(await screen.findByRole("button", { name: "使用 1 张" }));
		await screen.findByText(/不要重复使用/);
		const replacement = { ...account, accountId: "member-c", token: "replacement-preview" };
		view.rerender(viewFor(replacement));
		expect(screen.queryByText(/不要重复使用/)).toBeNull();
		ompResetList.mockResolvedValueOnce({ generatedAt: 2, accounts: [replacement] });
		fireEvent.click(screen.getByRole("button", { name: "刷新重置券" }));
		expect(await screen.findByRole("button", { name: "使用 1 张" })).toBeTruthy();
	});

	it("does not turn a lost response into another spend or report failure as zero stock", async () => {
		confirmDialog.mockResolvedValue(true);
		ompResetRedeem.mockRejectedValue(new Error("disconnected"));
		const { refresh } = setup();
		fireEvent.click(await screen.findByRole("button", { name: "使用 1 张" }));
		await screen.findByText(/不要重复使用/);
		expect(screen.queryByRole("button", { name: "使用 1 张" })).toBeNull();
		expect(refresh).not.toHaveBeenCalled();
		expect(ompResetList).toHaveBeenCalledTimes(1);
		ompResetList.mockResolvedValueOnce({ generatedAt: 3, accounts: [
			{ ...account, token: undefined, error: "Discovery failed", availableCount: 0, redeemableCount: 0, credits: [] },
		] });
		fireEvent.click(screen.getByRole("button", { name: "刷新重置券" }));
		await screen.findByText("Discovery failed");
		expect(screen.getByText("重置券查询失败")).toBeTruthy();
		expect(screen.queryByText(/库存 0/)).toBeNull();
		expect(ompResetRedeem).toHaveBeenCalledTimes(1);
	});

	it("hides live zero stock after a lost spend response but keeps its warning", async () => {
		confirmDialog.mockResolvedValue(true);
		ompResetRedeem.mockRejectedValue(new Error("disconnected"));
		const { rowB } = setup();
		fireEvent.click(await rowB.findByRole("button", { name: "使用 1 张" }));
		await rowB.findByRole("alert");
		ompResetList.mockResolvedValueOnce({ generatedAt: 3, accounts: [
			{ ...account, availableCount: 0, redeemableCount: 0, token: undefined, blocked: "unknown", credits: [] },
		] });
		fireEvent.click(rowB.getByRole("button", { name: "刷新重置券" }));
		await waitFor(() => expect(rowB.queryByRole("button")).toBeNull());
		expect(rowB.queryByText(/库存 0/)).toBeNull();
		expect(rowB.getByRole("alert").textContent).toContain("不要重复使用");
		expect(ompResetRedeem).toHaveBeenCalledTimes(1);
	});

	it("rejects duplicate inventory credential IDs even if both rows advertise an offer", async () => {
		ompResetList.mockResolvedValueOnce({ generatedAt: 1, accounts: [
			account, { ...account, token: "wrong-preview", email: "other@example.test" },
		] });
		const { rowB } = setup();
		await rowB.findByText(/无法将重置券与此账号可靠匹配/);
		expect(rowB.getByRole("button", { name: "查看重置券" })).toBeTruthy();
		expect(rowB.queryByText(/库存 3/)).toBeNull();
		expect(rowB.queryByRole("button", { name: "使用 1 张" })).toBeNull();
		expect(screen.queryByText("other@example.test")).toBeNull();
	});

	it.each([
		{ email: "other@example.test" },
		{ accountId: "other-member" },
		{ orgId: "same-name-other-team" },
		{ orgId: undefined },
	])("withholds inventory and spending on conflicting login identity %j", async (conflict) => {
		ompResetList.mockResolvedValueOnce({ generatedAt: 1, accounts: [{ ...account, ...conflict }] });
		const { rowB } = setup();
		await rowB.findByText(/无法将重置券与此账号可靠匹配/);
		expect(rowB.getByRole("button", { name: "查看重置券" })).toBeTruthy();
		expect(rowB.queryByText("库存 3 · 现在可用 1")).toBeNull();
		expect(rowB.queryByRole("button", { name: "使用 1 张" })).toBeNull();
		expect(ompResetRedeem).not.toHaveBeenCalled();
	});

	it.each([
		{ availableCount: undefined, counts: "现在可用 0" },
		{ availableCount: 3, counts: "库存 3 · 现在可用 0" },
	])("keeps unusable grants visible and read-only when stock is $availableCount", async ({ availableCount, counts }) => {
		ompResetList.mockResolvedValueOnce({ generatedAt: 1, accounts: [
			{ ...account, token: undefined, availableCount, redeemableCount: 0, unavailableReason: "cooldown until 2037-03-05",
				credits: [{ id: "grant", title: "Paused grant", usable: false, clears: ["anthropic:"], expiresAt: "invalid" }] },
		] });
		const { rowB } = setup();
		await rowB.findByText(counts);
		expect(rowB.getByText("Paused grant · 暂不可用")).toBeTruthy();
		expect(rowB.queryByText(/未知|覆盖|到期/)).toBeNull();
		expect(rowB.getByText("cooldown until 2037-03-05")).toBeTruthy();
		expect(rowB.queryByRole("button", { name: "使用 1 张" })).toBeNull();
	});

	it("keeps the query available when zero stock cannot be tied to a verified identity", async () => {
		ompResetList.mockResolvedValueOnce({ generatedAt: 1, accounts: [
			{ ...account, availableCount: 0, redeemableCount: 0, blocked: "identity", token: undefined, credits: [] },
		] });
		const { rowB } = setup();
		await rowB.findByText(/无法唯一确认登录凭据/);
		const entry = rowB.getByRole("button", { name: "查看重置券" });
		fireEvent.click(entry);
		expect(entry.getAttribute("aria-expanded")).toBe("false");
		expect(rowB.queryByText(/无法唯一确认登录凭据/)).toBeNull();
	});

	it("reports a failed provider query without presenting an empty inventory and can retry from the row", async () => {
		ompResetList.mockRejectedValueOnce(new Error("offline"));
		const { rowB } = setup();
		await rowB.findByRole("alert");
		expect(rowB.getByText("重置券查询失败")).toBeTruthy();
		expect(rowB.queryByText(/不要重复使用/)).toBeNull();
		expect(rowB.queryByText(/库存 0/)).toBeNull();
		fireEvent.click(rowB.getByRole("button", { name: "刷新重置券" }));
		await rowB.findByText("库存 3 · 现在可用 1");
	});
});
