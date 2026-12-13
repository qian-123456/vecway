// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmDialog } from "../../../lib/dialogs";
import { lidControl, type LidConfig, type LidSnapshot } from "../../../lib/ipc";
import { useLanguageStore } from "../../../stores/language";
import { LidModeSection } from "./LidModeSection";

vi.mock("../../../lib/ipc", () => ({ lidControl: vi.fn() }));
vi.mock("../../../lib/dialogs", () => ({ confirmDialog: vi.fn(), errMsg: String }));

const config: LidConfig = {
	mode: "timed", minutes: 60, batteryFloor: 20, lock: true, mute: false, lowPower: false,
	pause: [], keep: [], aggressive: false, hotspot: "", failover: false, preferred: [],
	autoReturn: true, notify: true, bluetooth: true,
};
let current: LidSnapshot;

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubGlobal("ResizeObserver", class {
		observe() {}
		disconnect() {}
	});
	useLanguageStore.getState().setLocale("en-US");
	current = {
		config, active: false, authorized: true, closed: false, battery: 62, until: 0, thermal: "nominal", apps: [],
		ssid: "Home", hotspotSaved: false, location: true, networkNote: "", bluetoothReady: true,
		lastBle: 0, lastLan: 0, note: "", drill: false, ticks: 0, online: null,
	};
	vi.mocked(lidControl).mockImplementation(async (request) => {
		if (request.action === "save") current = { ...current, config: request.config, hotspotSaved: !!request.password || current.hotspotSaved };
		if (request.action === "check") current = { ...current, online: true };
		if (request.action === "rehearse") current = { ...current, active: true, drill: true, until: 1_700_000_301 };
		if (request.action === "stop") current = { ...current, active: false, drill: false };
		return current;
	});
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	useLanguageStore.getState().setLocale("zh-CN");
	window.localStorage.removeItem("ompws:locale");
});

function metric(label: string) {
	return screen.getByRole("definition", { name: label }).textContent;
}

async function openPage() {
	render(<LidModeSection />);
	await screen.findByRole("button", { name: "Start Lid Mode" });
}

describe("desktop lid mode", () => {
	it("shows a short authorization status and keeps scope, recovery, and safety together in Lid Mode help", async () => {
		current = { ...current, authorized: false };
		render(<LidModeSection />);
		await screen.findByRole("button", { name: "Allow Power Control" });
		expect(screen.getByText("Power authorization required")).toBeTruthy();
		expect(screen.queryByRole("tooltip")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "View Lid Mode Help" }));
		const help = await screen.findByRole("tooltip");
		expect(help.textContent).toMatch(/Prevent sleep\s*• Restore sleep\s*• Turn on Low Power Mode on battery\s*• Turn off Low Power Mode on battery/);
		expect(help.textContent).toContain("Previous power settings return");
		expect(help.textContent).toContain("keep it out of bags");
	});

	it("keeps recovery and safety in help when Lid Mode is authorized and idle", async () => {
		await openPage();
		expect(screen.queryByText("Power authorization required")).toBeNull();
		expect(screen.queryByText(/Previous power settings return/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "View Lid Mode Help" }));
		const help = await screen.findByRole("tooltip");
		expect(help.textContent).toContain("Previous power settings return");
		expect(help.textContent).toContain("keep it out of bags");
		expect(help.textContent).not.toContain("Prevent sleep");
	});

	it("reports Internet availability without treating Bluetooth readiness as a phone test", async () => {
		await openPage();
		const details = screen.getByRole("button", { name: "Show Check Details", expanded: false });
		expect(screen.queryByText("Internet")).toBeNull();
		fireEvent.click(details);
		expect(metric("Internet")).toBe("Not tested");
		expect(metric("Bluetooth status")).toBe("Ready");
		expect(metric("Phone · Bluetooth")).toBe("Not tested");
		fireEvent.click(screen.getByRole("button", { name: "Hide Check Details", expanded: true }));
		expect(screen.queryByText("Internet")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Check Mac Status" }));
		await waitFor(() => expect(metric("Internet")).toBe("Available"));
		expect(metric("Phone · Local network")).toBe("Not tested");
		expect(metric("Phone · Bluetooth")).toBe("Not tested");
	});

	it("shows one automatically protected row for a detected service and collapses system apps by default", async () => {
		current = {
			...current,
			apps: [
				{ id: "com.apple.finder", name: "Finder", protected: true, reason: "System or background application" },
				{ id: "dev.proxy", name: "Unprotected instance", protected: false, reason: "" },
				{ id: "DEV.PROXY", name: "Proxy", protected: true, reason: "Agent, terminal, or network service" },
			],
		};
		await openPage();
		expect(screen.getByText("Proxy").closest("details")).toBeNull();
		expect(screen.getByText(/May be running an agent, terminal, proxy, or network service/)).toBeTruthy();
		expect(screen.queryByText("Unprotected instance")).toBeNull();
		expect(screen.queryByRole("combobox", { name: "Proxy" })).toBeNull();
		const systemApps = screen.getByText("System and background apps (1)").closest("details");
		expect(systemApps?.open).toBe(false);
		expect(screen.getByText("Finder").closest("details")).toBe(systemApps);
		expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
	});

	it("shows undetected manual rules and saves rule changes together with the Lid Mode policy", async () => {
		current = {
			...current,
			apps: [
				{ id: "dev.editor", name: "Editor", protected: true, reason: "Kept by your allowlist" },
				{ id: "dev.browser", name: "Browser", protected: false, reason: "" },
			],
			config: { ...config, keep: ["DEV.EDITOR", "dev.offline"] },
		};
		await openPage();
		expect(screen.getByText("Not detected as running.")).toBeTruthy();
		const offline = screen.getByRole<HTMLSelectElement>("combobox", { name: "dev.offline" });
		const editor = screen.getByRole<HTMLSelectElement>("combobox", { name: "Editor" });
		const browser = screen.getByRole<HTMLSelectElement>("combobox", { name: "Browser" });
		expect(offline.value).toBe("keep");
		expect(editor.value).toBe("keep");
		expect(browser.selectedOptions[0].textContent).toBe("Follow Lid Mode (leave running)");
		fireEvent.click(screen.getByRole("switch", { name: "Pause other unprotected apps" }));
		expect(browser.selectedOptions[0].textContent).toBe("Follow Lid Mode (may pause)");
		fireEvent.change(editor, { target: { value: "pause" } });
		fireEvent.change(offline, { target: { value: "default" } });
		fireEvent.change(browser, { target: { value: "keep" } });
		expect(lidControl).not.toHaveBeenCalledWith(expect.objectContaining({ action: "save" }));
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(current.config).toMatchObject({ aggressive: true, keep: ["dev.browser"], pause: ["dev.editor"] }));
	});

	it("sends a new hotspot password only with its save, not when updating later network preferences", async () => {
		await openPage();
		fireEvent.change(screen.getByRole("textbox", { name: "Phone hotspot name" }), { target: { value: "My phone" } });
		const password = screen.getByLabelText<HTMLInputElement>("Hotspot password");
		fireEvent.change(password, { target: { value: "test-only-pass" } });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await screen.findByText("Password saved. Leave blank to keep it.");
		expect(lidControl).toHaveBeenCalledWith({ action: "save", config: { ...config, hotspot: "My phone" }, password: "test-only-pass" });
		expect(password.value).toBe("");
		fireEvent.click(screen.getByRole("switch", { name: "Automatically return to preferred Wi-Fi" }));
		fireEvent.click(screen.getByRole("switch", { name: "Notify me of network changes and problems" }));
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(lidControl).toHaveBeenCalledWith({ action: "save", config: { ...config, hotspot: "My phone", autoReturn: false, notify: false } }));
	});

	it("requires confirmation before the closed-lid connection test and never counts a prior phone check-in", async () => {
		current = { ...current, lastLan: 1_700_000_000 };
		await openPage();
		vi.mocked(confirmDialog).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		fireEvent.click(screen.getByRole("button", { name: "Start Test" }));
		await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Start Test" }).disabled).toBe(false));
		expect(confirmDialog).toHaveBeenCalledWith(expect.stringContaining("up to five minutes"), { title: "Closed-Lid Connection Test", okLabel: "Start Test" });
		expect(lidControl).not.toHaveBeenCalledWith({ action: "rehearse" });
		fireEvent.click(screen.getByRole("button", { name: "Start Test" }));
		await screen.findByText("Waiting for your phone to check in during this test.");
		expect(screen.getByText("Closed-Lid Connection Test in progress")).toBeTruthy();
		expect(screen.getByText(/Scheduled to stop at/)).toBeTruthy();
		current = { ...current, lastLan: 1_700_000_001, closed: true, ticks: 4 };
		fireEvent(window, new Event("focus"));
		await screen.findByText("Your phone checked in during this test. Confirm that it shows the lid is closed, then end the test.");
		expect(screen.getByText("Lid closed")).toBeTruthy();
		vi.mocked(lidControl).mockRejectedValueOnce("Could not restore previous sleep setting");
		fireEvent.click(screen.getByRole("button", { name: "End Test" }));
		await screen.findByText("Could not end the test");
		fireEvent.click(screen.getByRole("button", { name: "End Test" }));
		await screen.findByText("Lid Mode is off");
	});

	it("keeps Stop available when the Mac reports critical heat and surfaces a failed restoration", async () => {
		current = { ...current, active: true, thermal: "critical" };
		render(<LidModeSection />);
		const stop = await screen.findByRole("button", { name: "Stop Lid Mode" });
		expect(screen.getByRole("alert").textContent).toContain("Critical temperature");
		vi.mocked(lidControl).mockRejectedValueOnce("Could not restore previous sleep setting");
		fireEvent.click(stop);
		await screen.findByText("Could not restore previous sleep setting");
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Stop Lid Mode" }).disabled).toBe(false);
	});
});
