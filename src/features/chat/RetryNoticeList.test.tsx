// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const rpcSend = vi.fn();
vi.mock("../../lib/ipc", () => ({
	rpcSend: (...a: unknown[]) => rpcSend(...a),
}));
vi.mock("../../lib/ensureLive", () => ({
	ensureLive: vi.fn(),
	isResumeCancelled: () => false,
}));
vi.mock("../../lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import type { TranscriptItem } from "../../lib/contracts";
import { toast } from "../../lib/toast";
import { useLive } from "../../stores/live";
import type { RetryEpisode } from "../../stores/retryNotice";
import { undoFallback } from "./fallbackUndo";
import { RetryEpisodeRow, RetryNoticeList } from "./RetryNoticeList";
import { withRetryEpisodes } from "./retryEpisodes";

const SID = "s1";
const r = (frame: Record<string, unknown>) =>
	act(() => useLive.getState().reduceFrame({ sessionId: SID, frame }));

beforeEach(() => {
	rpcSend.mockReset();
	rpcSend.mockResolvedValue({});
	useLive.setState({ sessions: {} });
	vi.mocked(toast.error).mockClear();
});
afterEach(cleanup);

function fallbackTurn() {
	r({ type: "config_update", model: "g/gem", thinkingLevel: "high" });
	r({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "429" });
	r({ type: "retry_fallback_applied", from: "g/gem", to: "m/mimo" });
	r({ type: "config_update", model: "m/mimo" });
}

it("removes recovered failures from the live tail but keeps their full details expandable", () => {
	render(<RetryNoticeList sessionId={SID} />);
	fallbackTurn();
	expect(screen.getByText(/自动重试/)).toBeTruthy();
	r({ type: "retry_fallback_succeeded", model: "m/mimo" });
	r({ type: "auto_retry_end", success: true, attempt: 1 });
	expect(screen.queryByText(/自动重试/)).toBeNull();
	const episode = useLive.getState().sessions[SID].retryHistory![0];
	render(<RetryEpisodeRow sessionId={SID} episode={episode} />);
	expect(screen.queryByText(/备用模型 m\/mimo 请求成功/)).toBeNull();
	expect(screen.getByRole("button", { name: "切回原模型" })).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: /本轮重试/ }));
	expect(screen.getByText(/自动重试/)).toBeTruthy();
	expect(screen.getByText(/备用模型 m\/mimo 请求成功/)).toBeTruthy();
});

it("reports fallback success only once OMP confirms the request, retaining the rejection", () => {
	const refusal = "gpt-6.3-astra is not supported via Chat Completions";
	const reason = `Request failed: 400 ${refusal}\nraw-http-request=/tmp/raw-request.json`;
	r({ type: "retry_fallback_applied", from: "g/gpt-6.3-astra", to: "m/mimo", role: "default", reason });
	const pending = useLive.getState().sessions[SID];
	const episode = { id: "pending", endedAt: 0, notices: pending.retryNotices! };
	const { rerender } = render(<RetryEpisodeRow sessionId={SID} episode={episode} />);
	expect(screen.getByRole("button", { name: "本轮已切换备用模型" })).toBeTruthy();
	r({ type: "retry_fallback_succeeded", model: "m/mimo", role: "default" });
	const recovered = useLive.getState().sessions[SID].retryHistory![0];
	rerender(<RetryEpisodeRow sessionId={SID} episode={{ ...recovered, notices: [
		{ kind: "retry_end", tone: "error", id: -1, ts: 0, text: "Earlier request failed" },
		...recovered.notices,
	] }} />);
	const chip = screen.getByRole("button", { name: "备用模型 请求成功" });
	expect(chip.className).toContain("--ok");
	expect(screen.queryByText(refusal, { exact: false })).toBeNull();
	fireEvent.click(chip);
	expect(screen.getByText("Earlier request failed")).toBeTruthy();
	expect(screen.getByText(refusal, { exact: false })).toBeTruthy();
	expect(screen.queryByText(/raw-http-request|raw-request.json/)).toBeNull();
});


it("splices the entry into the thread at the turn's position", () => {
	fallbackTurn();
	r({ type: "agent_end", timestamp: Date.parse("2026-10-20T10:00:05Z") });
	const item = (id: string, ts: string): TranscriptItem =>
		({ id, ts, kind: "assistant", hidden: false, toolCalls: [] }) as unknown as TranscriptItem;
	const out = withRetryEpisodes(
		[item("a", "2026-10-20T10:00:04Z"), item("b", "2026-10-20T10:01:00Z")],
		useLive.getState().sessions[SID].retryHistory ?? [],
	);
	expect(out.map((i) => i.id)[0]).toBe("a");
	expect(out[1].id).toMatch(/^retry-episode-/);
	expect(out[2].id).toBe("b");
});

it("undo switches back to the original model and thinking level", async () => {
	fallbackTurn();
	r({ type: "agent_end", timestamp: 5000 });
	const ep = useLive.getState().sessions[SID].retryHistory?.[0];
	if (!ep) throw new Error("no episode");
	const first: RetryEpisode = ep;
	// The thread re-derives the entry from the store, as MessageList does.
	function Live() {
		const cur = useLive((s) => s.sessions[SID].retryHistory?.[0]) ?? first;
		return <RetryEpisodeRow sessionId={SID} episode={cur} />;
	}
	render(<Live />);
	fireEvent.click(screen.getByRole("button", { name: "切回原模型" }));
	await waitFor(() => expect(screen.queryByRole("button", { name: "切回原模型" })).toBeNull());
	expect(rpcSend).toHaveBeenCalledWith(SID, { type: "set_model", provider: "g", modelId: "gem" });
	expect(rpcSend).toHaveBeenCalledWith(SID, { type: "set_thinking_level", level: "high" });
	expect(useLive.getState().sessions[SID].retryHistory?.[0].fallback?.undone).toBe(true);
});

it.each([undefined, "low"])("restores the original Codex effort with a cached backup effort of %s", async (thinkingLevel) => {
	r({ type: "config_update", model: "openai-codex/gpt-6.1-sol", thinkingLevel });
	r({ type: "retry_fallback_applied", from: "openai-codex/gpt-6.2-sol:high", to: "openai-codex/gpt-6.1-sol" });
	rpcSend.mockRejectedValueOnce("Model not found: openai-codex/gpt-6.2-sol:high");
	render(<RetryNoticeList sessionId={SID} />);
	fireEvent.click(screen.getByRole("button", { name: "切回原模型" }));
	await waitFor(() => expect(screen.queryByRole("button", { name: "切回原模型" })).toBeNull());
	expect(rpcSend.mock.calls).toEqual([
		[SID, { type: "set_model", provider: "openai-codex", modelId: "gpt-6.2-sol:high" }],
		[SID, { type: "set_model", provider: "openai-codex", modelId: "gpt-6.2-sol" }],
		[SID, { type: "set_thinking_level", level: "high" }],
		[SID, { type: "get_state" }],
	]);
	expect(toast.error).not.toHaveBeenCalled();
});

it("preserves a literal model ID ending in a recognized effort", async () => {
	await undoFallback(SID, { id: "fb1", from: "custom/org/model:high", to: "m/mimo", thinking: "low" });
	expect(rpcSend.mock.calls).toEqual([
		[SID, { type: "set_model", provider: "custom", modelId: "org/model:high" }],
		[SID, { type: "set_thinking_level", level: "low" }],
		[SID, { type: "get_state" }],
	]);
});

it("keeps the fallback selected and offers recovery when the original model really is absent", async () => {
	r({ type: "retry_fallback_applied", from: "openai-codex/gpt-6.2-sol:high", to: "m/mimo" });
	r({ type: "config_update", model: "m/mimo" });
	rpcSend
		.mockRejectedValueOnce("Model not found: openai-codex/gpt-6.2-sol:high")
		.mockRejectedValueOnce("Model not found: openai-codex/gpt-6.2-sol");
	render(<RetryNoticeList sessionId={SID} />);
	fireEvent.click(screen.getByRole("button", { name: "切回原模型" }));
	await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
		"当前会话找不到原模型 openai-codex/gpt-6.2-sol。已保留备用模型，也可以在模型菜单中选择其他模型。",
	));
	expect(rpcSend).toHaveBeenCalledTimes(2);
	expect(useLive.getState().sessions[SID].retryFallback?.undone).toBeUndefined();
});

it("does not reinterpret the model selector after a transport failure", async () => {
	rpcSend.mockRejectedValueOnce("command timed out");
	await undoFallback(SID, { id: "fb1", from: "custom/model:high", to: "m/mimo" });
	expect(rpcSend).toHaveBeenCalledOnce();
	expect(toast.error).toHaveBeenCalledWith("切回原模型失败: command timed out");
});

it("undo is available on the live row too", () => {
	render(<RetryNoticeList sessionId={SID} />);
	fallbackTurn();
	expect(screen.getByRole("button", { name: "切回原模型" })).toBeTruthy();
});

it("hides undo once the user changed the model manually", () => {
	render(<RetryNoticeList sessionId={SID} />);
	fallbackTurn();
	expect(screen.getByRole("button", { name: "切回原模型" })).toBeTruthy();
	r({ type: "config_update", model: "z/other" });
	expect(screen.queryByRole("button", { name: "切回原模型" })).toBeNull();
});
