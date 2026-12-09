// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolResultInfo, TurnCheckpoint } from "../../lib/contracts";
import type { StepShape } from "./ExecutionDisclosure";

vi.mock("../../lib/ipc", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/ipc")>()),
	gitDiff: vi.fn(async () => "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n export { a };"),
	gitDiffStats: vi.fn(async () => []),
}));

vi.mock("../../stores/filePreview", () => ({
	openFileLink: vi.fn(async () => {}),
}));

import { gitDiff, gitDiffStats } from "../../lib/ipc";
import { clearTurnDiffStatsCacheForTest, TurnDiffCard } from "./TurnDiffCard";
import { collectTurnDiffSummary, hasTurnEditedFiles, isLocalFilePath } from "./turnDiffs";
import { toolFilePaths } from "./turnGrouping";

afterEach(() => {
	cleanup();
	clearTurnDiffStatsCacheForTest();
	vi.clearAllMocks();
});

const makeToolStep = (
	id: string,
	name: string,
	args: Record<string, unknown>,
	result?: ToolResultInfo,
): StepShape => ({
	id: `step-${id}`,
	kind: "tool",
	call: { id, name, args, intent: null },
	result,
});

describe("TurnDiffCard & collectTurnDiffSummary", () => {
	it("discovers compacted hashline target paths", () => {
		const args = { paths: ["src/a.ts", "src/b.ts", "src/a.ts", "", " "] };
		expect(toolFilePaths(args)).toEqual(["src/a.ts", "src/b.ts"]);
		const summary = collectTurnDiffSummary({ steps: [makeToolStep("compact", "edit", args)] });
		expect(summary.files.map((file) => file.path)).toEqual(["src/a.ts", "src/b.ts"]);
	});
	it("renders nothing when a turn only ran read/search tools without file changes", () => {
		const steps: StepShape[] = [
			makeToolStep("c1", "read", { path: "src/app.tsx" }, {
				toolCallId: "c1",
				toolName: "read",
				text: "1: export function App() {}",
				isError: false,
				details: null,
			}),
		];
		const { container } = render(
			<TurnDiffCard sessionId="s1" steps={steps} sessionCwd="/repo" isLatestTurn />,
		);
		expect(container.querySelector("[data-turn-diff-card]")).toBeNull();
	});

	it("aggregates multiple edits, synthesizes new-file write diffs, and auto-expands single-file card", () => {
		const diff1 = "@@ -10,3 +10,4 @@\n const x = 1;\n-const y = 2;\n+const y = 3;\n+const z = 4;";
		const steps: StepShape[] = [
			makeToolStep("c1", "edit", { path: "/repo/src/MessageList.tsx" }, {
				toolCallId: "c1",
				toolName: "edit",
				text: "edited",
				isError: false,
				details: { diff: diff1 },
			}),
		];
		const { container } = render(
			<TurnDiffCard sessionId="s1" steps={steps} sessionCwd="/repo" isLatestTurn />,
		);
		const card = container.querySelector("[data-turn-diff-card]");
		expect(card).not.toBeNull();
		expect(card?.textContent).toContain("1 个文件已更改");
		expect(card?.textContent).toContain("+2");
		expect(card?.textContent).toContain("−1");

		const headerBtn = screen.getByRole("button", { name: /1 个文件已更改/ });
		expect(headerBtn.getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(headerBtn);
		expect(headerBtn.getAttribute("aria-expanded")).toBe("true");
		expect(screen.getByText("src/MessageList.tsx")).toBeTruthy();
		// Single-file card auto-expands its inline DiffView on first open
		expect(card?.textContent).toContain("const z = 4;");
	});

	it("keeps the last file and its diff accessible in a keyboard-focusable large change list", () => {
		const files = Array.from({ length: 76 }, (_, i) => ({
			path: `src/features/nested/${i}/update.ts`,
			content: `export const update = ${i};`,
		}));
		const steps = files.map(({ path, content }, i) => {
			const id = `c${i}`;
			return makeToolStep(id, "write", { path, content }, {
				toolCallId: id,
				toolName: "write",
				text: "created",
				isError: false,
				details: null,
			});
		});

		render(<TurnDiffCard sessionId="s1" steps={steps} />);
		fireEvent.click(screen.getByRole("button", { name: /76 个文件已更改/ }));

		const list = screen.getByRole("region", { name: "76 个文件已更改" });
		expect(list.tabIndex).toBe(0);
		expect(list.classList.contains("overflow-y-auto")).toBe(true);
		const lastFile = files[75];
		const row = within(list).getByRole("button", { name: new RegExp(lastFile.path) });
		expect(within(row).getByTitle(lastFile.path).textContent).toBe(lastFile.path);

		fireEvent.click(row);
		expect(list.textContent).toContain(lastFile.content);
	});

	it("supports non-exclusive multi-file expansion, expand/collapse all, and checkpoint status/undone merge", async () => {
		vi.mocked(gitDiffStats).mockResolvedValueOnce([
			{ path: "src/newFile.ts", added: 2, deleted: 0, binary: false },
			{ path: "src/oldFile.ts", added: 0, deleted: 1, binary: false },
			{ path: "src/removed.ts", added: 0, deleted: 3, binary: false },
		]);
		vi.mocked(gitDiff).mockImplementationOnce(async () => "+1|export const a = 1;\n+2|export const b = 2;")
			.mockImplementationOnce(async () => "@@ -1,2 +1,1 @@\n-const dead = true;\n export const ok = true;");
		const steps: StepShape[] = [
			makeToolStep("c1", "write", { path: "/repo/src/newFile.ts", content: "export const a = 1;\nexport const b = 2;\n" }, {
				toolCallId: "c1",
				toolName: "write",
				text: "created",
				isError: false,
				details: null,
			}),
			makeToolStep("c2", "edit", { path: "/repo/src/oldFile.ts" }, {
				toolCallId: "c2",
				toolName: "edit",
				text: "edited",
				isError: false,
				details: { diff: "@@ -1,2 +1,1 @@\n-const dead = true;\n export const ok = true;" },
			}),
		];
		const cp: TurnCheckpoint = {
			turnId: "t1",
			sessionId: "s1",
			userItemId: "u1",
			prompt: "update files",
			before: "def5678",
			after: "abc1234",
			headBefore: null,
			headAfter: null,
			commits: [],
			endedAt: "2026-11-13T08:00:00Z",
			restorable: true,
			undone: true,
			files: [
				{ status: "A", path: "src/newFile.ts" },
				{ status: "M", path: "src/oldFile.ts" },
				{ status: "D", path: "src/removed.ts" },
			],
		};

		const summary = collectTurnDiffSummary({ steps, turnCheckpoint: cp, cwd: "/repo" });
		expect(summary.files.map((f) => `${f.status}:${f.path}`)).toEqual([
			"A:src/newFile.ts",
			"M:src/oldFile.ts",
			"D:src/removed.ts",
		]);
		expect(summary.totalAdds).toBe(2);
		expect(summary.totalDels).toBe(1);
		expect(summary.undone).toBe(true);

		const { container } = render(
			<TurnDiffCard
				sessionId="s1"
				steps={steps}
				turnCheckpoint={cp}
				sessionCwd="/repo"
				isLatestTurn
			/>,
		);
		expect(container.textContent).toContain("3 个文件已更改");
		expect(container.textContent).toContain("已撤回");

		await waitFor(() => expect(screen.getByRole("button", { name: /3 个文件已更改/ }).textContent).toContain("−4"));

		// Open card
		fireEvent.click(screen.getByRole("button", { name: /3 个文件已更改/ }));
		const expandAllBtn = screen.getByRole("button", { name: "展开全部" });
		fireEvent.click(expandAllBtn);

		await waitFor(() => expect(container.textContent).toContain("export const b = 2;"));
		await waitFor(() => expect(container.textContent).toContain("const dead = true;"));
		expect(screen.getByRole("button", { name: "收起全部" })).toBeTruthy();
	});

	const checkpoint = (files: TurnCheckpoint["files"], overrides: Partial<TurnCheckpoint> = {}): TurnCheckpoint => ({
		turnId: "turn", sessionId: "s1", userItemId: "user", prompt: "change files",
		before: "before", after: "after", headBefore: null, headAfter: null,
		commits: [], endedAt: "2026-11-13T08:00:00Z", restorable: true, undone: false,
		files, ...overrides,
	});

	it("excludes non-file URIs from estimates, summaries, and rendered cards", () => {
		const steps = ["agent://RightTabsGuiAcceptance", "proc://job/kill"].map((path, i) =>
			makeToolStep(`uri-${i}`, "write", { path, content: "not a file" }, {
				toolCallId: `uri-${i}`, toolName: "write", text: "sent", isError: false,
				details: { diff: "+1|not a file" },
			}));
		expect(hasTurnEditedFiles(steps)).toBe(false);
		expect(collectTurnDiffSummary({ steps }).files).toEqual([]);
		const { container } = render(<TurnDiffCard sessionId="s1" steps={steps} />);
		expect(container.querySelector("[data-turn-diff-card]")).toBeNull();
		expect(isLocalFilePath(" ")).toBe(false);
		expect(isLocalFilePath("file:///repo/a.ts")).toBe(true);
	});

	it("hydrates uncommitted snapshot totals before expansion and preserves them after loading a patch", async () => {
		vi.mocked(gitDiffStats).mockResolvedValueOnce([
			{ path: "/repo/subagent.ts", added: 40, deleted: 3, binary: false },
			{ path: "other.ts", added: 8, deleted: 2, binary: false },
		]);
		const { container } = render(<TurnDiffCard sessionId="s1" steps={[]} sessionCwd="/repo"
			turnCheckpoint={checkpoint([{ path: "subagent.ts", status: "M" }, { path: "other.ts", status: "M" }])} />);
		const header = screen.getByRole("button", { name: /2 个文件已更改/ });
		expect(header.textContent).not.toContain("+0");
		await waitFor(() => expect(header.textContent).toContain("+48"));
		expect(header.textContent).toContain("−5");
		expect(gitDiffStats).toHaveBeenCalledWith("/repo", "after", "before");
		expect(gitDiff).not.toHaveBeenCalled();
		fireEvent.click(header);
		const row = screen.getByRole("button", { name: /subagent.ts/ });
		expect(row.textContent).toContain("+40");
		expect(row.textContent).toContain("−3");
		fireEvent.click(row);
		await waitFor(() => expect(gitDiff).toHaveBeenCalledWith("/repo", "subagent.ts", "after"));
		await waitFor(() => expect(container.textContent).toContain("const b = 2;"));
		expect(header.textContent).toContain("+48");
		expect(header.textContent).toContain("−5");
	});

	it("replaces inaccurate tool counts and partial patches with authoritative snapshot data", async () => {
		vi.mocked(gitDiffStats).mockResolvedValueOnce([{ path: "A.ts", added: 50, deleted: 0, binary: false }]);
		vi.mocked(gitDiff).mockResolvedValueOnce("+1|snapshot-only-content");
		const steps = [makeToolStep("edit-A", "edit", { path: "A.ts" }, {
			toolCallId: "edit-A", toolName: "edit", text: "edited", isError: false,
			details: { diff: "-1|old\n-2|old2\n+1|partial-tool-content\n+2|partial2" },
		})];
		render(<TurnDiffCard sessionId="s1" steps={steps} sessionCwd="/repo"
			turnCheckpoint={checkpoint([{ path: "A.ts", status: "A" }])} />);
		const header = screen.getByRole("button", { name: /1 个文件已更改/ });
		await waitFor(() => expect(header.textContent).toContain("+50"));
		expect(header.textContent).toContain("−0");
		fireEvent.click(header);
		expect(screen.queryByText("partial-tool-content", { exact: false })).toBeNull();
		await screen.findByText("snapshot-only-content", { exact: false });
		expect(gitDiff).toHaveBeenCalledWith("/repo", "A.ts", "after");
		expect(header.textContent).toContain("+50");
		expect(header.textContent).toContain("−0");
	});

	it("omits partial header totals and never reads working-tree patches without a snapshot", () => {
		const steps = [makeToolStep("known", "write", { path: "known.ts", content: "one\ntwo" }, {
			toolCallId: "known", toolName: "write", text: "written", isError: false, details: null,
		})];
		const cp = checkpoint([{ path: "unknown.ts", status: "M" }], { restorable: false });
		expect(collectTurnDiffSummary({ steps, turnCheckpoint: cp }).allCountsKnown).toBe(false);
		render(<TurnDiffCard sessionId="s1" steps={steps} sessionCwd="/repo" turnCheckpoint={cp} isLatestTurn />);
		const header = screen.getByRole("button", { name: /2 个文件已更改/ });
		expect(header.textContent).not.toContain("+2");
		fireEvent.click(header);
		expect(screen.getByTitle("known.ts").closest("button")?.textContent).toContain("+2");
		fireEvent.click(screen.getByRole("button", { name: /unknown.ts/ }));
		expect(gitDiff).not.toHaveBeenCalled();
		expect(gitDiffStats).not.toHaveBeenCalled();
	});

	it.each([false, true])("labels binary files without fake line counts (all binary: %s)", async (allBinary) => {
		vi.mocked(gitDiffStats).mockResolvedValueOnce([
			{ path: "image.png", added: 0, deleted: 0, binary: true },
			{ path: "other", added: allBinary ? 0 : 7, deleted: allBinary ? 0 : 2, binary: allBinary },
		]);
		render(<TurnDiffCard sessionId="s1" steps={[]} sessionCwd="/repo" turnCheckpoint={checkpoint([
			{ path: "image.png", status: "A" }, { path: "other", status: "M" },
		])} />);
		const header = screen.getByRole("button", { name: /2 个文件已更改/ });
		fireEvent.click(header);
		const row = screen.getByRole("button", { name: /image.png/ });
		await waitFor(() => expect(row.textContent).toContain("二进制"));
		expect(row.textContent).not.toContain("+0");
		if (allBinary) {
			expect(header.textContent).not.toMatch(/[+−]\d/);
		} else {
			expect(header.textContent).toContain("+7");
			expect(header.textContent).toContain("−2");
		}
		fireEvent.click(row);
		expect(screen.getByText("暂无可显示的行级差异")).toBeTruthy();
		expect(gitDiff).not.toHaveBeenCalled();
	});
});
