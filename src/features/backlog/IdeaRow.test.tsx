// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

beforeAll(() => {
	if (typeof globalThis.ResizeObserver === "undefined") {
		globalThis.ResizeObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		} as unknown as typeof ResizeObserver;
	}
});

vi.mock("./IdeaEditor", () => ({ IdeaTextView: () => <div>idea text</div> }));
vi.mock("./IdeaEditBox", () => ({ IdeaEditBox: () => <div>edit box</div> }));
vi.mock("./ideasActions", () => ({
	deleteIdeas: vi.fn(),
	purgeIdeas: vi.fn(),
	restoreIdeas: vi.fn(),
	setIdeasStatus: vi.fn(),
}));

import type { BacklogItem } from "../../lib/contracts";
import { deleteIdeas, setIdeasStatus } from "./ideasActions";
import { IdeaRow, type IdeaRowProps } from "./IdeaRow";

const item: BacklogItem = {
	id: "i1",
	text: "hello",
	kind: "idea",
	refs: [],
	status: "inbox",
	targetSessionId: null,
	projectDir: null,
	createdAt: "2026-01-01T00:00:00Z",
	updatedAt: "2026-01-01T00:00:00Z",
	deletedAt: null,
};

function props(over: Partial<IdeaRowProps> = {}): IdeaRowProps {
	return {
		item,
		phase: "pending",
		linked: undefined,
		checked: true,
		selecting: true,
		editing: false,
		editingKind: "idea",
		editingProject: "",
		canFill: false,
		fillTitle: "填入当前会话输入框",
		opening: false,
		onToggle: vi.fn(),
		onEditKindChange: vi.fn(),
		onEditProjectChange: vi.fn(),
		onStartEdit: vi.fn(),
		onSaveEdit: vi.fn(),
		onCancelEdit: vi.fn(),
		onFill: vi.fn(),
		onOpenInNewSession: vi.fn(),
		onExport: vi.fn(),
		onOpenSession: vi.fn(),
		...over,
	};
}

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe("IdeaRow overflow menu and multi-selecting", () => {
	it("while multi-selecting, keeps only edit, starts editing without toggling, and hides overflow/export/delete", () => {
		const p = props();
		render(<IdeaRow {...p} />);
		fireEvent.click(screen.getByRole("button", { name: "编辑" }));
		expect(p.onStartEdit).toHaveBeenCalledTimes(1);
		expect(p.onToggle).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "更多操作" })).toBeNull();
		expect(screen.queryByRole("menuitem", { name: "导出" })).toBeNull();
		expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
	});

	it("when nothing is selected, renders edit to the left of overflow and omits duplicate edit inside the menu", () => {
		const p = props({ selecting: false, checked: false });
		render(<IdeaRow {...p} />);
		const editBtn = screen.getByRole("button", { name: "编辑" });
		const moreBtn = screen.getByRole("button", { name: "更多操作" });
		expect(editBtn.parentElement).toBe(moreBtn.parentElement);
		expect(editBtn.nextElementSibling).toBe(moreBtn);

		fireEvent.click(editBtn);
		expect(p.onStartEdit).toHaveBeenCalledTimes(1);
		expect(p.onToggle).not.toHaveBeenCalled();
		expect(screen.queryByRole("menu")).toBeNull();
		expect(moreBtn.getAttribute("aria-expanded")).toBe("false");

		fireEvent.click(moreBtn);
		expect(screen.queryByRole("menuitem", { name: "编辑" })).toBeNull();
		fireEvent.click(screen.getByRole("menuitem", { name: "导出" }));
		expect(screen.getByRole("menuitem", { name: "导出为 Markdown" })).toBeTruthy();
		fireEvent.click(screen.getByRole("menuitem", { name: "直接复制" }));
		expect(p.onExport).toHaveBeenCalledWith("copy");
		expect(p.onToggle).not.toHaveBeenCalled();

		fireEvent.click(moreBtn);
		fireEvent.click(screen.getByRole("menuitem", { name: "标记为已完成" }));
		expect(setIdeasStatus).toHaveBeenCalledWith(["i1"], "done");

		fireEvent.click(moreBtn);
		fireEvent.click(screen.getByRole("menuitem", { name: "移到废纸篓" }));
		expect(deleteIdeas).toHaveBeenCalledWith(["i1"]);
		expect(p.onToggle).not.toHaveBeenCalled();
	});

	it("keeps compact draft actions together and disables only new conversation while opening", () => {
		const p = props({ selecting: false, checked: false, canFill: true, opening: true });
		render(<IdeaRow {...p} />);
		const fill = screen.getByRole("button", { name: "填入当前" }) as HTMLButtonElement;
		const open = screen.getByRole("button", { name: "新会话" }) as HTMLButtonElement;
		expect(fill.disabled).toBe(false);
		expect(open.disabled).toBe(true);
		expect(fill.title).toBe("填入当前会话输入框");
		expect(open.title).toBe("在新会话中准备草稿，确认后再发送");
		expect(fill.classList.contains("whitespace-nowrap")).toBe(true);
		expect(open.classList.contains("whitespace-nowrap")).toBe(true);
		expect(fill.parentElement).toBe(open.parentElement);
		fireEvent.click(fill);
		fireEvent.click(open);
		expect(p.onFill).toHaveBeenCalledTimes(1);
		expect(p.onOpenInNewSession).not.toHaveBeenCalled();
		expect(p.onToggle).not.toHaveBeenCalled();
	});
});
