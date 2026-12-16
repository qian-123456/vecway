// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn(), openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (s: string) => s, isTauri: () => false, invoke: vi.fn(async () => []) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { ToolResultInfo, TranscriptItem } from "../../lib/contracts";
import { ExecutionDisclosure, TurnSteps } from "./ExecutionDisclosure";
import type { TurnStep } from "./turnGrouping";
import type { RequestStat } from "./requestStats";

afterEach(cleanup);

const item = { id: "a1", kind: "assistant" } as TranscriptItem;

function toolStep(id: string, name: string, args: unknown = {}): TurnStep {
	return { id: `call-${id}`, kind: "tool", item, call: { id, name, args, intent: null } };
}

describe("TurnSteps status", () => {
	it("marks a failed call from toolResultsByCallId as 运行失败 (results are absorbed by the transcript filter)", () => {
		const results = new Map<string, ToolResultInfo>([
			["c1", { toolCallId: "c1", toolName: "bash", text: "boom", isError: true } as ToolResultInfo],
		]);
		render(
			<TurnSteps
				sessionId="s"
				steps={[toolStep("c1", "bash", { command: "false" })]}
				toolResultsByCallId={results}
			/>,
		);
		expect(screen.getByText("运行失败")).toBeTruthy();
		expect(screen.queryByText("已运行")).toBeNull();
	});
});

it("opens the selected command image and leaves the text output in place", () => {
	const result: ToolResultInfo = {
		toolCallId: "image-command",
		toolName: "bash",
		text: "Rendered both frames",
		isError: false,
		details: null,
		images: [
			{ mimeType: "image/png", path: "/omp/blobs/first.png" },
			{ mimeType: "image/png", data: "aW1hZ2U=" },
			{ mimeType: "image/png" },
		],
	};
	render(
		<TurnSteps
			sessionId="command-image-session"
			steps={[toolStep(result.toolCallId, "bash", { command: "render frames" })]}
			toolResultsByCallId={new Map([[result.toolCallId, result]])}
		/>,
	);
	expect(screen.queryByRole("button", { name: "预览输出图片 2" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: /3 张图片/ }));
	expect(screen.getByText("Rendered both frames")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "预览输出图片 2" }));
	const dialog = screen.getByRole("dialog");
	expect(within(dialog).getByRole("img", { name: "预览输出图片 2" }).getAttribute("src"))
		.toBe("data:image/png;base64,aW1hZ2U=");
	fireEvent.keyDown(window, { key: "ArrowRight" });
	expect(within(dialog).getByText("无法加载这张图片")).toBeTruthy();
	fireEvent.keyDown(window, { key: "ArrowRight" });
	expect(within(dialog).getByRole("img", { name: "预览输出图片 1" }).getAttribute("src"))
		.toBe("/omp/blobs/first.png");
	fireEvent.keyDown(window, { key: "Escape" });
	expect(screen.queryByRole("dialog")).toBeNull();
	expect(screen.getByText("Rendered both frames")).toBeTruthy();
});

describe("TurnSteps forceExpanded", () => {
	const steps = [toolStep("c1", "bash", { command: "echo hi" })];
	const results = new Map<string, ToolResultInfo>([
		["c1", { toolCallId: "c1", toolName: "bash", text: "hi-output", isError: false } as ToolResultInfo],
	]);

	it("true → null keeps the card open instead of collapsing it", () => {
		const { rerender } = render(
			<TurnSteps sessionId="s" steps={steps} toolResultsByCallId={results} forceExpanded />,
		);
		expect(screen.getByText("hi-output")).toBeTruthy();
		act(() => {
			rerender(
				<TurnSteps sessionId="s" steps={steps} toolResultsByCallId={results} forceExpanded={null} />,
			);
		});
		expect(screen.getByText("hi-output")).toBeTruthy();
	});

	it("a highlighted target opens only its own card", () => {
		const two = [
			toolStep("h1", "bash", { command: "echo one" }),
			toolStep("h2", "read", { path: "x.ts" }),
		];
		const res = new Map<string, ToolResultInfo>([
			["h1", { toolCallId: "h1", toolName: "bash", text: "one-out", isError: false } as ToolResultInfo],
			["h2", { toolCallId: "h2", toolName: "read", text: "two-out", isError: false } as ToolResultInfo],
		]);
		render(
			<TurnSteps
				sessionId="s"
				steps={two}
				toolResultsByCallId={res}
				forceExpanded
				highlightedStepId="h2"
			/>,
		);
		expect(screen.getByText("two-out")).toBeTruthy();
		expect(screen.queryByText("one-out")).toBeNull();
	});
});

describe("ExecutionDisclosure turn summary", () => {
	it("omits summary rows until a live request completes, then shows request and cache totals", () => {
		const props = {
			sessionId: "live-summary",
			steps: [toolStep("summary-call", "bash")],
			liveOpen: true,
			isStreaming: true,
			startedAt: Date.now(),
			durationMs: 1000,
		};
		const { container, rerender } = render(<ExecutionDisclosure {...props} turnStats={[]} />);
		expect(container.querySelector("dl")).toBeNull();
		const stat: RequestStat = {
			startedAt: 1000, completedAt: 2000, durationMs: 1000, ttftMs: null, error: null,
			usage: { input: 0, output: 0, cacheRead: 73_000, cacheWrite: 0, totalTokens: 73_000, cost: null },
		};
		rerender(<ExecutionDisclosure {...props} turnStats={[stat]} />);
		const summary = within(container.querySelector("dl")!);
		expect(summary.getByText(/1\s*次/)).toBeTruthy();
		expect(summary.getByText("💾73K")).toBeTruthy();
		rerender(<ExecutionDisclosure {...props} liveOpen={false} turnStats={[stat]} />);
		expect(container.querySelector("dl")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /正在处理/ }));
		expect(container.querySelector("dl")).not.toBeNull();
	});
});
