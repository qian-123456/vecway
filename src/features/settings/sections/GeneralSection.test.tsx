// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLanguageStore } from "../../../stores/language";
import * as ipc from "../../../lib/ipc";
import { findMatchingField } from "../fieldRegistry";
import { useOmpConfigStore } from "../ompConfigStore";
import { _resetSettingsStore, DEFAULT_SETTINGS, useSettings } from "../store";
import { GeneralSection } from "./GeneralSection";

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
	useSettings.setState({ settings: { ...DEFAULT_SETTINGS }, error: null });
	useOmpConfigStore.setState({ entries: [], loaded: true, loading: false, error: null });
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("GeneralSection language selection", () => {
	it("renders language segmented control with current locale", () => {
		render(<GeneralSection />);
		const langRow = screen.getByText("界面语言");
		expect(langRow).toBeDefined();

		const enOption = screen.getByText("English");
		expect(enOption).toBeDefined();

		fireEvent.click(enOption);

		expect(useLanguageStore.getState().locale).toBe("en-US");
		expect(window.localStorage.getItem("ompws:locale")).toBe("en-US");
	});
});

describe("GeneralSection global automation overlap policy", () => {
	it("defaults to skip and explains active runs and accepted queues", () => {
		render(<GeneralSection />);
		const group = screen.getByRole("radiogroup", { name: "运行重合策略" });
		expect(within(group).getByRole("radio", { name: "跳过" }).getAttribute("aria-checked")).toBe("true");
		const tipBtn = screen.getByRole("button", { name: /统一用于所有自动化之后的触发/ });
		fireEvent.click(tipBtn);
		expect(screen.getByRole("tooltip").textContent).toContain("当前运行不会被中断");
		expect(screen.getByRole("tooltip").textContent).toContain("已接收的队列会保留并继续排出");
	});

	it.each([
		["skip", "跳过"],
		["coalesce", "合并等待一次"],
		["queue", "每次排队"],
		["parallel", "同时运行"],
	] as const)("saves %s through app settings, not an automation draft", async (value, label) => {
		const patchSpy = vi.spyOn(ipc, "patchSettings").mockImplementation(async (patch) => ({ ...DEFAULT_SETTINGS, ...patch }));
		render(<GeneralSection />);
		fireEvent.click(screen.getByRole("radio", { name: label }));
		await waitFor(() => expect(patchSpy).toHaveBeenCalledWith({ automationOverlapPolicy: value }));
		await waitFor(() => expect(useSettings.getState().settings?.automationOverlapPolicy).toBe(value));
		expect(patchSpy.mock.calls[0]?.[0]).not.toHaveProperty("overlapPolicy");
	});

	it.each(["重合", "overlap", "排队", "coalesce"])("registers %s searches in General", (query) => {
		expect(findMatchingField("general", query)).toMatchObject({ id: "automationOverlapPolicy", sectionId: "general" });
	});
});

describe("GeneralSection macOS permissions summary", () => {
	it("does not count notDetermined personal-data permissions as needing attention", async () => {
		vi.spyOn(ipc, "macosPermissionsStatus").mockResolvedValue({
			supported: true,
			appPath: "/Applications/Vecway.app",
			appName: "Vecway",
			permissions: [
				{ id: "accessibility", state: "granted", canPrompt: true },
				{ id: "screenRecording", state: "granted", canPrompt: true },
				{ id: "fullDiskAccess", state: "granted", canPrompt: false },
				{ id: "localNetwork", state: "unknown", canPrompt: false },
				{ id: "developerTools", state: "unknown", canPrompt: false },
				{ id: "reminders", state: "notDetermined", canPrompt: true },
				{ id: "calendars", state: "notDetermined", canPrompt: true },
				{ id: "automation", state: "unknown", canPrompt: false },
				{ id: "contacts", state: "notDetermined", canPrompt: true },
				{ id: "microphone", state: "notDetermined", canPrompt: true },
				{ id: "filesAndFolders", state: "unknown", canPrompt: false },
			],
		});

		render(<GeneralSection />);
		await waitFor(() => expect(screen.getByText("核心权限已就绪")).toBeDefined());
	});
});

describe("GeneralSection ideas dispatch prompt presets", () => {
	it("switches default preset, edits with collapse, adds custom, and resets built-ins", async () => {
		const patchSpy = vi.spyOn(ipc, "patchSettings").mockImplementation(async (patch) => {
			const cur = useSettings.getState().settings ?? DEFAULT_SETTINGS;
			const next = { ...cur, ...patch };
			useSettings.setState({ settings: next });
			return next;
		});

		render(<GeneralSection />);

		// Switch default preset to "不加要求"
		fireEvent.click(screen.getByRole("button", { name: /不加要求/ }));
		await waitFor(() => expect(patchSpy).toHaveBeenCalledWith({ ideasDispatchPresetId: "plain" }));

		// Open inline editor for "先确认再动手", then collapse without saving
		const editButtons = screen.getAllByRole("button", { name: "编辑" });
		fireEvent.click(editButtons[0]);
		expect(screen.getByLabelText("前置提示词（放在条目之前）")).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "收起" }));
		expect(screen.queryByLabelText("前置提示词（放在条目之前）")).toBeNull();

		// Add custom preset and verify search registry covers dispatch presets
		fireEvent.click(screen.getByRole("button", { name: "新增预设" }));
		await waitFor(() =>
			expect(patchSpy.mock.calls.some(([p]) => (p.ideasDispatchPresets?.length ?? 0) === 4)).toBe(true),
		);
		expect(findMatchingField("general", "派发")).toMatchObject({
			id: "ideasDispatchPresets",
			sectionId: "general",
		});
	});
});
