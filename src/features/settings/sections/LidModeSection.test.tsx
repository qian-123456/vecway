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
	it("keeps the authorization scope and ventilation advice available before authorizing", async () => {
		current = { ...current, authorized: false };
		render(<LidModeSection />);
		await screen.findByRole("button", { name: "Allow Power Control" });
		expect(screen.getByText("Requires access to power settings only.")).toBeTruthy();
		expect(screen.getByText("Lock the screen and keep your Mac ventilated.")).toBeTruthy();
		expect(screen.queryByText(/Prevent sleep/)).toBeNull();
		expect(screen.queryByText(/keep it out of bags/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "View Power Permission Details" }));
		await screen.findByText(/Prevent sleep.*Restore sleep.*Turn on Low Power Mode on battery.*Turn off Low Power Mode on battery/);
		fireEvent.click(screen.getByRole("button", { name: "View Lid Mode Safety Tips" }));
		await screen.findByText(/keep it out of bags/);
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

	it("keeps protected apps immediately without saving unrelated drafts or pausing other apps", async () => {
		current = {
			...current,
			apps: [{ id: "dev.proxy", name: "Proxy", protected: true, reason: "Network proxy" }, { id: "dev.browser", name: "Browser", protected: false, reason: "" }],
			config: { ...config, pause: ["dev.proxy", "dev.browser"] },
		};
		await openPage();
		const minutes = screen.getByRole<HTMLInputElement>("spinbutton", { name: "Run for (minutes)" });
		fireEvent.change(minutes, { target: { value: "90" } });
		fireEvent.click(screen.getByRole("button", { name: "Keep Detected Apps" }));
		await waitFor(() => expect(screen.queryByRole("button", { name: "Keep Detected Apps" })).toBeNull());
		expect(current.config).toMatchObject({ minutes: 60, keep: ["dev.proxy"], pause: ["dev.browser"] });
		expect(minutes.value).toBe("90");
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(current.config).toMatchObject({ minutes: 90, keep: ["dev.proxy"], pause: ["dev.browser"] }));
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

	it("requires confirmation before rehearsal and never counts a prior phone check-in", async () => {
		current = { ...current, lastLan: 1_700_000_000 };
		await openPage();
		vi.mocked(confirmDialog).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		fireEvent.click(screen.getByRole("button", { name: "Start Rehearsal" }));
		await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Start Rehearsal" }).disabled).toBe(false));
		expect(lidControl).not.toHaveBeenCalledWith({ action: "rehearse" });
		fireEvent.click(screen.getByRole("button", { name: "Start Rehearsal" }));
		await screen.findByText("Waiting for your phone to check in during this rehearsal.");
		current = { ...current, lastLan: 1_700_000_001, closed: true, ticks: 4 };
		fireEvent(window, new Event("focus"));
		await screen.findByText("Your phone checked in during this rehearsal. Confirm that it shows the lid is closed, then end the rehearsal.");
		fireEvent.click(screen.getByRole("button", { name: "End Rehearsal" }));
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
