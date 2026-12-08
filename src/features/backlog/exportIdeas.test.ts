import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	saveDialog: vi.fn(),
	backlogExportMarkdown: vi.fn(),
	copyText: vi.fn(async () => undefined),
	toastSuccess: vi.fn(),
	toastError: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mocks.saveDialog }));
vi.mock("../../lib/ipc", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../lib/ipc")>();
	return { ...actual, backlogExportMarkdown: mocks.backlogExportMarkdown };
});
vi.mock("../../lib/dialogs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../lib/dialogs")>();
	return { ...actual, copyText: mocks.copyText };
});
vi.mock("../../lib/toast", () => ({
	toast: {
		success: mocks.toastSuccess,
		error: mocks.toastError,
		info: vi.fn(),
	},
}));

import type { BacklogItem, SessionMeta } from "../../lib/contracts";
import { DEFAULT_SETTINGS, useSettings } from "../settings/store";
import { buildIdeasMarkdown, exportIdeasToMarkdown, resolveIdeasExportTarget } from "./exportIdeas";

function makeItem(over: Partial<BacklogItem> = {}): BacklogItem {
	return {
		id: "b1",
		text: "Fix dock wrap [图片: /Users/me/.omp-workspace/images/shot 1.png]",
		kind: "bug",
		refs: [],
		status: "inbox",
		targetSessionId: null,
		projectDir: "/Users/me/Documents/Vecway",
		createdAt: "2026-12-03T10:00:00Z",
		updatedAt: "2026-12-03T10:00:00Z",
		deletedAt: null,
		...over,
	};
}

const sampleSession: SessionMeta = {
	id: "s1",
	label: "#1",
	title: "Layout audit",
	cwd: "/Users/me/Documents/Vecway",
	file: "/Users/me/.omp/sessions/s1.jsonl",
	status: "idle",
	archived: false,
	pinned: false,
	createdAt: "2026-12-03T09:00:00Z",
	updatedAt: "2026-12-03T09:30:00Z",
} as SessionMeta;

beforeEach(() => {
	vi.clearAllMocks();
	useSettings.setState({ settings: { ...DEFAULT_SETTINGS }, error: null });
});

afterEach(() => {
	vi.clearAllMocks();
});

describe("resolveIdeasExportTarget", () => {
	const now = new Date(2026, 11, 3, 18, 0, 0);

	it("follows the item project dir and prompts when no custom directory is configured", () => {
		const target = resolveIdeasExportTarget([makeItem()], "/Users/me/Other", {
			ideasExportDir: null,
		}, now);
		expect(target.dir).toBe("/Users/me/Documents/Vecway");
		expect(target.fileName).toBe("vecway-idea-2026-12-03.md");
		expect(target.defaultPath).toBe("/Users/me/Documents/Vecway/vecway-idea-2026-12-03.md");
		expect(target.directSave).toBe(false);
	});

	it("saves directly when a custom export directory is configured", () => {
		const target = resolveIdeasExportTarget(
			[makeItem(), makeItem({ id: "b2", projectDir: "/Users/me/Documents/Other" })],
			"/Users/me/Documents/Vecway",
			{ ideasExportDir: "~/Documents/AgentTasks/" },
			now,
		);
		expect(target.dir).toBe("~/Documents/AgentTasks");
		expect(target.fileName).toBe("ideas-2026-12-03.md");
		expect(target.defaultPath).toBe("~/Documents/AgentTasks/ideas-2026-12-03.md");
		expect(target.directSave).toBe(true);
	});
});

describe("buildIdeasMarkdown", () => {
	const now = new Date(2026, 11, 3, 18, 0, 0);

	it("renders a single item with local image path (angle-bracketed for spaces) and related context", () => {
		const it = makeItem({
			refs: [
				{ kind: "session", sessionId: "s1", path: null, text: null, lines: null },
				{ kind: "file", sessionId: null, path: "src/App.tsx", text: null, lines: "10-20" },
			],
		});
		const { markdown, assets } = buildIdeasMarkdown([it], { s1: sampleSession }, now);
		expect(assets).toEqual([]);
		expect(markdown).toContain("![图片 #1](</Users/me/.omp-workspace/images/shot 1.png>)");
		expect(markdown).toContain("`src/App.tsx`");
		expect(markdown).toContain("/Users/me/.omp/sessions/s1.jsonl");
	});

	it("groups multi-project batches with checklists and inline local image paths", () => {
		const a = makeItem({ id: "a", kind: "bug", projectDir: "/Users/me/RepoA" });
		const b = makeItem({
			id: "b",
			kind: "idea",
			text: "Second line\ncontinued",
			projectDir: "/Users/me/RepoB",
		});
		const { markdown, assets } = buildIdeasMarkdown([a, b], {}, now);
		expect(markdown).toContain("## 项目：RepoA");
		expect(markdown).toContain("## 项目：RepoB");
		expect(markdown).toContain("- [ ] **1. 【缺陷】**");
		expect(markdown).toContain("- [ ] **2. 【想法】** Second line\n  continued");
		expect(assets).toEqual([]);
		expect(markdown).toContain("![图片 #1](</Users/me/.omp-workspace/images/shot 1.png>)");
	});
});

describe("exportIdeasToMarkdown", () => {
	it("writes directly when custom dir is set and surfaces a Copy path toast action", async () => {
		useSettings.setState({
			settings: { ...DEFAULT_SETTINGS, ideasExportDir: "/Users/me/AgentTasks" },
			error: null,
		});
		mocks.backlogExportMarkdown.mockResolvedValue({
			path: "/Users/me/AgentTasks/vecway-idea-2026-12-03.md",
			copiedImages: 0,
			missingImages: 0,
		});

		const ok = await exportIdeasToMarkdown([makeItem()], { currentProject: null, sessions: {} });
		expect(ok).toBe(true);
		expect(mocks.saveDialog).not.toHaveBeenCalled();
		expect(mocks.backlogExportMarkdown).toHaveBeenCalledWith(
			expect.stringMatching(/^\/Users\/me\/AgentTasks\/vecway-idea-\d{4}-\d{2}-\d{2}\.md$/),
			expect.any(String),
			false,
			[],
		);
		expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
		const action = mocks.toastSuccess.mock.calls[0][2] as { label: string; onClick: () => void };
		expect(action.label).toBe("复制路径");
		action.onClick();
		expect(mocks.copyText).toHaveBeenCalledWith(
			"/Users/me/AgentTasks/vecway-idea-2026-12-03.md",
			{ label: "已复制导出文件路径" },
		);
	});

	it("returns false silently when user cancels the save dialog", async () => {
		mocks.saveDialog.mockResolvedValue(null);
		const ok = await exportIdeasToMarkdown([makeItem()], { currentProject: "/Users/me/Documents/Vecway", sessions: {} });
		expect(ok).toBe(false);
		expect(mocks.backlogExportMarkdown).not.toHaveBeenCalled();
		expect(mocks.toastSuccess).not.toHaveBeenCalled();
		expect(mocks.toastError).not.toHaveBeenCalled();
	});
});


it("exports file tags as inline Markdown links with spaced targets", () => {
	const { markdown } = buildIdeasMarkdown([makeItem({ text: "Read [文件: /docs/report (final).pdf] and [File #9: /docs/readme.txt]" })], {});
	expect(markdown).toContain("[report (final).pdf](</docs/report (final).pdf>)");
	expect(markdown).toContain("[readme.txt](/docs/readme.txt)");
});
