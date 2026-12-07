// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceConfig, TranscriptItem } from "../../../lib/contracts";
import * as ipc from "../../../lib/ipc";
import { toast } from "../../../lib/toast";
import { useComposer } from "../../../stores/composer";
import { useLanguageStore } from "../../../stores/language";
import { useUi } from "../../../stores/ui";
import { useSidebarStore } from "../../sessions/sidebarStore";
import { _resetSettingsStore, DEFAULT_SETTINGS, useSettings } from "../../settings/store";
import { SpaceDraftCard } from "./SpaceDraftCard";
import type { SpaceDraftStatus } from "./spaceBuilderStatus";
import { _resetSpaceBuilderStore, useSpaceBuilder } from "./spaceBuilderStore";
import { SpaceTurnCard } from "./SpaceTurnCard";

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

const CUSTOM_WRITING: SpaceConfig = {
	id: "custom-writing",
	name: "Writing",
	icon: "pen",
	builtin: false,
	hasProjects: false,
	useDefaultPrompt: false,
	promptHeader: "Old writing header",
	promptMiddle: null,
	engineeringFooter: false,
	promptEngineeringFooter: null,
	promptFooter: "Old footer",
	promptSubagentHandoff: null,
	defaultModel: null,
	defaultThinking: null,
	defaultApprovalMode: null,
};

function makeDraftStatus(overrides?: Partial<SpaceDraftStatus>): SpaceDraftStatus {
	return {
		draftId: "space-draft-1",
		status: "pending",
		draft: {
			name: "Product Strategy",
			icon: "compass",
			hasProjects: true,
			promptHeader: "Act as a crisp product strategist.",
			engineeringFooter: false,
			promptFooter: "State assumptions clearly before recommending options.",
			defaultModel: "anthropic/claude-sonnet-4",
			defaultThinking: "medium",
			defaultApprovalMode: "write",
			rationale: "用于产品规划、竞品拆解与 PRD 评审。",
		},
		...overrides,
	};
}

beforeEach(() => {
	window.localStorage.clear();
	useLanguageStore.setState({ locale: "zh-CN" });
	_resetSettingsStore();
	_resetSpaceBuilderStore();
	useComposer.setState({ drafts: {}, prefillHints: {}, focusNonce: {} });
	useSidebarStore.setState({ activeMode: "chat" });
	useSettings.setState({
		settings: {
			...DEFAULT_SETTINGS,
			spaces: [BUILTIN_CODE, CUSTOM_WRITING],
		},
		error: null,
	});
	vi.spyOn(ipc, "rpcSend").mockResolvedValue({});
	vi.spyOn(ipc, "spaceTemplateParts").mockResolvedValue({
		middleSkeleton: "Middle",
		engineeringFooter: "Eng",
		generalFooter: "Default general footer",
		generalSubagentHandoff: "Handoff",
		defaultSpaces: [BUILTIN_CODE],
	});
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("SpaceDraftCard", () => {
	it("creates a new custom space with inline edits, notifies extension, and offers one-click switch", async () => {
		const patchSpy = vi.spyOn(ipc, "patchSettings").mockImplementation(async (patch) => {
			const cur = useSettings.getState().settings ?? DEFAULT_SETTINGS;
			const next = { ...cur, ...patch };
			useSettings.setState({ settings: next });
			return next;
		});
		const toastSuccess = vi.spyOn(toast, "success").mockImplementation(() => "");

		const initialStatus = makeDraftStatus();
		useSpaceBuilder.setState({
			sessions: {
				"sess-1": { mode: "active", drafts: [initialStatus] },
			},
		});

		const { rerender } = render(
			<SpaceDraftCard sessionId="sess-1" status={initialStatus} />,
		);

		expect(screen.getByText("用于产品规划、竞品拆解与 PRD 评审。")).toBeTruthy();
		expect(screen.getByText("claude-sonnet-4 · medium")).toBeTruthy();
		expect(screen.getByText("自动写入")).toBeTruthy();

		// Edit name and toggle hasProjects before saving
		const nameInput = screen.getByLabelText("空间名称") as HTMLInputElement;
		fireEvent.change(nameInput, { target: { value: "Strategy Lab" } });
		fireEvent.click(screen.getByRole("button", { name: "包含项目目录" }));
		expect(screen.getByRole("button", { name: "无项目" })).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "创建空间" }));

		await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
		const savedSpaces = patchSpy.mock.calls[0][0].spaces ?? [];
		const created = savedSpaces.find((s) => s.name === "Strategy Lab");
		expect(created).toBeDefined();
		expect(created?.id).toBe("custom-strategy-lab");
		expect(created?.builtin).toBe(false);
		expect(created?.hasProjects).toBe(false);
		expect(created?.promptHeader).toBe("Act as a crisp product strategist.");
		expect(toastSuccess).toHaveBeenCalledWith(expect.stringContaining("Strategy Lab"));

		// Store updated to saved with savedSpaceId; re-render saved banner and switch space
		const updatedStatus = useSpaceBuilder.getState().sessions["sess-1"]?.drafts[0]!;
		expect(updatedStatus.status).toBe("saved");
		expect(updatedStatus.savedSpaceId).toBe("custom-strategy-lab");

		rerender(<SpaceDraftCard sessionId="sess-1" status={updatedStatus} />);
		fireEvent.click(screen.getByRole("button", { name: "切到此空间" }));
		expect(useSidebarStore.getState().activeMode).toBe("custom-strategy-lab");
		expect(useUi.getState().centerView).toBe("home");
	});

	it("updates an existing custom space when draft.id matches a custom space", async () => {
		const patchSpy = vi.spyOn(ipc, "patchSettings").mockImplementation(async (patch) => {
			const cur = useSettings.getState().settings ?? DEFAULT_SETTINGS;
			const next = { ...cur, ...patch };
			useSettings.setState({ settings: next });
			return next;
		});

		const status = makeDraftStatus({
			draftId: "space-draft-update",
			draft: {
				id: "custom-writing",
				name: "Editorial Studio",
				icon: "book",
				hasProjects: true,
				promptHeader: "New editorial header.",
				engineeringFooter: false,
				promptFooter: "New editorial footer.",
				rationale: "升级为带项目目录的专栏写作空间。",
			},
		});
		useSpaceBuilder.setState({
			sessions: { "sess-2": { mode: "active", drafts: [status] } },
		});

		render(<SpaceDraftCard sessionId="sess-2" status={status} />);

		fireEvent.click(screen.getByRole("button", { name: "更新空间" }));

		await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
		const savedSpaces = patchSpy.mock.calls[0][0].spaces ?? [];
		expect(savedSpaces).toHaveLength(2);
		const updated = savedSpaces.find((s) => s.id === "custom-writing");
		expect(updated?.name).toBe("Editorial Studio");
		expect(updated?.icon).toBe("book");
		expect(updated?.hasProjects).toBe(true);
		expect(updated?.promptHeader).toBe("New editorial header.");
	});

	it("prefills composer on Refine and dismisses draft cleanly", () => {
		const status = makeDraftStatus({ draftId: "space-draft-dismiss" });
		useSpaceBuilder.setState({
			sessions: { "sess-3": { mode: "active", drafts: [status] } },
		});

		render(<SpaceDraftCard sessionId="sess-3" status={status} />);

		fireEvent.click(screen.getByRole("button", { name: "继续调整" }));
		expect(useComposer.getState().drafts["sess-3"]).toContain("Product Strategy");
		expect(useComposer.getState().focusNonce["sess-3"]).toBeGreaterThan(0);

		fireEvent.click(screen.getByRole("button", { name: "忽略" }));
		expect(useSpaceBuilder.getState().sessions["sess-3"]?.drafts[0].status).toBe("dismissed");
	});
});

describe("SpaceTurnCard", () => {
	it("renders inline reference card and opens the right-hand space panel on click", () => {
		useUi.setState({
			selectedSessionId: "sess-turn",
			rightOpen: false,
			rightTab: null,
			openRightTabs: [],
		});
		useSpaceBuilder.setState({
			sessions: {
				"sess-turn": {
					mode: "active",
					drafts: [makeDraftStatus({ draftId: "space-draft-turn" })],
				},
			},
		});

		render(
			<SpaceTurnCard
				sessionId="sess-turn"
				steps={[
					{
						id: "step-space-1",
						kind: "tool",
						item: {
							id: "item-space-1",
							parentId: null,
							ts: "2026-01-01T00:00:00Z",
							kind: "assistant",
							text: null,
							thinking: null,
							toolCalls: [],
							toolResult: null,
							usage: null,
							model: null,
							stopReason: null,
							hidden: false,
						} satisfies TranscriptItem,
						call: {
							id: "call-space-1",
							name: "vecway_space",
							args: JSON.stringify({
								action: "propose",
								draft: {
									name: "Product Strategy",
									icon: "compass",
									hasProjects: true,
								},
							}),
							intent: null,
						},
						result: {
							toolCallId: "call-space-1",
							toolName: "vecway_space",
							text: 'Staged Space Draft Card (space-draft-turn) for "Product Strategy".',
							isError: false,
							details: { draftId: "space-draft-turn", action: "propose" },
						},
					},
				]}
			/>,
		);

		expect(screen.getByText("Product Strategy")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "打开草案面板" }));
		expect(useUi.getState().rightOpen).toBe(true);
		expect(useUi.getState().rightTab).toBe("space");
	});
});
