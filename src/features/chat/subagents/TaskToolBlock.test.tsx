// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TaskToolBlock } from "./TaskToolBlock";

const ERR = "sourceSession: must NOT have additional properties";
const args = {
	context: "C",
	tasks: [
		{ id: "A", agent: "task", task: "a" },
		{ id: "B", agent: "task", task: "b" },
		{ id: "C", agent: "task", task: "c" },
	],
};

afterEach(cleanup);

it("shows restoration at the dispatch header only when that dispatch succeeds", () => {
	const notice = "隐私占位符已在本地还原";
	const props = { sessionId: "s", toolCallId: "privacy-dispatch", args, details: { vecwayPrivacyRestored: true } };
	const { rerender } = render(<TaskToolBlock {...props} status="called" />);
	expect(screen.queryByText(notice)).toBeNull();
	rerender(<TaskToolBlock {...props} status="done" />);
	const header = screen.getByRole("button", { name: new RegExp(notice) });
	expect(header.getAttribute("aria-expanded")).toBe("false");
	fireEvent.click(header);
	expect(screen.getAllByText(notice)).toHaveLength(1);
	rerender(<TaskToolBlock {...props} status="error" resultText={ERR} />);
	expect(screen.queryByText(notice)).toBeNull();
});

describe("TaskToolBlock failed dispatch", () => {
	it("keeps failed children visible beside running siblings even when the dispatch succeeds", () => {
		const details = {
			progress: [{ id: "B", status: "running" }],
			results: [{ id: "A", exitCode: 1, error: "invalid_prompt" }, { id: "C", aborted: true }],
		};
		const props = { sessionId: "s", toolCallId: "t", args, details };
		const { rerender } = render(<TaskToolBlock {...props} status="running" />);
		expect(screen.getByText("2 失败")).toBeTruthy();
		expect(screen.getByText("1 运行中")).toBeTruthy();
		rerender(<TaskToolBlock {...props} expanded status="done" />);
		expect(screen.getByLabelText("失败")).toBeTruthy();
		expect(screen.getByLabelText("已中止")).toBeTruthy();
		expect(screen.getByTitle(/invalid_prompt/)).toBeTruthy();
	});

	it("opens by default with the full error, and keeps a summary when collapsed", () => {
		const { container } = render(
			<TaskToolBlock sessionId="s" toolCallId="t" args={args} status="error" details={null} resultText={ERR} />,
		);
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toContain(ERR);
		// Collapse via the header toggle: summary stays visible (with full text in title).
		fireEvent.click(container.querySelector("button")!);
		expect(screen.queryByRole("alert")).toBeNull();
		const summary = screen.getByTitle(ERR);
		expect(summary.textContent).toBe(ERR);
	});
});
