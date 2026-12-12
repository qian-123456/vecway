// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SelectionDock, type SelectionDockProps } from "./SelectionDock";

beforeAll(() => {
	if (typeof globalThis.ResizeObserver === "undefined") {
		globalThis.ResizeObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		} as unknown as typeof ResizeObserver;
	}
});

function makeProps(over: Partial<SelectionDockProps> = {}): SelectionDockProps {
	return {
		phase: "pending",
		count: 2,
		allSelected: false,
		canFill: true,
		fillTitle: "填入当前会话输入框",
		opening: false,
		onToggleAll: vi.fn(),
		onClear: vi.fn(),
		onDelete: vi.fn(),
		onReopen: vi.fn(),
		onDone: vi.fn(),
		onFill: vi.fn(),
		onOpenInNewSession: vi.fn(),
		onExport: vi.fn(),
		onRestore: vi.fn(),
		onPurge: vi.fn(),
		...over,
	};
}

afterEach(cleanup);

describe("SelectionDock single-row layout and overflow menu", () => {
	it("stays single-row (flex-nowrap) in pending phase and hosts export/done/delete inside the overflow menu", () => {
		const p = makeProps();
		const { container } = render(<SelectionDock {...p} />);
		const dock = container.firstElementChild as HTMLElement;
		expect(dock.className).toContain("flex-nowrap");
		expect(screen.getByText("已选 2")).toBeTruthy();
		expect(screen.getByRole("button", { name: "全选" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "填入当前" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "新会话" })).toBeTruthy();

		const more = screen.getByRole("button", { name: "更多批量操作" });
		fireEvent.click(more);
		fireEvent.click(screen.getByRole("menuitem", { name: "导出" }));
		expect(screen.getByRole("menuitem", { name: "直接复制" })).toBeTruthy();
		fireEvent.click(screen.getByRole("menuitem", { name: "导出为 Markdown" }));
		expect(p.onExport).toHaveBeenCalledWith("markdown");

		fireEvent.click(more);
		fireEvent.click(screen.getByRole("menuitem", { name: "标记为已完成" }));
		expect(p.onDone).toHaveBeenCalledTimes(1);

		fireEvent.click(more);
		fireEvent.click(screen.getByRole("menuitem", { name: "移到废纸篓" }));
		expect(p.onDelete).toHaveBeenCalledTimes(1);
	});

	it("opens the same export menu from the finished-phase pill and keeps reopen in overflow", () => {
		const p = makeProps({ phase: "finished", allSelected: true });
		render(<SelectionDock {...p} />);
		expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "导出" }));
		expect(screen.getByRole("menuitem", { name: "导出为 Markdown" })).toBeTruthy();
		fireEvent.click(screen.getByRole("menuitem", { name: "直接复制" }));
		expect(p.onExport).toHaveBeenCalledWith("copy");

		fireEvent.click(screen.getByRole("button", { name: "更多批量操作" }));
		expect(screen.queryByRole("menuitem", { name: "导出" })).toBeNull();
		fireEvent.click(screen.getByRole("menuitem", { name: "放回待处理" }));
		expect(p.onReopen).toHaveBeenCalledTimes(1);
	});
});
