// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BacklogItem, Schedule, ScheduleDraft, ScheduleRun } from "../../lib/contracts";

const ipcMocks = vi.hoisted(() => ({
	backlogList: vi.fn<() => Promise<BacklogItem[]>>().mockResolvedValue([]),
	backlogUpdate: vi.fn(),
	listSchedules: vi.fn<() => Promise<Schedule[]>>(),
	listScheduleRuns: vi.fn<() => Promise<ScheduleRun[]>>(),
	listReleasableScheduleRuns: vi.fn<() => Promise<ScheduleRun[]>>().mockResolvedValue([]),
	releaseAwaitingScheduleRun: vi.fn(),
	resumeAwaitingScheduleRun: vi.fn(),
	confirmDialog: vi.fn(),
	saveSchedule: vi.fn(),
	setScheduleEnabled: vi.fn(),
	runScheduleNow: vi.fn(),
	deleteSchedule: vi.fn(),
	testScheduleProbe: vi.fn(),
	generateScheduleDraft: vi.fn(),
	gitRepoRoot: vi.fn().mockResolvedValue("/tmp/repo"),
	gitListWorktrees: vi.fn().mockResolvedValue([]),
	gitDiffBase: vi.fn().mockResolvedValue(""),
	gitDiff: vi.fn().mockResolvedValue(""),
	gitCommit: vi.fn().mockResolvedValue(""),
	gitMergeBranch: vi.fn().mockResolvedValue(""),
	gitRemoveWorktree: vi.fn().mockResolvedValue(undefined),
	listTodos: vi.fn().mockResolvedValue([]),
	rpcRelease: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
	open: vi.fn().mockResolvedValue(null),
}));

vi.mock("@tauri-apps/api/core", () => ({
	convertFileSrc: (path: string) => `asset://${path}`,
}));

vi.mock("../chat/Composer", () => ({
	Composer: ({
		sessionId,
		placeholder,
	}: {
		sessionId: string;
		placeholder?: string;
	}) => (
		<div data-testid="real-composer" data-session-id={sessionId}>
			{placeholder}
		</div>
	),
}));

vi.mock("../chat/PromptComposer", () => ({
	PromptComposer: ({
		id,
		placeholder,
		runMode,
		promptValue,
		onChangePrompt,
		earRightAction,
		trailingControls,
	}: {
		id?: string;
		placeholder?: string;
		runMode?: "local" | "worktree";
		promptValue?: string;
		onChangePrompt?: (v: string) => void;
		earRightAction?: React.ReactNode;
		trailingControls?: React.ReactNode;
	}) => (
		<div data-testid="prompt-composer" data-composer-id={id}>
			<span>{runMode}</span>
			{earRightAction}
			<textarea
				aria-label="prompt"
				placeholder={placeholder}
				value={promptValue ?? ""}
				onChange={(e) => onChangePrompt?.(e.target.value)}
			/>
			{trailingControls}
		</div>
	),
}));

vi.mock("../backlog/IdeaCaptureBox", () => ({ IdeaCaptureBox: () => null }));

vi.mock("../../lib/events", () => ({
	onBacklogChanged: vi.fn().mockResolvedValue(() => {}),
	onSchedulesChanged: vi.fn().mockResolvedValue(() => {}),
	onTodosChanged: vi.fn().mockResolvedValue(() => {}),
}));


vi.mock("../../lib/dialogs", async (importOriginal) => ({
	...await importOriginal<typeof import("../../lib/dialogs")>(),
	confirmDialog: ipcMocks.confirmDialog,
}));
vi.mock("../../lib/ipc", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../lib/ipc")>();
	return {
		...actual,
		...ipcMocks,
	};
});

vi.mock("../settings/store", () => ({
	useSettings: (selector: (s: Record<string, unknown>) => unknown) =>
		selector({
			settings: { automationBackgroundEnabled: true },
			load: vi.fn(),
			update: vi.fn(),
		}),
}));

vi.mock("../../stores/modelCatalog", () => ({
	useModelCatalog: Object.assign(
		(selector: (s: { status: string; unavailable: never[] }) => unknown) =>
			selector({ status: "ok", unavailable: [] }),
		{
			getState: () => ({ refresh: vi.fn() }),
		},
	),
	useModelOptions: () => [],
}));

import { useComposer } from "../../stores/composer";
import { tNow } from "../../stores/language";
import { useSessions } from "../../stores/sessions";
import { useToasts } from "../../lib/toast";
import { useLive } from "../../stores/live";
import { useUi } from "../../stores/ui";
import { IdeasCapsule } from "../backlog/IdeasCapsule";
import { useBacklog } from "../backlog/backlogStore";
import { discardDraft, materializeDraft } from "../sessions/draftSession";
import { installDraftAutoCleanup } from "../sessions/newSession";
import { usePendingSession } from "../sessions/pendingSession";
import { useSidebarStore } from "../sessions/sidebarStore";
import { AUTOMATION_COMPOSER_SYSTEM_PROMPT } from "./automationAttention";
import { SchedulesPage } from "./SchedulesPage";
import { AutomationOverviewTab } from "./AutomationOverviewTab";
import { useSchedulesStore } from "./schedulesStore";

const sampleSchedule: Schedule = {
	id: "sched-1",
	name: "盯紧线上错误日志",
	prompt: "分析新增错误并给出修复建议",
	cwd: "/tmp/repo",
	mode: "code",
	runMode: "worktree",
	cadence: { kind: "interval", minutes: 30 },
	notify: "important",
	newChatEachRun: true,
	model: null,
	thinking: null,
	approvalMode: "write",
	enabled: true,
	endAt: null,
	maxRuns: null,
	runsDone: 2,
	lifecycle: "active",
	lastRunAt: "2026-11-17T18:00:00Z",
	lastRunStatus: "ok",
	lastRunPhase: "probe_quiet",
	lastRunSessionId: null,
	probeCommand: "bash '/tmp/check.sh'",
	probeDescription: "监听最近是否有新增 ERROR",
	agentTrigger: "on_signal",
	nextRunAt: "2026-11-17T20:00:00Z",
	createdAt: "2026-11-17T10:00:00Z",
	updatedAt: "2026-11-17T18:00:00Z",
};

beforeEach(() => {
	vi.clearAllMocks();
	ipcMocks.listReleasableScheduleRuns.mockReset().mockResolvedValue([]);
	ipcMocks.releaseAwaitingScheduleRun.mockReset().mockResolvedValue(undefined);
	ipcMocks.resumeAwaitingScheduleRun.mockReset().mockResolvedValue(undefined);
	useToasts.setState({ items: [] });
	useLive.setState({ sessions: {} });
	ipcMocks.confirmDialog.mockReset();
	usePendingSession.setState({ drafts: {}, selectedId: null });
	useUi.setState({ centerView: "schedules", selectedSessionId: null });
	useSessions.setState({
		hasLoaded: true,
		loadError: null,
		workspaces: [],
		sessions: {},
	});
	useSchedulesStore.setState({
		schedules: [],
		runs: {},
		loading: false,
		loadError: null,
		runningScheduleIds: {},
		seenRuns: {},
		selectedScheduleId: null,
		workspaceTab: "overview",
		isCreating: false,
		creatingViaChat: false,
		isEditorOpen: false,
		editingSchedule: null,
		draftTemplate: null,
		editorTab: "settings",
	});
});

afterEach(() => {
	cleanup();
});

describe("desktop ideas collector in the manual automation editor", () => {
	it.each(["create", "edit"] as const)(
		"attaches discrete ideas in %s mode, dedupes repeats, and persists attachedIdeas without mutating prompt",
		async (mode) => {
			vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
			try {
				const basePrompt = "保留指令 [Image #1, 10x20: /old.png] [文件 #1: /notes.txt]";
				const initial = {
					...sampleSchedule,
					prompt: basePrompt,
					runMode: "local",
					agentTrigger: "on_signal",
					lastRunAt: null,
					lastRunStatus: null,
					lastRunPhase: null,
				} satisfies Schedule;
				const first: BacklogItem = {
					id: "inline-idea",
					text: "比较 [图片: /old.png] 和 [图片: /new.png]",
					kind: "idea",
					status: "inbox",
					refs: [],
					projectDir: initial.cwd,
					targetSessionId: null,
					createdAt: initial.createdAt,
					updatedAt: initial.updatedAt,
					deletedAt: null,
				};
				const second: BacklogItem = {
					...first,
					id: "legacy-idea",
					kind: "bug",
					text: "查阅附件",
					refs: [{ kind: "image", path: "/legacy.png", lines: null, text: null, sessionId: null }],
				};
				const ideas = [first, second];
				useSessions.setState({
					workspaces: [
						{ id: "ws-1", name: "Project", path: initial.cwd, kind: "project", sort: 0, mode: "code" },
					],
				});
				useBacklog.setState({ items: ideas, editBuffer: null });
				ipcMocks.backlogList.mockResolvedValue(ideas);
				ipcMocks.listSchedules.mockResolvedValue(mode === "edit" ? [initial] : []);
				ipcMocks.listScheduleRuns.mockResolvedValue([]);
				ipcMocks.saveSchedule.mockImplementation(async (draft: ScheduleDraft) => ({
					...initial,
					...draft,
					id: initial.id,
				}));
				const store = useSchedulesStore.getState();
				if (mode === "edit") {
					useSchedulesStore.setState({ schedules: [initial] });
					store.openWorkspace(initial, "config");
				} else {
					store.openCreate();
				}

				const chatId = "background-chat";
				useUi.setState({ selectedSessionId: chatId });
				useComposer.getState().setDraft(chatId, "未发送的聊天草稿");
				const { unmount } = render(<><IdeasCapsule /><SchedulesPage /></>);
				const bulb = screen.getByRole("button", { name: tNow("backlog.capsuleAriaLabel") });
				if (mode === "edit") {
					fireEvent.click(screen.getByText(tNow("schedules.configTriggerNeverTitle")));
					fireEvent.click(bulb);
					const disabledFills = await screen.findAllByRole("button", { name: "填入当前" });
					expect(disabledFills.every((el) => (el as HTMLButtonElement).disabled)).toBe(true);
					fireEvent.click(bulb);
					fireEvent.click(screen.getByText(tNow("schedules.configTriggerSignalTitle")));
				}
				const prompt = (await screen.findByRole("textbox", { name: "prompt" })) as HTMLTextAreaElement;
				if (mode === "create") fireEvent.change(prompt, { target: { value: basePrompt } });
				expect(prompt.value).toBe(basePrompt);
				fireEvent.click(bulb);
				const rowFills = (await screen.findAllByRole("button", { name: "填入当前" })) as HTMLButtonElement[];
				expect(rowFills).toHaveLength(2);
				expect(rowFills[0].title).toBe(tNow("backlog.fillSchedulePromptTooltip"));
				if (mode === "create") {
					for (const checkbox of screen.getAllByTitle(tNow("backlog.select"))) fireEvent.click(checkbox);
					fireEvent.click(screen.getByRole("button", { name: "填入当前" }));
					// Repeat fill of the first item to verify dedupe by id.
					const again = await screen.findAllByRole("button", { name: "填入当前" });
					fireEvent.click(again[0]);
				} else {
					fireEvent.click(rowFills[0]);
					fireEvent.click(rowFills[1]);
					fireEvent.click(rowFills[0]);
				}

				// Prompt stays untouched; discrete attached ideas list shows both items once.
				expect(prompt.value).toBe(basePrompt);
				expect(screen.getByText(tNow("schedules.attachedIdeasTitle"))).toBeTruthy();
				expect(screen.getByText(tNow("schedules.attachedIdeasHint"))).toBeTruthy();
				expect(screen.getAllByRole("button", { name: tNow("backlog.removeAttachedIdea") })).toHaveLength(2);
				expect(useComposer.getState().drafts[chatId]).toBe("未发送的聊天草稿");
				expect(useComposer.getState().images[chatId]).toBeUndefined();
				expect(useBacklog.getState().items).toEqual(ideas);
				expect(ipcMocks.backlogUpdate).not.toHaveBeenCalled();
				expect(ipcMocks.runScheduleNow).not.toHaveBeenCalled();
				expect(ipcMocks.saveSchedule).not.toHaveBeenCalled();

				const expectedAttached = [
					{
						id: "inline-idea",
						kind: "idea",
						text: "比较 🖼️ #1 和 🖼️ #2",
						images: ["/old.png", "/new.png"],
					},
					{
						id: "legacy-idea",
						kind: "bug",
						text: "查阅附件 🖼️ #1",
						images: ["/legacy.png"],
					},
				];

				fireEvent.click(bulb);
				fireEvent.click(screen.getByRole("button", { name: mode === "create" ? "创建自动化" : "保存更改" }));
				await waitFor(() =>
					expect(ipcMocks.saveSchedule).toHaveBeenCalledWith(
						expect.objectContaining({
							prompt: basePrompt,
							attachedIdeas: expectedAttached,
						}),
					),
				);
				await screen.findByRole("tab", { name: "规则配置" });
				const saved = useSchedulesStore.getState().schedules[0];
				unmount();

				useSchedulesStore.setState({ schedules: [] });
				ipcMocks.listSchedules.mockResolvedValue([saved]);
				render(<SchedulesPage />);
				fireEvent.click(await screen.findByRole("tab", { name: "规则配置" }));
				expect(((await screen.findByRole("textbox", { name: "prompt" })) as HTMLTextAreaElement).value).toBe(
					basePrompt,
				);
				expect(screen.getByText(tNow("schedules.attachedIdeasTitle"))).toBeTruthy();
				expect(screen.getAllByRole("button", { name: tNow("backlog.removeAttachedIdea") })).toHaveLength(2);
			} finally {
				vi.unstubAllGlobals();
			}
		},
	);

	it("edits and removes attached ideas with undo without mutating prompt or backlog", async () => {
		vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
		try {
			const idea: BacklogItem = {
				id: "idea-keep-id",
				text: "原始想法文本",
				kind: "bug",
				status: "inbox",
				refs: [],
				projectDir: sampleSchedule.cwd,
				targetSessionId: null,
				createdAt: sampleSchedule.createdAt,
				updatedAt: sampleSchedule.updatedAt,
				deletedAt: null,
			};
			useSessions.setState({
				workspaces: [
					{ id: "ws-1", name: "Project", path: sampleSchedule.cwd, kind: "project", sort: 0, mode: "code" },
				],
			});
			useBacklog.setState({ items: [idea], editBuffer: null });
			ipcMocks.backlogList.mockResolvedValue([idea]);
			ipcMocks.listSchedules.mockResolvedValue([]);
			ipcMocks.listScheduleRuns.mockResolvedValue([]);
			ipcMocks.saveSchedule.mockImplementation(async (draft: ScheduleDraft) => ({
				...sampleSchedule,
				...draft,
				id: "sched-new",
			}));
			useSchedulesStore.getState().openCreate();

			render(<><IdeasCapsule /><SchedulesPage /></>);
			const prompt = (await screen.findByRole("textbox", { name: "prompt" })) as HTMLTextAreaElement;
			fireEvent.change(prompt, { target: { value: "固定指令" } });

			const bulb = screen.getByRole("button", { name: tNow("backlog.capsuleAriaLabel") });
			fireEvent.click(bulb);
			const [fillBtn] = await screen.findAllByRole("button", { name: "填入当前" });
			fireEvent.click(fillBtn);
			fireEvent.click(bulb);

			// Inline edit completely rewrites text while preserving id and leaving prompt/backlog untouched.
			fireEvent.click(screen.getByRole("button", { name: tNow("common.edit") }));
			const editBox = screen.getByPlaceholderText(tNow("backlog.capturePlaceholder")) as HTMLTextAreaElement;
			fireEvent.change(editBox, { target: { value: "完全重写后的待处理说明" } });
			fireEvent.click(screen.getByRole("button", { name: tNow("backlog.saveAttachedEdit") }));

			expect(screen.getByText("完全重写后的待处理说明")).toBeTruthy();
			expect(prompt.value).toBe("固定指令");
			expect(useBacklog.getState().items[0].text).toBe("原始想法文本");

			// Remove the only attached idea, then undo removal.
			fireEvent.click(screen.getByRole("button", { name: tNow("backlog.removeAttachedIdea") }));
			expect(screen.queryByText("完全重写后的待处理说明")).toBeNull();
			expect(screen.getByText(tNow("schedules.attachedIdeaRemovedNotice"))).toBeTruthy();
			fireEvent.click(screen.getByRole("button", { name: tNow("backlog.undoRemoveAttached") }));
			expect(screen.getByText("完全重写后的待处理说明")).toBeTruthy();
			expect(prompt.value).toBe("固定指令");

			fireEvent.click(screen.getByRole("button", { name: "创建自动化" }));
			await waitFor(() =>
				expect(ipcMocks.saveSchedule).toHaveBeenCalledWith(
					expect.objectContaining({
						prompt: "固定指令",
						attachedIdeas: [
							{
								id: "idea-keep-id",
								kind: "bug",
								text: "完全重写后的待处理说明",
								images: [],
							},
						],
					}),
				),
			);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("allows saving Always with attached ideas and empty prompt, and OnSignal with probe and empty prompt", async () => {
		vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
		try {
			const idea: BacklogItem = {
				id: "idea-only-run",
				text: "排查夜间构建超时问题",
				kind: "idea",
				status: "inbox",
				refs: [],
				projectDir: sampleSchedule.cwd,
				targetSessionId: null,
				createdAt: sampleSchedule.createdAt,
				updatedAt: sampleSchedule.updatedAt,
				deletedAt: null,
			};
			useSessions.setState({
				workspaces: [
					{ id: "ws-1", name: "Project", path: sampleSchedule.cwd, kind: "project", sort: 0, mode: "code" },
				],
			});
			useBacklog.setState({ items: [idea], editBuffer: null });
			ipcMocks.backlogList.mockResolvedValue([idea]);
			ipcMocks.listSchedules.mockResolvedValue([]);
			ipcMocks.listScheduleRuns.mockResolvedValue([]);
			ipcMocks.saveSchedule.mockImplementation(async (draft: ScheduleDraft) => ({
				...sampleSchedule,
				...draft,
				id: "sched-saved",
			}));
			useSchedulesStore.getState().openCreate();

			const { unmount } = render(<><IdeasCapsule /><SchedulesPage /></>);
			expect(await screen.findByText(tNow("schedules.promptRequiredLabel"))).toBeTruthy();

			const bulb = screen.getByRole("button", { name: tNow("backlog.capsuleAriaLabel") });
			fireEvent.click(bulb);
			const [fillBtn] = await screen.findAllByRole("button", { name: "填入当前" });
			fireEvent.click(fillBtn);
			fireEvent.click(bulb);

			expect(screen.getByText(tNow("schedules.promptOptionalLabel"))).toBeTruthy();
			const prompt = screen.getByRole("textbox", { name: "prompt" }) as HTMLTextAreaElement;
			expect(prompt.placeholder).toBe(tNow("schedules.promptOptionalPlaceholder"));
			expect(prompt.value).toBe("");

			fireEvent.click(screen.getByRole("button", { name: "创建自动化" }));
			await waitFor(() =>
				expect(ipcMocks.saveSchedule).toHaveBeenCalledWith(
					expect.objectContaining({
						agentTrigger: "always",
						name: "排查夜间构建超时问题",
						prompt: "",
						attachedIdeas: [
							{
								id: "idea-only-run",
								kind: "idea",
								text: "排查夜间构建超时问题",
								images: [],
							},
						],
					}),
				),
			);
			unmount();

			// Now verify OnSignal with probeCommand and empty prompt saves cleanly.
			ipcMocks.saveSchedule.mockClear();
			useSchedulesStore.getState().openCreate();
			render(<SchedulesPage />);
			fireEvent.click(await screen.findByRole("radio", { name: /先运行脚本，按结果调用智能体/ }));
			expect(screen.getByText(tNow("schedules.promptOptionalLabel"))).toBeTruthy();
			const probeInput = screen.getByLabelText(tNow("schedules.probeCommandLabel")) as HTMLTextAreaElement;
			fireEvent.change(probeInput, { target: { value: "git status --porcelain" } });
			fireEvent.click(screen.getByRole("button", { name: "创建自动化" }));
			await waitFor(() =>
				expect(ipcMocks.saveSchedule).toHaveBeenCalledWith(
					expect.objectContaining({
						agentTrigger: "on_signal",
						probeCommand: "git status --porcelain",
						prompt: "",
						attachedIdeas: [],
					}),
				),
			);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("automation studio draft recovery", () => {
	const project = { id: "ws-a", name: "A", path: "/tmp/repo", kind: "project", sort: 0, mode: "code" } as const;
	const scope = {
		cwd: project.path,
		mode: project.mode,
		workspaceId: project.id,
		automationMode: true,
		appendSystemPrompt: AUTOMATION_COMPOSER_SYSTEM_PROMPT,
	};
	const text = "每周五检查发布记录\n保留失败的任务";

	beforeEach(() => {
		ipcMocks.listSchedules.mockResolvedValue([]);
		useSessions.setState({ workspaces: [project] });
		useSidebarStore.setState({ activeMode: project.mode });
		useComposer.setState({ drafts: {} });
	});

	async function openStudio() {
		fireEvent.click(await screen.findByRole("button", { name: /在对话中让 AI 生成|Create with AI in chat/ }));
		return screen.getByTestId("real-composer").dataset.sessionId!;
	}

	function visibleDraft(composer = useComposer) {
		const id = screen.getByTestId("real-composer").dataset.sessionId!;
		return { id, text: composer.getState().drafts[id] ?? "" };
	}

	it("resumes after leaving the Board and selecting a real session clears the pending selection", async () => {
		const stop = installDraftAutoCleanup();
		try {
			const page = render(<SchedulesPage />);
			const id = await openStudio();
			useComposer.getState().setDraft(id, text);
			act(() => useSchedulesStore.getState().leaveSubpage());
			page.unmount();
			useUi.getState().selectSession("background-chat");
			expect(usePendingSession.getState().selectedId).toBeNull();
			useUi.getState().setCenter("schedules");
			render(<SchedulesPage />);
			await openStudio();
			expect(visibleDraft()).toEqual({ id, text });
			act(() => useUi.getState().toggleRight());
			expect(visibleDraft()).toEqual({ id, text });
		} finally {
			stop();
		}
	});

	it("recovers the same editor after a cold module reload without a selected draft", async () => {
		const page = render(<SchedulesPage />);
		const id = await openStudio();
		useComposer.getState().setDraft(id, text);
		window.dispatchEvent(new Event("pagehide"));
		page.unmount();
		// Static imports retain the live stores; reload the page and its stores from persisted state.
		vi.resetModules();
		const { SchedulesPage: ReloadedPage } = await import("./SchedulesPage");
		const { usePendingSession: pending } = await import("../sessions/pendingSession");
		const { useComposer: composer } = await import("../../stores/composer");
		const { useSessions: sessions } = await import("../../stores/sessions");
		const { useUi: ui } = await import("../../stores/ui");
		sessions.setState({ hasLoaded: true, workspaces: [project] });
		ui.setState({ centerView: "schedules" });
		expect(pending.getState().selectedId).toBeNull();
		expect(composer.getState().drafts[id]).toBe(text);
		render(<ReloadedPage />);
		await openStudio();
		expect(visibleDraft(composer)).toEqual({ id, text });
	});

	it("isolates projects and modes even when the path is shared and returns to each unsent prompt", async () => {
		render(<SchedulesPage />);
		const id = await openStudio();
		useComposer.getState().setDraft(id, text);
		const other = { ...project, id: "ws-b", name: "B" };
		act(() => useSessions.setState({ workspaces: [other] }));
		const second = visibleDraft();
		expect(second.id).not.toBe(id);
		expect(second.text).toBe("");
		expect(usePendingSession.getState().drafts[second.id].opts.workspaceId).toBe(other.id);
		useComposer.getState().setDraft(second.id, "检查项目 B");
		const research = { ...project, mode: "research" };
		act(() => {
			useSessions.setState({ workspaces: [research, project] });
			useSidebarStore.setState({ activeMode: research.mode });
		});
		expect(visibleDraft().text).toBe("");
		act(() => useSidebarStore.setState({ activeMode: project.mode }));
		expect(visibleDraft()).toEqual({ id, text });
		act(() => useSessions.setState({ workspaces: [other] }));
		expect(visibleDraft()).toEqual({ id: second.id, text: "检查项目 B" });
	});

	it("keeps duplicates intact, preferring the selected studio draft then the newest nonblank in scope", async () => {
		const { open, select } = usePendingSession.getState();
		const first = open(scope);
		useComposer.getState().setDraft(first, text);
		const second = open(scope);
		useComposer.getState().setDraft(second, "第二个任务");
		open(scope); // A later, empty visit must not hide either draft.
		for (const options of [
			{ cwd: project.path, workspaceId: project.id },
			{ ...scope, groupId: "other" },
			{ ...scope, cwd: "/tmp/elsewhere" },
			{ ...scope, workspaceId: "other" },
			{ ...scope, workspaceId: undefined, appendSystemPrompt: `${scope.appendSystemPrompt}\n\nModify task A` },
		]) {
			useComposer.getState().setDraft(open(options), "不属于新建自动化");
		}
		const drafts = useComposer.getState().drafts;
		const pending = usePendingSession.getState().drafts;
		select(first);
		render(<SchedulesPage />);
		await openStudio();
		expect(visibleDraft()).toEqual({ id: first, text });
		act(() => useSchedulesStore.getState().leaveSubpage());
		select(null);
		await openStudio();
		expect(visibleDraft()).toEqual({ id: second, text: "第二个任务" });
		expect(useComposer.getState().drafts).toEqual(drafts);
		expect(usePendingSession.getState().drafts).toEqual(pending);
	});

	it("does not reuse another workspace's blank automation draft", async () => {
		const wrong = usePendingSession.getState().open({ ...scope, workspaceId: "other" });
		usePendingSession.getState().select(null);
		render(<SchedulesPage />);
		const id = await openStudio();
		expect(id).not.toBe(wrong);
		expect(usePendingSession.getState().drafts[id].opts.workspaceId).toBe(project.id);
	});

	it("recovers a legacy unscoped studio prompt only for an unambiguous project", async () => {
		const id = usePendingSession.getState().open({
			cwd: project.path,
			appendSystemPrompt: AUTOMATION_COMPOSER_SYSTEM_PROMPT,
		});
		useComposer.getState().setDraft(id, text);
		usePendingSession.getState().select(null);
		render(<SchedulesPage />);
		await openStudio();
		expect(visibleDraft()).toEqual({ id, text });
		act(() => useSessions.setState({ workspaces: [project, { ...project, id: "ws-b" }] }));
		expect(visibleDraft().text).toBe("");
	});

	it.each(["discard", "materialize"])("starts fresh after %s instead of reviving the consumed draft", async (action) => {
		const page = render(<SchedulesPage />);
		const id = await openStudio();
		useComposer.getState().setDraft(id, text);
		page.unmount();
		if (action === "discard") {
			await discardDraft(id);
		} else {
			usePendingSession.getState().attach(id, "created-session");
			await materializeDraft(id);
			expect(useComposer.getState().drafts["created-session"]).toBe(text);
		}
		useSchedulesStore.getState().openHome();
		useUi.getState().setCenter("schedules");
		render(<SchedulesPage />);
		expect(await openStudio()).not.toBe(id);
		expect(visibleDraft().text).toBe("");
	});
});

describe("SchedulesPage 2-column Home & Unified 2-Tab Workspace", () => {
	it("shows clean empty state without forced Composer or preset templates, and gates AI chat composer behind folder selection", async () => {
		ipcMocks.listSchedules.mockResolvedValue([]);
		render(<SchedulesPage />);

		expect(await screen.findByText("暂无自动化")).toBeTruthy();
		expect(screen.queryByTestId("real-composer")).toBeNull();
		expect(screen.queryByText(/每天早上总结昨天的提交/)).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: /在对话中让 AI 生成/ }));
		expect(
			await screen.findByRole("button", { name: /选择项目目录/ }),
		).toBeTruthy();

		// Pinned header switcher stays the exact same DOM node across chat <-> manual toggles.
		const switcherGroup = screen.getByRole("radiogroup", { name: "创建方式" });
		fireEvent.click(screen.getByRole("radio", { name: "手动配置" }));
		expect(await screen.findByText("选择工作方式")).toBeTruthy();
		expect(screen.getByRole("radiogroup", { name: "创建方式" })).toBe(switcherGroup);

		fireEvent.click(screen.getByRole("radio", { name: "对话生成" }));
		expect(
			await screen.findByRole("button", { name: /选择项目目录/ }),
		).toBeTruthy();
		expect(screen.getByRole("radiogroup", { name: "创建方式" })).toBe(switcherGroup);

		act(() => {
			useSchedulesStore.getState().leaveSubpage();
		});
		expect(await screen.findByText("暂无自动化")).toBeTruthy();
	});

	it("does not offer a per-automation overlap policy in the create form", async () => {
		ipcMocks.listSchedules.mockResolvedValue([]);
		render(<SchedulesPage />);
		fireEvent.click(await screen.findByRole("button", { name: /手动配置任务/ }));
		expect(screen.getByText("选择工作方式")).toBeTruthy();
		expect(screen.queryByLabelText("运行重合策略")).toBeNull();
		expect(screen.queryByText("运行重合策略")).toBeNull();

		const directRadio = screen.getByRole("radio", { name: /到点直接运行智能体/ });
		expect(directRadio.getAttribute("aria-checked")).toBe("true");
		expect(screen.queryByText("第一步 · 运行脚本")).toBeNull();

		fireEvent.click(screen.getByRole("radio", { name: /先运行脚本，按结果调用智能体/ }));
		expect(screen.getByText("第一步 · 运行脚本")).toBeTruthy();
		expect(screen.queryByPlaceholderText(/一句话说明/)).toBeNull();
	});

	it("opens AI studio cleanly without forced draft text and lets starter chips fill the prompt", async () => {
		ipcMocks.listSchedules.mockResolvedValue([]);
		useComposer.setState({ drafts: {}, focusNonce: {} });
		useSessions.setState({
			hasLoaded: true,
			loadError: null,
			workspaces: [
				{
					id: "ws-1",
					name: "omp-workspace",
					path: "/tmp/repo",
					kind: "project",
					sort: 0,
					mode: "code",
				},
			],
			sessions: {},
		});

		render(<SchedulesPage />);
		fireEvent.click(await screen.findByRole("button", { name: /在对话中让 AI 生成/ }));
		expect(await screen.findByTestId("real-composer")).toBeTruthy();

		const draftId = usePendingSession.getState().selectedId ?? "";
		expect(usePendingSession.getState().drafts[draftId]?.opts.automationMode).toBe(true);
		expect(useComposer.getState().drafts[draftId] ?? "").toBe("");
		expect(useComposer.getState().focusNonce[draftId]).toBeGreaterThan(0);

		const dailyChip = screen.getByRole("button", { name: "每天总结代码提交" });
		expect(screen.getByRole("button", { name: "监听报错再分析" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "定时跑本地脚本" })).toBeTruthy();

		fireEvent.click(dailyChip);
		expect(useComposer.getState().drafts[draftId]).toContain("git");
	});

	it("shows edit title and save button when customizing an existing automation draft", async () => {
		ipcMocks.listSchedules.mockResolvedValue([]);
		useSchedulesStore.getState().openCreate({
			id: sampleSchedule.id,
			name: sampleSchedule.name,
			prompt: sampleSchedule.prompt,
			cwd: sampleSchedule.cwd,
			cadence: sampleSchedule.cadence,
			agentTrigger: sampleSchedule.agentTrigger,
			probeCommand: sampleSchedule.probeCommand,
		});

		render(<SchedulesPage />);
		expect(await screen.findByRole("heading", { name: "编辑自动化" })).toBeTruthy();
		expect(screen.getByRole("button", { name: /保存更改/ })).toBeTruthy();
		expect(screen.queryByRole("button", { name: /创建自动化/ })).toBeNull();
	});

	it("opens config studio on New Automation, mounts PromptComposer when workspace exists, and jumps with context preserved", async () => {
		ipcMocks.listSchedules.mockResolvedValue([]);
		useSessions.setState({
			hasLoaded: true,
			loadError: null,
			workspaces: [
				{
					id: "ws-1",
					name: "omp-workspace",
					path: "/tmp/repo",
					kind: "project",
					sort: 0,
					mode: "code",
				},
			],
			sessions: {},
		});

		render(<SchedulesPage />);
		fireEvent.click(await screen.findByRole("button", { name: /手动配置任务/ }));

		expect(screen.getByText("选择工作方式")).toBeTruthy();
		fireEvent.click(
			screen.getByRole("button", { name: /带当前配置去对话让 AI 帮写/ }),
		);

		expect(useUi.getState().centerView).toBe("session");
		const draftId = usePendingSession.getState().selectedId ?? "";
		expect(draftId.startsWith("local-draft:")).toBe(true);
		expect(
			usePendingSession.getState().drafts[draftId]?.opts.appendSystemPrompt,
		).toContain(AUTOMATION_COMPOSER_SYSTEM_PROMPT);
		expect(
			usePendingSession.getState().drafts[draftId]?.opts.appendSystemPrompt,
		).toContain("/tmp/repo");
	});

	it("renders single-canvas Home list with Status-vs-Action separation and opens unified 2-tab Workspace", async () => {
		const errorSchedule: Schedule = {
			...sampleSchedule,
			lastRunStatus: "error",
			lastRunPhase: "probe_only",
		};
		ipcMocks.listSchedules.mockResolvedValue([errorSchedule]);
		ipcMocks.listScheduleRuns.mockResolvedValue([
			{
				id: "r-err",
				scheduleId: "sched-1",
				sessionId: null,
				startedAt: "2026-11-17T18:30:00Z",
				finishedAt: "2026-11-17T18:30:01Z",
				status: "error",
				phase: "probe_only",
				probeOutput: "zsh: command not found: pnpm",
				summary: "前置脚本执行失败",
			},
			{
				id: "r-2",
				scheduleId: "sched-1",
				sessionId: null,
				startedAt: "2026-11-17T18:00:00Z",
				finishedAt: "2026-11-17T18:00:01Z",
				status: "ok",
				phase: "probe_quiet",
				probeOutput: "",
				summary: null,
			},
			{
				id: "r-1",
				scheduleId: "sched-1",
				sessionId: null,
				startedAt: "2026-11-17T17:30:00Z",
				finishedAt: "2026-11-17T17:30:01Z",
				status: "ok",
				phase: "probe_quiet",
				probeOutput: "",
				summary: null,
			},
		]);

		render(<SchedulesPage />);

		expect(await screen.findByText("已中止 · 脚本报错")).toBeTruthy();
		const inspectBtn = screen.getByRole("button", {
			name: /查看报错与修复方案/,
		});
		fireEvent.click(inspectBtn);

		expect(await screen.findByRole("tab", { name: "概览与记录" })).toBeTruthy();
		expect(screen.getByRole("tab", { name: "规则配置" })).toBeTruthy();
		expect(
			await screen.findByText(/本地脚本执行报错，已安全中止/),
		).toBeTruthy();
		expect(await screen.findByText(/已折叠 2 次无新变化运行/)).toBeTruthy();
		expect(screen.getByText(/zsh: command not found: pnpm/)).toBeTruthy();

		fireEvent.click(screen.getByRole("tab", { name: "规则配置" }));
		expect(
			screen.getByRole("button", { name: /保存更改/ }),
		).toBeTruthy();
		expect(screen.queryByLabelText("运行重合策略")).toBeNull();
		expect(screen.queryByText("运行重合策略")).toBeNull();

		act(() => {
			useSchedulesStore.getState().leaveSubpage();
		});
		expect(await screen.findByText("关闭 Vecway 后继续运行")).toBeTruthy();
	});

	it("renders Markdown summaries in the error banner and compact run history", async () => {
		const run: ScheduleRun = {
			id: "markdown-run",
			scheduleId: sampleSchedule.id,
			sessionId: null,
			startedAt: "2026-11-17T18:30:00Z",
			finishedAt: "2026-11-17T18:30:01Z",
			status: "error",
			phase: "agent",
			summary: "**加粗**\n\n1. 检查 `pnpm` 命令\n2. 重试运行\n\n- 保留日志",
		};
		ipcMocks.listScheduleRuns.mockResolvedValue([run]);
		useSchedulesStore.setState({ runs: { [sampleSchedule.id]: [run] } });

		const { container } = render(
			<AutomationOverviewTab
				schedule={{ ...sampleSchedule, runMode: "local" }}
				attention={null}
				onSwitchToConfig={() => {}}
			/>,
		);

		await waitFor(() => {
			const summaries = container.querySelectorAll("[data-md-root]");
			expect(summaries).toHaveLength(2);
			for (const summary of summaries) {
				expect(summary.querySelector("strong")?.textContent).toBe("加粗");
				expect(summary.querySelectorAll("ol > li")).toHaveLength(2);
				expect(summary.querySelector("ol > li code")?.textContent).toBe("pnpm");
				expect(summary.querySelector("ul > li")?.textContent).toBe("保留日志");
				expect(summary.textContent).not.toContain("**");
			}
		});
	});

	it("requires explicit confirmation before releasing an unpaged awaiting run", async () => {
		const waiting: ScheduleRun = {
			id: "old-wait", scheduleId: "sched-1", sessionId: "session-1",
			startedAt: "2026-11-17T17:00:00Z", finishedAt: "2026-11-17T17:01:00Z",
			status: "ok", phase: "awaiting", summary: null,
		};
		ipcMocks.listScheduleRuns.mockResolvedValue([]);
		ipcMocks.listSchedules.mockResolvedValue([sampleSchedule]);
		ipcMocks.listReleasableScheduleRuns.mockResolvedValue([
			waiting,
			{ ...waiting, id: "active", status: "running" },
			{ ...waiting, id: "other", phase: "agent" },
		]);
		ipcMocks.confirmDialog.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		ipcMocks.releaseAwaitingScheduleRun.mockImplementation(async () => {
			ipcMocks.listReleasableScheduleRuns.mockResolvedValue([]);
		});
		render(<AutomationOverviewTab schedule={{ ...sampleSchedule, runMode: "local" }} attention={null} onSwitchToConfig={() => {}} />);

		const button = await screen.findByRole("button", { name: "解除等待并继续排队" });
		expect(screen.getAllByRole("button", { name: "解除等待并继续排队" })).toHaveLength(1);
		fireEvent.click(button);
		await waitFor(() => expect(ipcMocks.confirmDialog).toHaveBeenCalledTimes(1));
		expect(ipcMocks.confirmDialog.mock.calls[0][0]).toContain("原会话不会停止");
		expect(ipcMocks.releaseAwaitingScheduleRun).not.toHaveBeenCalled();
		await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
		fireEvent.click(button);
		await waitFor(() => expect(ipcMocks.releaseAwaitingScheduleRun).toHaveBeenCalledWith("sched-1", "old-wait"));
		await waitFor(() => expect(screen.queryByRole("button", { name: "解除等待并继续排队" })).toBeNull());
		expect(ipcMocks.listScheduleRuns).toHaveBeenCalled();
		expect(ipcMocks.listSchedules).toHaveBeenCalled();
	});

	it("resumes the identified unpaged waiting run and refreshes schedule data", async () => {
		const waiting: ScheduleRun = {
			id: "old-wait", scheduleId: "sched-1", sessionId: "session-1",
			startedAt: "2026-11-17T17:00:00Z", finishedAt: "2026-11-17T17:01:00Z",
			status: "ok", phase: "awaiting", summary: null,
		};
		ipcMocks.listScheduleRuns.mockResolvedValue([]);
		ipcMocks.listSchedules.mockResolvedValue([sampleSchedule]);
		ipcMocks.listReleasableScheduleRuns.mockResolvedValue([waiting]);
		const loadSessions = vi.spyOn(useSessions.getState(), "load").mockResolvedValue();
		render(<AutomationOverviewTab schedule={{ ...sampleSchedule, runMode: "local" }} attention={null} onSwitchToConfig={() => {}} />);
		fireEvent.click(await screen.findByRole("button", { name: "继续处理" }));
		await waitFor(() => expect(ipcMocks.resumeAwaitingScheduleRun).toHaveBeenCalledWith("sched-1", "old-wait"));
		await waitFor(() => expect(loadSessions).toHaveBeenCalled());
		expect(ipcMocks.listScheduleRuns).toHaveBeenCalled();
		expect(ipcMocks.listSchedules).toHaveBeenCalled();
		loadSessions.mockRestore();
	});

	it("shows the actual resume error without releasing the waiting run", async () => {
		const waiting: ScheduleRun = {
			id: "old-wait", scheduleId: "sched-1", sessionId: "session-1",
			startedAt: "2026-11-17T17:00:00Z", finishedAt: "2026-11-17T17:01:00Z",
			status: "ok", phase: "awaiting", summary: null,
		};
		ipcMocks.listScheduleRuns.mockResolvedValue([]);
		ipcMocks.listReleasableScheduleRuns.mockResolvedValue([waiting]);
		ipcMocks.resumeAwaitingScheduleRun.mockRejectedValue("resume failed");
		render(<AutomationOverviewTab schedule={{ ...sampleSchedule, runMode: "local" }} attention={null} onSwitchToConfig={() => {}} />);
		fireEvent.click(await screen.findByRole("button", { name: "继续处理" }));
		await waitFor(() => expect(useToasts.getState().items.some((item) => item.text.includes("resume failed"))).toBe(true));
		expect(ipcMocks.releaseAwaitingScheduleRun).not.toHaveBeenCalled();
	});
});
