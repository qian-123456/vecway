// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "../../../lib/toast";
import { useUi } from "../../../stores/ui";
import { useSettings } from "../../settings/store";
import { TopCapsule } from "./TopCapsule";
import type { PlanPhase } from "./useSessionPlan";
import type { SessionJobRow } from "./useSessionJobs";

let plan: PlanPhase[];
let jobs: SessionJobRow[];
const stop = vi.fn();
let agents: Record<string, { status: string; agent: string; description: string; index: number }>;
let showAgent = false;
vi.mock("./useSessionPlan", () => ({ useSessionPlan: () => plan }));
vi.mock("./useSessionJobs", () => ({ useSessionJobs: () => ({ jobs, stop }) }));
vi.mock("./useSessionSubagents", () => ({
	useSessionSubagents: () => ({ parentFile: null, subagents: showAgent ? agents : {}, rows: {} }),
}));

beforeEach(() => {
	useUi.setState({ selectedSessionId: "activity" });
	useSettings.setState({ settings: { capsuleVisible: true } as never });
	showAgent = false;
	agents = { Review: { status: "running", agent: "reviewer", description: "Review changes", index: 0 } };
	stop.mockReset();
	plan = [{ name: "Delivery", items: [
		{ text: "Patch", status: "completed" }, { text: "Verify", status: "in_progress" },
	] }];
	jobs = [{ id: "j1", rowKey: "old:j1", title: "Run tests", status: "running", output: "Checking files" }];
});
afterEach(cleanup);

const click = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));

describe("session progress", () => {
	it("keeps to-do progress separate and does not change the selected list on live updates", () => {
		const view = render(<TopCapsule />);
		click(/待办 1\/2.*1 运行中/);
		expect(screen.getByText("Verify").closest("li")?.getAttribute("aria-current")).toBe("step");
		expect(screen.getByRole("button", { name: "待办 1/2", pressed: true })).toBeTruthy();
		click(/后台任务 1/);
		click(/Run tests/);
		showAgent = true;
		plan = [{ name: "Delivery", items: [{ text: "Verify", status: "completed" }] }];
		view.rerender(<TopCapsule />);
		expect(screen.getByText("Checking files")).toBeTruthy();
		click(/子代理 1/);
		expect(screen.getByText("Review")).toBeTruthy();
		click(/收起工作进度/);
		expect(screen.getByRole("button", { name: /待办 1\/1.*2 运行中/ })).toBeTruthy();
	});

	it("keeps stop scoped to the expanded job and exposes errors without reporting success", async () => {
		plan = [];
		stop.mockRejectedValueOnce(new Error("Job already delivered"));
		jobs.push({ id: "j1", rowKey: "older:j1", title: "Build", status: "done" });
		render(<TopCapsule />);
		click(/后台任务/);
		click(/Build/);
		expect(screen.queryByText("停止任务")).toBeNull();
		click(/Run tests/);
		click(/停止任务/);
		expect(stop).toHaveBeenCalledWith(jobs[0]);
		expect((await screen.findByRole("alert")).textContent).toContain("Job already delivered");
	});

	it("surfaces a stop failure after a same-ID replacement removes the stopped row", async () => {
		plan = [];
		// ES2021 does not provide Promise.withResolvers.
		let failStop!: (reason: Error) => void;
		stop.mockReturnValueOnce(new Promise<never>((_resolve, reject) => { failStop = reject; }));
		const report = vi.spyOn(toast, "error").mockImplementation(() => {});
		try {
			const view = render(<TopCapsule />);
			click(/后台任务/);
			click(/Run tests/);
			click(/停止任务/);
			jobs = [{ ...jobs[0], rowKey: "new:j1", title: "Replacement" }];
			view.rerender(<TopCapsule />);
			expect(screen.getByRole("button", { name: /Replacement/, expanded: false })).toBeTruthy();
			await act(async () => failStop(new Error("Old host went away")));
			expect(report).toHaveBeenCalledWith("Error: Old host went away");
		} finally {
			report.mockRestore();
		}
	});

	it("keeps failures visible as work starts and when only queued work remains", () => {
		plan = [];
		jobs = [{ id: "failed", rowKey: "old:failed", title: "Build", status: "failed" }];
		const view = render(<TopCapsule />);
		expect(screen.getByRole("button", { name: /✕ 1/ })).toBeTruthy();
		jobs = [...jobs, { id: "active", rowKey: "new:active", title: "Verify", status: "running" }];
		view.rerender(<TopCapsule />);
		expect(screen.getByRole("button", { name: /1 运行中.*✕ 1/ })).toBeTruthy();
		jobs = jobs.slice(0, 1);
		agents.Review.status = "pending";
		showAgent = true;
		view.rerender(<TopCapsule />);
		expect(screen.getByRole("button", { name: /1 排队中.*✕ 1/ }).textContent).toContain("1/2");
	});

	it("keeps observe-only jobs out of running work and hides empty categories", () => {
		jobs = [{ id: "dev", rowKey: "old:dev", title: "Preview", status: "running", observeOnly: true }];
		const view = render(<TopCapsule />);
		click(/待办 1\/2.*1 项无需等待/);
		expect(screen.queryByText(/子代理/)).toBeNull();
		click(/后台任务/);
		jobs = [];
		view.rerender(<TopCapsule />);
		expect(screen.getByText("待办")).toBeTruthy();
		expect(screen.getByText("Verify")).toBeTruthy();
		plan = [];
		view.rerender(<TopCapsule />);
		expect(view.container.firstChild).toBeNull();
	});
});
