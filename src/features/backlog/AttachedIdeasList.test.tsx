// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachedIdeaItem, BacklogItem } from "../../lib/contracts";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => `asset://${path}` }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn() }));
vi.mock("../../lib/ipc", () => ({
	saveClipboardImage: vi.fn(),
	validatePath: vi.fn(),
}));

import { tNow } from "../../stores/language";
import { AttachedIdeasList } from "./AttachedIdeasList";
import {
	backlogItemToAttachedIdea,
	mergeAttachedIdeas,
	serializeAttachedIdeasForPrompt,
} from "./attachedIdeaUtils";

const makeAttached = (
	id: string,
	text: string,
	patch: Partial<AttachedIdeaItem> = {},
): AttachedIdeaItem => ({
	id,
	kind: "idea",
	text,
	images: [],
	...patch,
});

const makeBacklog = (id: string, text: string, patch: Partial<BacklogItem> = {}): BacklogItem => ({
	id,
	text,
	kind: "idea",
	status: "inbox",
	refs: [],
	targetSessionId: null,
	projectDir: "/proj",
	createdAt: "2026-01-01T00:00:00Z",
	updatedAt: "2026-01-01T00:00:00Z",
	deletedAt: null,
	...patch,
});

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("attachedIdeaUtils", () => {
	it("converts backlog items with inline and legacy ref images into discrete editable copies", () => {
		const item = makeBacklog("b1", "检查样式 [图片: /one.png] [图片: /one.png]", {
			kind: "bug",
			refs: [
				{ kind: "image", path: "/one.png", sessionId: null, text: null, lines: null },
				{ kind: "image", path: "/two.png", sessionId: null, text: null, lines: null },
				{ kind: "file", path: "/ignore.ts", sessionId: null, text: null, lines: null },
			],
		});
		expect(backlogItemToAttachedIdea(item)).toEqual({
			id: "b1",
			kind: "bug",
			text: "检查样式 🖼️ #1 🖼️ #1 🖼️ #2",
			images: ["/one.png", "/two.png"],
		});
	});

	it("dedupes by id while preserving order and edited existing copies", () => {
		const existing = [makeAttached("a", "edited A"), makeAttached("b", "B")];
		const incoming = [makeAttached("a", "raw A"), makeAttached("c", "C"), makeAttached("c", "dup C")];
		expect(mergeAttachedIdeas(existing, incoming)).toEqual([
			makeAttached("a", "edited A"),
			makeAttached("b", "B"),
			makeAttached("c", "C"),
		]);
	});

	it("serializes prompt text and aligns image numbering after baseImages with deduplication", () => {
		const items = [
			makeAttached("i1", "修复崩溃 🖼️ #1 和 🖼️ #2", {
				kind: "bug",
				images: ["/base.png", "/new1.png"],
			}),
			makeAttached("i2", "优化动效 [图片: /new2.png]\n第二行说明", {
				kind: "idea",
				images: ["/new1.png", "/unreferenced.png"],
			}),
		];
		const result = serializeAttachedIdeasForPrompt(items, [{ path: "/base.png" }]);
		expect(result.images).toEqual(["/new1.png", "/new2.png", "/unreferenced.png"]);
		expect(result.ideaIds).toEqual(["i1", "i2"]);
		expect(result.text).toBe(
			"1. [缺陷] 修复崩溃 [Image #1: /base.png] 和 [Image #2: /new1.png]\n" +
				"2. [想法] 优化动效 [Image #3: /new2.png]\n" +
				"   第二行说明 [Image #2: /new1.png] [Image #4: /unreferenced.png]",
		);
	});

	it("serializes a single item without list numbering", () => {
		const result = serializeAttachedIdeasForPrompt([
			makeAttached("solo", "单独一条 🖼️ #1", { kind: "bug", images: ["/solo.png"] }),
		]);
		expect(result).toEqual({
			text: "[缺陷] 单独一条 [Image #1: /solo.png]",
			images: ["/solo.png"],
			ideaIds: ["solo"],
		});
	});
});

describe("AttachedIdeasList", () => {
	it("respects defaultVisibleCount and expands/collapses cleanly", () => {
		const items = [
			makeAttached("1", "First item"),
			makeAttached("2", "Second item"),
			makeAttached("3", "Third item"),
			makeAttached("4", "Fourth item"),
		];
		render(
			<AttachedIdeasList
				items={items}
				title="附带的想法"
				defaultVisibleCount={2}
				onUpdate={vi.fn()}
				onRemove={vi.fn()}
			/>,
		);

		expect(screen.getByText("First item")).toBeTruthy();
		expect(screen.getByText("Second item")).toBeTruthy();
		expect(screen.queryByText("Third item")).toBeNull();

		const expandBtn = screen.getByRole("button", {
			name: tNow("backlog.expandAllAttached", { count: 4 }),
		});
		fireEvent.click(expandBtn);
		expect(screen.getByText("Third item")).toBeTruthy();
		expect(screen.getByText("Fourth item")).toBeTruthy();

		const collapseBtn = screen.getByRole("button", { name: tNow("backlog.collapseAttached") });
		fireEvent.click(collapseBtn);
		expect(screen.queryByText("Third item")).toBeNull();
	});

	it("renders composer-style inline image placeholders and thumbnail strip that open ImagePreviewModal", () => {
		const onUpdate = vi.fn();
		const item = makeAttached("img-1", "参考截图 🖼️ #1 和 🖼️ #2", {
			kind: "bug",
			images: ["/shot-1.png", "/shot-2.png"],
		});
		render(
			<AttachedIdeasList
				items={[item]}
				onUpdate={onUpdate}
				onRemove={vi.fn()}
			/>,
		);

		// Action controls are icon-only (no text "编辑"/"移出" labels).
		expect(screen.queryByText("编辑")).toBeNull();
		expect(screen.queryByText("移出")).toBeNull();

		// Clicking inline 🖼️ #2 token opens ImagePreviewModal at image 2.
		const tokenBtn = screen.getByRole("button", { name: `${tNow("chat.clickToZoom")} 🖼️ #2` });
		fireEvent.click(tokenBtn);
		expect(document.querySelector('[data-layer="lightbox"]')).toBeTruthy();
		expect(screen.getByText("2 / 2")).toBeTruthy();

		// Close preview modal.
		fireEvent.click(document.querySelector('[data-layer="lightbox"]')!);
		expect(document.querySelector('[data-layer="lightbox"]')).toBeNull();

		// Clicking thumbnail 1 opens ImagePreviewModal at image 1.
		const thumbImg = screen.getByAltText(tNow("chat.imageNum", { index: 1 }));
		fireEvent.click(thumbImg.parentElement!);
		expect(document.querySelector('[data-layer="lightbox"]')).toBeTruthy();
		expect(screen.getByText("1 / 2")).toBeTruthy();

		// Removing image 1 from the thumbnail strip updates this item only via onUpdate.
		fireEvent.click(document.querySelector('[data-layer="lightbox"]')!);
		const removeImgBtns = screen.getAllByTitle(tNow("chat.removeImage"));
		fireEvent.click(removeImgBtns[0]);
		expect(onUpdate).toHaveBeenCalledWith("img-1", {
			id: "img-1",
			kind: "bug",
			text: "参考截图  和 🖼️ #1",
			images: ["/shot-2.png"],
		});
	});

	it("supports inline editing with Enter save (without bubbling to parent) and preserves id on full rewrite", () => {
		const onUpdate = vi.fn();
		const parentKeyDown = vi.fn();
		const item = makeAttached("keep-id-42", "原始文案");

		render(
			<div onKeyDown={parentKeyDown}>
				<AttachedIdeasList
					items={[item]}
					onUpdate={onUpdate}
					onRemove={vi.fn()}
				/>
			</div>,
		);

		fireEvent.click(screen.getByRole("button", { name: tNow("common.edit") }));
		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		expect(textarea.value).toBe("原始文案");

		fireEvent.change(textarea, { target: { value: "完全重写的内容" } });
		fireEvent.keyDown(textarea, { key: "Enter" });

		expect(parentKeyDown).not.toHaveBeenCalled();
		expect(onUpdate).toHaveBeenCalledTimes(1);
		expect(onUpdate).toHaveBeenCalledWith("keep-id-42", {
			id: "keep-id-42",
			kind: "idea",
			text: "完全重写的内容",
			images: [],
		});
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("cancels inline editing on Escape unless a lightbox is open", () => {
		const item = makeAttached("esc-1", "看图 🖼️ #1", { images: ["/a.png"] });
		render(<AttachedIdeasList items={[item]} onUpdate={vi.fn()} onRemove={vi.fn()} />);

		fireEvent.click(screen.getByRole("button", { name: tNow("common.edit") }));
		const textarea = screen.getByRole("textbox");

		// Open preview lightbox while editing: Escape should NOT cancel edit while lightbox exists.
		const thumb = screen.getByAltText(tNow("chat.imageNum", { index: 1 }));
		fireEvent.click(thumb.parentElement!);
		expect(document.querySelector('[data-layer="lightbox"]')).toBeTruthy();

		// First Escape closes the lightbox without cancelling inline editing.
		fireEvent.keyDown(textarea, { key: "Escape" });
		expect(document.querySelector('[data-layer="lightbox"]')).toBeNull();
		expect(screen.getByRole("textbox")).toBeTruthy();

		// Second Escape (no lightbox open) cancels editing.
		fireEvent.keyDown(textarea, { key: "Escape" });
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("calls onRemove with id and index, and renders undo notice bar even when items is empty", () => {
		const onRemove = vi.fn();
		const onUndoRemove = vi.fn();
		const onDismissUndo = vi.fn();
		const item = makeAttached("rm-1", "即将移除");

		const { rerender } = render(
			<AttachedIdeasList
				items={[item]}
				onUpdate={vi.fn()}
				onRemove={onRemove}
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.removeAttachedIdea") }));
		expect(onRemove).toHaveBeenCalledWith("rm-1", 0);

		rerender(
			<AttachedIdeasList
				items={[]}
				removedNotice={tNow("backlog.removedAttachedNotice")}
				onUndoRemove={onUndoRemove}
				onDismissUndo={onDismissUndo}
				onUpdate={vi.fn()}
				onRemove={onRemove}
			/>,
		);

		expect(screen.getByText(tNow("backlog.removedAttachedNotice"))).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.undoRemoveAttached") }));
		expect(onUndoRemove).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByRole("button", { name: tNow("backlog.dismissUndoAttached") }));
		expect(onDismissUndo).toHaveBeenCalledTimes(1);
	});
});
