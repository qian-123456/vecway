// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Item } from "../../core/types";
import { SubagentDetailPage } from "./SubagentDetailPage";
import type { TranscriptView } from "./transcript";
import * as apiModule from "../../core/api";
import { DialogHost } from "../../ui/Dialog";

const state = vi.hoisted(() => ({ view: {} as TranscriptView, messages: [] as Item[] }));
vi.mock("./transcript", () => ({ useSubagentTranscript: () => state.view }));
vi.mock("../../core/normalize", () => ({ normalizeTranscript: () => state.messages }));

const route = { name: "subagent" as const, path: "/s/session/subagents/agent", params: { id: "session", agentId: "agent" }, query: {} };

describe("SubagentDetailPage", () => {
	beforeEach(() => {
		state.view = {
			info: { agentId: "agent", summary: { id: "0-完整可读的子代理任务名称", status: "completed", model: "provider/long-model-name", tokens: 1200 }, prompt: "任务要求" },
			items: [], loading: false, error: null, refresh: vi.fn().mockResolvedValue(undefined),
		};
		state.messages = [{
			id: "answer", role: "assistant", kind: "assistant", text: "执行结果", thinking: "完整思考内容", images: [], ts: null, streaming: false,
			tools: [{ id: "tool", name: "read", intent: "读取配置文件", args: { path: "/project/config.json" }, status: "done", result: "完整工具结果" }],
		}];
	});
	afterEach(cleanup);

	it("keeps the full agent name in the header and full model name in overview", () => {
		render(<SubagentDetailPage route={route} />);
		expect(screen.getByText("完整可读的子代理任务名称")).toBeTruthy();
		expect(screen.getByText("provider/long-model-name")).toBeTruthy();
	});

	it("progressively discloses thinking, steps, and full tool parameters and results", () => {
		render(<SubagentDetailPage route={route} />);
		expect(screen.queryByText("完整思考内容")).toBeNull();
		expect(screen.queryByText(/读取.*config\.json/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "已处理" }));
		fireEvent.click(screen.getByRole("button", { name: "已思考" }));
		expect(screen.getByText("完整思考内容")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: /读取.*完成/ }));
		expect(screen.getAllByText((text) => text.includes("/project/config.json")).length).toBeGreaterThan(0);
		expect(screen.getByText("完整工具结果")).toBeTruthy();
		expect(screen.getByRole("button", { name: "复制完整输出" })).toBeTruthy();
	});

	it("serves subagent blob images through the registered parent session", () => {
		state.messages[0].tools = [{
			id: "sub-render", name: "bash", args: null, status: "done", result: "",
			images: [{ mimeType: "image/png", path: "/blobs/subagent.png" }],
		}];
		render(<SubagentDetailPage route={route} />);
		fireEvent.click(screen.getByRole("button", { name: "已处理" }));
		fireEvent.click(screen.getByRole("button", { name: /1 张图片/ }));
		expect(screen.getByRole("img", { name: "#1" }).getAttribute("src")).toContain("/sessions/session/image?path=");
	});

	it("uses a full-height action to expand long task requirements", () => {
		state.view.info!.prompt = "任务要求".repeat(150);
		render(<SubagentDetailPage route={route} />);
		const expand = screen.getByRole("button", { name: "展开全部" });
		expect(expand.className).toContain("min-h-11");
		fireEvent.click(expand);
		expect(screen.getByRole("button", { name: "收起" })).toBeTruthy();
	});

	it("offers an explicit retry when the detail cannot load", () => {
		state.view = { ...state.view, info: null, error: "网络连接中断" };
		render(<SubagentDetailPage route={route} />);
		expect(screen.getByText("网络连接中断")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
		expect(state.view.refresh).toHaveBeenCalledOnce();
	});

	it("keeps the first visible followup when it differs from the original assignment", () => {
		state.messages = [{ ...state.messages[0], id: "followup", role: "user", kind: "user", text: "请保留这条后续说明\n以及第二行", thinking: "", tools: [] }];
		render(<SubagentDetailPage route={route} />);
		const bubble = screen.getByText((_, element) => element?.children.length === 0 && element.textContent === "请保留这条后续说明\n以及第二行");
		expect(bubble.className).toContain("whitespace-pre-wrap");
		expect(bubble.className).toContain("px-[18px]");
		expect(bubble.className).toContain("py-3");
		expect(bubble.className).toContain("max-w-[85%]");
	});

	it("removes only the assignment already shown in the task card", () => {
		state.view.info!.prompt = "原始分配任务";
		const user: Item = { ...state.messages[0], id: "assignment", role: "user", kind: "user", text: "原始分配任务", thinking: "", tools: [] };
		state.messages = [user, state.messages[0], { ...user, id: "followup", text: "后续补充" }];
		render(<SubagentDetailPage route={route} />);
		expect(screen.getAllByText("原始分配任务")).toHaveLength(1);
		expect(screen.getByText("后续补充")).toBeTruthy();
	});

	it("shows live thinking only on the latest thinking-only message while running", () => {
		state.view.info!.summary.status = "running";
		state.messages.push({ ...state.messages[0], id: "live-thinking", text: "", thinking: "正在继续分析", tools: [] });
		const { rerender } = render(<SubagentDetailPage route={route} />);
		const thinking = screen.getByRole("button", { name: "思考中" });
		expect(screen.getByText("思考中").className).toContain("m-shimmer");
		fireEvent.click(screen.getByRole("button", { name: "已处理" }));
		expect(screen.getByRole("button", { name: "已思考" })).toBeTruthy();
		fireEvent.click(thinking);
		expect(screen.getByText("正在继续分析")).toBeTruthy();
		state.view.info!.summary.status = "completed";
		rerender(<SubagentDetailPage route={route} />);
		expect(screen.queryByRole("button", { name: "思考中" })).toBeNull();
		expect(screen.getAllByRole("button", { name: "已思考" })).toHaveLength(2);
	});

	it("shows the complete failure in a visible danger block without clipping long tokens", () => {
		const failure = `失败原因\n${"unbroken-error-token".repeat(30)}`;
		state.view.info!.summary.status = "failed";
		state.view.info!.output = failure;
		render(<SubagentDetailPage route={route} />);
		expect(screen.getByRole("alert").textContent).toContain(failure);
		const error = screen.getByRole("alert").querySelector("pre")!;
		expect(error.className).toContain("[overflow-wrap:anywhere]");
		expect(error.className).toContain("whitespace-pre-wrap");
		expect(screen.queryByText("产出")).toBeNull();
	});

	it("keeps tool failures complete and readable when their step is expanded", () => {
		const tool = state.messages[0].tools[0];
		tool.id = "tool-error-read";
		tool.status = "error";
		tool.result = `完整工具错误\n${"long-error".repeat(50)}`;
		render(<SubagentDetailPage route={route} />);
		fireEvent.click(screen.getByRole("button", { name: /读取.*失败/ }));
		const result = screen.getByText((_, element) => element?.tagName === "PRE" && element.textContent === tool.result);
		expect(result.className).toContain("text-m-danger");
		expect(result.className).toContain("[overflow-wrap:anywhere]");
		expect(screen.getByRole("button", { name: "复制完整输出" })).toBeTruthy();
	});

	it("requires parent-turn confirmation and displays a stop conflict without claiming success", async () => {
		state.view.info!.summary.status = "running";
		const apiSpy = vi.spyOn(apiModule, "api").mockRejectedValue(new apiModule.ApiError(409, "当前回合已结束"));
		render(<><SubagentDetailPage route={route} /><DialogHost /></>);
		const stopButton = screen.getByRole("button", { name: "停止当前回合" });
		fireEvent.click(stopButton);
		expect(await screen.findByText(/这会停止父会话的当前回合/)).toBeTruthy();
		expect(apiSpy).not.toHaveBeenCalled();
		fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "停止当前回合" }));
		await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("当前回合已结束"));
		expect(apiSpy).toHaveBeenCalledWith("POST", "/sessions/session/abort", undefined, { signal: expect.any(AbortSignal) });
		expect(state.view.refresh).not.toHaveBeenCalled();
		expect(stopButton.hasAttribute("disabled")).toBe(false);
		apiSpy.mockRestore();
	});
});
