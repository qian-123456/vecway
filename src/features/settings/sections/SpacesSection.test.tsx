// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceConfig, SpaceTemplateParts } from "../../../lib/contracts";
import * as ipc from "../../../lib/ipc";
import { useLanguageStore } from "../../../stores/language";
import { _resetSettingsStore, DEFAULT_SETTINGS, useSettings } from "../store";
import { buildSpacePromptAssistDraft } from "./spacePromptAi";
import { SpacesSection } from "./SpacesSection";

const BUILTIN_CODE: SpaceConfig = {
	id: "code",
	name: "Code",
	icon: "terminal",
	builtin: true,
	hasProjects: true,
	useDefaultPrompt: true,
	promptHeader: "Code header",
	promptMiddle: null,
	engineeringFooter: true,
	promptEngineeringFooter: null,
	promptFooter: "General footer",
	promptSubagentHandoff: null,
	defaultModel: null,
	defaultThinking: null,
	defaultApprovalMode: null,
};

const BUILTIN_WORK: SpaceConfig = {
	id: "work",
	name: "Work",
	icon: "briefcase",
	builtin: true,
	hasProjects: true,
	useDefaultPrompt: false,
	promptHeader: "Work header",
	promptMiddle: null,
	engineeringFooter: false,
	promptEngineeringFooter: null,
	promptFooter: "General footer",
	promptSubagentHandoff: null,
	defaultModel: null,
	defaultThinking: null,
	defaultApprovalMode: null,
};

const SAMPLE_PARTS: SpaceTemplateParts = {
	middleSkeleton: "Middle {{toolRefs.bash}}",
	engineeringFooter: "Engineering {% if subagent %}sub{% endif %}",
	generalFooter: "General footer",
	generalSubagentHandoff: "{% if subagent %}\nHand-off\n{% endif %}",
	defaultSpaces: [BUILTIN_CODE, BUILTIN_WORK],
};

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
	useSettings.setState({
		settings: {
			...DEFAULT_SETTINGS,
			spaces: [BUILTIN_CODE, BUILTIN_WORK],
		},
		error: null,
	});
	vi.spyOn(ipc, "spaceTemplateParts").mockResolvedValue(SAMPLE_PARTS);
	vi.spyOn(ipc, "inspectSpacePromptConflicts").mockResolvedValue({
		globalConflict: null,
		projectConflicts: [],
	});
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("SpacesSection optional built-in prompt editing", () => {
	it("allows opting in to edit, save, and reset the middle skeleton and subagent handoff", async () => {
		const patchSpy = vi
			.spyOn(ipc, "patchSettings")
			.mockImplementation(async (patch) => {
				const cur = useSettings.getState().settings ?? DEFAULT_SETTINGS;
				const next = { ...cur, ...patch };
				useSettings.setState({ settings: next });
				return next;
			});

		render(<SpacesSection />);
		fireEvent.click(await screen.findByText("Work"));

		await waitFor(() => {
			expect(screen.getAllByRole("button", { name: "自定义编辑" }).length).toBe(2);
		});

		// Unlock middle skeleton
		const editButtons = screen.getAllByRole("button", { name: "自定义编辑" });
		fireEvent.click(editButtons[0]);

		const middleBox = screen.getByDisplayValue(SAMPLE_PARTS.middleSkeleton) as HTMLTextAreaElement;
		fireEvent.change(middleBox, { target: { value: "Custom middle {{toolRefs.read}}" } });
		fireEvent.click(screen.getByRole("button", { name: "保存" }));

		await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
		expect(patchSpy.mock.calls[0][0].spaces?.find((s) => s.id === "work")?.promptMiddle).toBe(
			"Custom middle {{toolRefs.read}}",
		);

		// Unlock and save subagent handoff
		fireEvent.click(screen.getByRole("button", { name: "自定义编辑" }));
		const handoffBox = screen.getByDisplayValue(
			SAMPLE_PARTS.generalSubagentHandoff,
			{ normalizer: (s) => s },
		) as HTMLTextAreaElement;
		fireEvent.change(handoffBox, { target: { value: "Custom subagent rule" } });
		fireEvent.click(screen.getByRole("button", { name: "保存" }));

		await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(2));
		expect(
			patchSpy.mock.calls[1][0].spaces?.find((s) => s.id === "work")?.promptSubagentHandoff,
		).toBe("Custom subagent rule");

		// Reset middle skeleton back to built-in (null) (index 0 is header's reset)
		const resetButtons = screen.getAllByRole("button", { name: "恢复默认" });
		fireEvent.click(resetButtons[1]);

		await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(3));
		expect(patchSpy.mock.calls[2][0].spaces?.find((s) => s.id === "work")?.promptMiddle).toBeNull();
	});

	it("supports switching Code from native default and editing engineering footer in expanded modal", async () => {
		const patchSpy = vi
			.spyOn(ipc, "patchSettings")
			.mockImplementation(async (patch) => {
				const cur = useSettings.getState().settings ?? DEFAULT_SETTINGS;
				const next = { ...cur, ...patch };
				useSettings.setState({ settings: next });
				return next;
			});

		render(<SpacesSection />);
		fireEvent.click(await screen.findByText("Code"));

		fireEvent.click(screen.getByRole("button", { name: "切换到三段式并编辑" }));
		await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
		expect(patchSpy.mock.calls[0][0].spaces?.find((s) => s.id === "code")?.useDefaultPrompt).toBe(
			false,
		);

		await waitFor(() => {
			expect(screen.getAllByRole("button", { name: "自定义编辑" }).length).toBe(2);
		});

		// Second "自定义编辑" belongs to the Engineering footer
		fireEvent.click(screen.getAllByRole("button", { name: "自定义编辑" })[1]);
		expect(screen.getByDisplayValue(SAMPLE_PARTS.engineeringFooter)).toBeTruthy();

		// Open expanded editor modal for engineering footer and save
		const expandButtons = screen.getAllByRole("button", { name: "放大" });
		fireEvent.click(expandButtons[expandButtons.length - 1]);

		const dialog = screen.getByRole("dialog");
		const modalTextarea = dialog.querySelector("textarea") as HTMLTextAreaElement;
		fireEvent.change(modalTextarea, { target: { value: "Custom verify step" } });
		fireEvent.click(screen.getByRole("button", { name: "保存并关闭" }));

		await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(2));
		expect(
			patchSpy.mock.calls[1][0].spaces?.find((s) => s.id === "code")?.promptEngineeringFooter,
		).toBe("Custom verify step");
	});

	it("allows collapsing open or customized prompt editors without resetting saved edits", async () => {
		const patchSpy = vi
			.spyOn(ipc, "patchSettings")
			.mockImplementation(async (patch) => {
				const cur = useSettings.getState().settings ?? DEFAULT_SETTINGS;
				const next = { ...cur, ...patch };
				useSettings.setState({ settings: next });
				return next;
			});

		// Pre-customized Work space should start collapsed rather than force-expanding middle
		useSettings.setState({
			settings: {
				...DEFAULT_SETTINGS,
				spaces: [
					BUILTIN_CODE,
					{ ...BUILTIN_WORK, promptMiddle: "Saved custom middle" },
				],
			},
		});

		render(<SpacesSection />);
		fireEvent.click(await screen.findByText("Work"));

		await waitFor(() => {
			expect(screen.getByText("已自定义")).toBeTruthy();
		});
		// Collapsed by default: custom middle textarea is not open until requested
		expect(screen.queryByDisplayValue("Saved custom middle")).toBeNull();

		// Open via 编辑模板, then collapse via 收起 without triggering Reset
		fireEvent.click(screen.getByRole("button", { name: "编辑模板" }));
		expect(screen.getByDisplayValue("Saved custom middle")).toBeTruthy();

		const collapseButtons = screen.getAllByRole("button", { name: "收起" });
		// collapseButtons: [header, middle, footer]
		fireEvent.click(collapseButtons[1]);
		expect(screen.queryByDisplayValue("Saved custom middle")).toBeNull();
		expect(patchSpy).not.toHaveBeenCalled();

		// Collapse header as well, then re-expand it
		fireEvent.click(screen.getAllByRole("button", { name: "收起" })[0]);
		expect(screen.queryByDisplayValue("Work header")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "展开" }));
		expect(screen.getByDisplayValue("Work header")).toBeTruthy();
	});
});

describe("buildSpacePromptAssistDraft", () => {
	it("includes Jinja template preservation guidance for built-in template targets", () => {
		const space: SpaceConfig = {
			...BUILTIN_WORK,
			promptMiddle: "Middle {{toolRefs.bash}}",
			promptEngineeringFooter: "Eng {% if subagent %}sub{% endif %}",
			promptSubagentHandoff: "Handoff {% if subagent %}ok{% endif %}",
		};

		const midDraft = buildSpacePromptAssistDraft(space, "middle", true);
		expect(midDraft).toContain("```jinja2");
		expect(midDraft).toContain("Middle {{toolRefs.bash}}");
		expect(midDraft).toContain("动态模板语法");

		const engDraft = buildSpacePromptAssistDraft(space, "engineeringFooter", false);
		expect(engDraft).toContain("```jinja2");
		expect(engDraft).toContain("Eng {% if subagent %}sub{% endif %}");
		expect(engDraft).toContain("Preserve valid Jinja");

		const handoffDraft = buildSpacePromptAssistDraft(space, "subagentHandoff", true);
		expect(handoffDraft).toContain("Handoff {% if subagent %}ok{% endif %}");
	});
});
