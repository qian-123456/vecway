// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OauthUiEvent } from "../../lib/contracts";

const { agyInfo, patchSettings, onProvidersOauth, oauthLoginProviders, oauthLoginStart, oauthLoginCancel, oauthLoginOpenUrl, oauthLoginStatus, reloadProviders, confirmDialog } = vi.hoisted(() => ({
	agyInfo: vi.fn(),
	patchSettings: vi.fn(),
	onProvidersOauth: vi.fn(),
	oauthLoginProviders: vi.fn(),
	oauthLoginStart: vi.fn(),
	oauthLoginCancel: vi.fn(),
	oauthLoginOpenUrl: vi.fn(),
	oauthLoginStatus: vi.fn(async () => null),
	reloadProviders: vi.fn(),
	confirmDialog: vi.fn(),
}));

vi.mock("../../lib/events", () => ({ onProvidersOauth }));
vi.mock("../../lib/dialogs", () => ({ confirmDialog, errMsg: (e: unknown) => String(e) }));
vi.mock("../../lib/ipc", () => ({
	agyInfo,
	patchSettings,
	oauthLoginCancel,
	oauthLoginOpenUrl,
	oauthLoginProviders,
	oauthLoginRespond: vi.fn(),
	oauthLoginStart,
	oauthLoginStatus,
}));
vi.mock("../settings/sections/ProviderBrandLogo", () => ({ ProviderBrandLogo: () => null }));
vi.mock("./store", () => ({ useProviders: (selector: (state: { load: typeof reloadProviders }) => unknown) => selector({ load: reloadProviders }) }));

import { OauthLoginDialog } from "./OauthLoginDialog";
import { tNow } from "../../stores/language";

afterEach(cleanup);

beforeEach(() => {
	vi.clearAllMocks();
	agyInfo.mockResolvedValue(null);
	patchSettings.mockResolvedValue(undefined);
	onProvidersOauth.mockResolvedValue(vi.fn());
	oauthLoginProviders.mockResolvedValue([{ id: "p1", name: "Provider One", available: true }]);
	oauthLoginStart.mockResolvedValue(undefined);
	oauthLoginCancel.mockResolvedValue(undefined);
	reloadProviders.mockResolvedValue(undefined);
	confirmDialog.mockResolvedValue(true);
});

function deferred<T>() {
	// This project targets ES2021; Promise.withResolvers requires ES2024.
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

describe("OauthLoginDialog supplier search", () => {
	beforeEach(() => {
		oauthLoginProviders.mockResolvedValue([
			{ id: "stable-alpha", name: "Display Supplier", available: true, authenticated: true },
			{ id: "second-id", name: "Second Supplier", available: false },
		]);
	});

	it("opens the requested supplier account list without starting authorization", async () => {
		render(<OauthLoginDialog initialProviderQuery="stable-alpha" onClose={() => {}} />);
		await screen.findByText("Display Supplier");
		expect(screen.queryByText("Second Supplier")).toBeNull();
		expect(oauthLoginStart).not.toHaveBeenCalled();
		expect(onProvidersOauth).not.toHaveBeenCalled();
	});

	it("matches trimmed display names and stable IDs case-insensitively without starting OAuth", async () => {
		render(<OauthLoginDialog onClose={() => {}} />);
		await screen.findByText("Display Supplier");
		const search = screen.getByRole("textbox");

		fireEvent.change(search, { target: { value: "  DISPLAY sUPPLIER  " } });
		expect(screen.getByText("Display Supplier")).toBeTruthy();
		expect(screen.queryByText("Second Supplier")).toBeNull();
		expect(screen.getByText(tNow("providers.oauthLoggedIn"))).toBeTruthy();

		fireEvent.change(search, { target: { value: "  SECOND-ID  " } });
		expect(screen.queryByText("Display Supplier")).toBeNull();
		expect(screen.getByRole("button", { name: /Second Supplier/ }).hasAttribute("disabled")).toBe(true);
		expect(oauthLoginStart).not.toHaveBeenCalled();
		expect(onProvidersOauth).not.toHaveBeenCalled();
		expect(oauthLoginCancel).not.toHaveBeenCalled();
	});

	it("shows no results and restores all suppliers through clear and whitespace-only search", async () => {
		render(<OauthLoginDialog onClose={() => {}} />);
		await screen.findByText("Display Supplier");
		const search = screen.getByRole("textbox");
		fireEvent.change(search, { target: { value: "missing supplier" } });
		expect(screen.getByText(tNow("providers.oauthSearchEmpty"))).toBeTruthy();
		expect(screen.queryByText("Display Supplier")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: tNow("components.clearSearch") }));
		expect((search as HTMLInputElement).value).toBe("");
		expect(screen.getByText("Display Supplier")).toBeTruthy();
		expect(screen.getByText("Second Supplier")).toBeTruthy();
		fireEvent.change(search, { target: { value: "   " } });
		expect(screen.getByText("Display Supplier")).toBeTruthy();
		expect(screen.getByText("Second Supplier")).toBeTruthy();
		expect(oauthLoginStart).not.toHaveBeenCalled();
	});

	it("retains the chosen flow across rerenders and the filter when returning to the list", async () => {
		const onClose = vi.fn();
		const { rerender } = render(<OauthLoginDialog onClose={onClose} />);
		await screen.findByText("Display Supplier");
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "stable-alpha" } });
		fireEvent.click(screen.getByRole("button", { name: /Display Supplier/ }));
		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledWith("stable-alpha"));
		rerender(<OauthLoginDialog onClose={onClose} />);
		expect(screen.queryByPlaceholderText(tNow("providers.oauthSearchPlaceholder"))).toBeNull();
		expect(oauthLoginCancel).not.toHaveBeenCalled();
		expect(oauthLoginStart).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByText("上一步"));
		await screen.findByText("Display Supplier");
		expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("stable-alpha");
		expect(screen.queryByText("Second Supplier")).toBeNull();
		expect(oauthLoginCancel).toHaveBeenCalledTimes(1);
		expect(oauthLoginStart).toHaveBeenCalledTimes(1);
	});
});

describe("OauthLoginDialog Antigravity runtime", () => {
	it("shows managed runtime details and switches to local before restarting login", async () => {
		const patch = deferred<void>();
		const cancel = deferred<void>();
		agyInfo.mockResolvedValue({
			useLocalAgy: false,
			effectiveSource: "managed",
			effectivePath: null,
			effectiveVersion: null,
			envOverride: null,
			envOverrideExists: false,
			envOverrideVersion: null,
			localPath: "/usr/local/bin/agy",
			localVersion: "1.5.20",
			managedDir: "/home/u/.omp/antigravity-cli/bin",
			managedPath: null,
			managedVersion: null,
			geminiDir: "/home/u/.omp/antigravity-cli/gemini",
			geminiDirExists: false,
		});
		oauthLoginProviders.mockResolvedValue([{ id: "antigravity-cli", name: "Antigravity", available: true }]);
		patchSettings.mockReturnValue(patch.promise);
		oauthLoginCancel.mockReturnValue(cancel.promise);
		render(<OauthLoginDialog onClose={() => {}} initialProviderId="antigravity-cli" />);

		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledWith("antigravity-cli"));
		expect(await screen.findByText(tNow("providers.oauthAgySourceLine", { source: tNow("providers.oauthAgySourceManaged") }))).toBeTruthy();
		expect(screen.getByText("/home/u/.omp/antigravity-cli/bin")).toBeTruthy();
		expect(screen.getByText(tNow("providers.oauthAgyDirLine", { dir: "/home/u/.omp/antigravity-cli/gemini" }))).toBeTruthy();
		expect(screen.getByText(tNow("providers.oauthAgyPreparingNote"))).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: tNow("providers.oauthAgySwitchLocalBtn", { version: "1.5.20" }) }));
		expect(patchSettings).toHaveBeenCalledWith({ useLocalAgy: true });
		expect(oauthLoginCancel).not.toHaveBeenCalled();
		await act(async () => { patch.resolve(); });
		await waitFor(() => expect(oauthLoginCancel).toHaveBeenCalledTimes(1));
		expect(oauthLoginStart).toHaveBeenCalledTimes(1);
		await act(async () => { cancel.resolve(); });
		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledTimes(2));
		expect(oauthLoginStart).toHaveBeenLastCalledWith("antigravity-cli");
	});
});

describe("OauthLoginDialog listener registration", () => {
	it("unlistens when the dialog unmounts before onProvidersOauth resolves", async () => {
		const unlisten = vi.fn();
		let resolveListen: (fn: () => void) => void = () => {};
		onProvidersOauth.mockReturnValue(new Promise<() => void>((r) => (resolveListen = r)));
		oauthLoginProviders.mockResolvedValue([
			{ id: "p1", name: "Provider One", available: true },
		]);
		oauthLoginStart.mockResolvedValue(undefined);

		const { unmount } = render(<OauthLoginDialog onClose={() => {}} initialProviderId="p1" />);
		await waitFor(() => expect(onProvidersOauth).toHaveBeenCalled());
		unmount();
		await act(async () => {
			resolveListen(unlisten);
		});
		expect(unlisten).toHaveBeenCalledTimes(1);
		expect(oauthLoginStart).not.toHaveBeenCalled();
		expect(screen.queryByText("上一步")).toBeNull();
	});
});

describe("OauthLoginDialog notifications", () => {
	it("shows preparation and preserves the browser action and pending input across updates", async () => {
		let listener!: (event: OauthUiEvent) => void;
		onProvidersOauth.mockImplementation(async (handler) => { listener = handler; return vi.fn(); });
		render(<OauthLoginDialog onClose={() => {}} initialProviderId="p1" />);
		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledTimes(1));

		act(() => listener({ kind: "notify", providerId: "p1", message: "Preparing the Antigravity CLI..." }));
		expect(screen.getByRole("status").textContent).toBe("Preparing the Antigravity CLI...");
		expect(screen.getByRole<HTMLButtonElement>("button", { name: tNow("common.cancel") }).disabled).toBe(false);

		const url = "https://example.test/authorization";
		const launchUrl = "https://example.test/launch";
		act(() => {
			listener({ kind: "openUrl", providerId: "p1", url, launchUrl });
			listener({ kind: "needsInput", providerId: "p1", requestId: "code", title: "Paste authorization code" });
		});
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "code in progress" } });
		act(() => listener({ kind: "notify", providerId: "p1", message: "Waiting for the authorization code" }));

		expect(screen.getByRole("status").textContent).toBe("Waiting for the authorization code");
		expect(screen.getByText(url)).toBeTruthy();
		expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("code in progress");
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.oauthOpenInBrowser") }));
		expect(oauthLoginOpenUrl).toHaveBeenCalledWith(launchUrl);
	});
});

describe("OauthLoginDialog cancellation ownership", () => {
	it("waits for a pending start before cancelling on Back", async () => {
		const start = deferred<void>();
		oauthLoginStart.mockReturnValue(start.promise);
		render(<OauthLoginDialog onClose={() => {}} initialProviderId="p1" />);
		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByText("上一步"));
		expect(oauthLoginCancel).not.toHaveBeenCalled();
		await act(async () => { start.resolve(); });
		await waitFor(() => expect(oauthLoginCancel).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(screen.getByText("Provider One")).toBeTruthy());
		expect(reloadProviders).toHaveBeenCalledTimes(1);
	});

	it("cancels after start settles even when unmounted", async () => {
		const start = deferred<void>();
		oauthLoginStart.mockReturnValue(start.promise);
		const { unmount } = render(<OauthLoginDialog onClose={() => {}} initialProviderId="p1" />);
		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledTimes(1));
		unmount();
		expect(oauthLoginCancel).not.toHaveBeenCalled();
		await act(async () => { start.resolve(); });
		await waitFor(() => expect(oauthLoginCancel).toHaveBeenCalledTimes(1));
		expect(reloadProviders).toHaveBeenCalledTimes(1);
	});

	it("reconciles saved providers when success arrives during cancellation", async () => {
		const cancel = deferred<void>();
		let listener!: (event: OauthUiEvent) => void;
		onProvidersOauth.mockImplementation(async (handler) => { listener = handler; return vi.fn(); });
		oauthLoginCancel.mockReturnValue(cancel.promise);
		render(<OauthLoginDialog onClose={() => {}} initialProviderId="p1" />);
		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByText("上一步"));
		await waitFor(() => expect(oauthLoginCancel).toHaveBeenCalledTimes(1));
		act(() => listener({ kind: "completed", providerId: "p1", ok: true }));
		await act(async () => { cancel.resolve(); });
		await waitFor(() => expect(reloadProviders).toHaveBeenCalledTimes(2));
	});

	it("refreshes once for a normal successful completion", async () => {
		let listener!: (event: OauthUiEvent) => void;
		onProvidersOauth.mockImplementation(async (handler) => { listener = handler; return vi.fn(); });
		render(<OauthLoginDialog onClose={() => {}} initialProviderId="p1" />);
		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledTimes(1));
		act(() => listener({ kind: "completed", providerId: "p1", ok: true }));
		expect(reloadProviders).toHaveBeenCalledTimes(1);
	});

	it("refreshes a late success even after cancellation failed", async () => {
		let listener!: (event: OauthUiEvent) => void;
		onProvidersOauth.mockImplementation(async (handler) => { listener = handler; return vi.fn(); });
		oauthLoginCancel.mockRejectedValueOnce(new Error("cancel failed"));
		render(<OauthLoginDialog onClose={() => {}} initialProviderId="p1" />);
		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByText("上一步"));
		await waitFor(() => expect(screen.getByText("Error: cancel failed")).toBeTruthy());
		act(() => listener({ kind: "completed", providerId: "p1", ok: true }));
		expect(reloadProviders).toHaveBeenCalledTimes(2);
	});

	it("reconciles after a rejected start and still completes cancellation", async () => {
		const start = deferred<void>();
		oauthLoginStart.mockReturnValue(start.promise);
		render(<OauthLoginDialog onClose={() => {}} initialProviderId="p1" />);
		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByText("上一步"));
		await act(async () => { start.reject(new Error("start failed")); });
		await waitFor(() => expect(oauthLoginCancel).toHaveBeenCalledTimes(1));
		expect(reloadProviders).toHaveBeenCalledTimes(1);
	});

	it("keeps the flow retryable and refreshes providers after cancel failure", async () => {
		oauthLoginCancel.mockRejectedValueOnce(new Error("cancel failed"));
		render(<OauthLoginDialog onClose={() => {}} initialProviderId="p1" />);
		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByText("上一步"));
		await waitFor(() => expect(screen.getByText("Error: cancel failed")).toBeTruthy());
		expect(reloadProviders).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByText("上一步"));
		await waitFor(() => expect(oauthLoginCancel).toHaveBeenCalledTimes(2));
	});

	it("keeps the started login cancellable when status hydration fails", async () => {
		oauthLoginStatus.mockRejectedValueOnce(new Error("status failed"));
		render(<OauthLoginDialog onClose={() => {}} initialProviderId="p1" />);
		await waitFor(() => expect(screen.getByText("Error: status failed")).toBeTruthy());
		fireEvent.click(screen.getByText("上一步"));
		await waitFor(() => expect(oauthLoginCancel).toHaveBeenCalledTimes(1));
	});

	it("waits for pending start on confirmed dismissal", async () => {
		const start = deferred<void>();
		const onClose = vi.fn();
		oauthLoginStart.mockReturnValue(start.promise);
		render(<OauthLoginDialog onClose={onClose} initialProviderId="p1" />);
		await waitFor(() => expect(oauthLoginStart).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByLabelText("关闭"));
		await waitFor(() => expect(confirmDialog).toHaveBeenCalled());
		expect(oauthLoginCancel).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
		await act(async () => { start.resolve(); });
		await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
		expect(oauthLoginCancel).toHaveBeenCalledTimes(1);
	});
});
