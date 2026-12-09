// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as ipc from "../../../lib/ipc";
import { useLanguageStore } from "../../../stores/language";
import { useOmpConfigStore } from "../ompConfigStore";
import { _resetSettingsStore, DEFAULT_SETTINGS, useSettings } from "../store";
import { SessionsSection } from "./SessionsSection";

beforeEach(() => {
	if (typeof globalThis.ResizeObserver === "undefined") {
		globalThis.ResizeObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		} as unknown as typeof ResizeObserver;
	}
	window.localStorage.clear();
	useLanguageStore.setState({ locale: "zh-CN" });
	_resetSettingsStore();
	useSettings.setState({ settings: { ...DEFAULT_SETTINGS, idleSuspendMinutes: 15 }, error: null });
	useOmpConfigStore.setState({ entries: [], loaded: true, loading: false, error: null });
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("SessionsSection idle suspend presets (D1-2)", () => {
	it("shows clear explanation, renders 3/5/10/15 min presets, and respects existing saved custom values", async () => {
		const patchSpy = vi
			.spyOn(ipc, "patchSettings")
			.mockImplementation(async (patch) => ({ ...(useSettings.getState().settings ?? DEFAULT_SETTINGS), ...patch }));

		// Existing saved value (15) is reflected without overwriting it.
		render(<SessionsSection />);
		expect(screen.getByText(/保留最近一屏预览/)).toBeTruthy();
		expect(screen.getByText(/云端提示词缓存键/)).toBeTruthy();

		const group = screen.getByRole("group", { name: "闲置休眠快捷档位" });
		const preset3 = within(group).getByRole("button", { name: "3 分钟" });
		const preset5 = within(group).getByRole("button", { name: "5 分钟" });
		const preset10 = within(group).getByRole("button", { name: "10 分钟" });
		const preset15 = within(group).getByRole("button", { name: "15 分钟" });

		expect(preset15.getAttribute("aria-pressed")).toBe("true");
		expect(preset5.getAttribute("aria-pressed")).toBe("false");
		expect(preset3.className).toContain("whitespace-nowrap");

		fireEvent.click(preset5);
		await waitFor(() => expect(patchSpy).toHaveBeenCalledWith({ idleSuspendMinutes: 5 }));
		await waitFor(() => expect(preset5.getAttribute("aria-pressed")).toBe("true"));
		expect(preset15.getAttribute("aria-pressed")).toBe("false");

		fireEvent.click(preset10);
		await waitFor(() => expect(patchSpy).toHaveBeenCalledWith({ idleSuspendMinutes: 10 }));
	});

	it("preserves non-preset custom saved values without forcing a preset selection", () => {
		useSettings.setState({ settings: { ...DEFAULT_SETTINGS, idleSuspendMinutes: 25 }, error: null });
		render(<SessionsSection />);

		const group = screen.getByRole("group", { name: "闲置休眠快捷档位" });
		for (const btn of within(group).getAllByRole("button")) {
			expect(btn.getAttribute("aria-pressed")).toBe("false");
		}
		const input = screen.getByRole("spinbutton", { name: "闲置多久后休眠（分钟）" }) as HTMLInputElement;
		expect(input.value).toBe("25");
	});
});
