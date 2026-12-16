// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachedIdeaItem, BacklogItem } from "../../lib/contracts";

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => `asset://${path}`, isTauri: () => false }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn() }));
vi.mock("../../lib/ipc", () => ({
	saveClipboardImage: vi.fn(),
	validatePath: vi.fn(),
}));

import { tNow } from "../../stores/language";
import { AttachedIdeasList } from "./AttachedIdeasList";
import { defaultDispatchPreset, defaultDispatchPresets } from "./dispatchPresets";
import { CHIP, KIND_META } from "./ideaStyles";
import {
	backlogItemToAttachedIdea,
	collectAttachedIdeaImages,
	mergeAttachedIdeas,
	remapIdeaTextTokensForDisplay,
	removeImagePathFromIdea,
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
	it("preserves files and deduplicates numbered and stored references after base files", () => {
		const item = backlogItemToAttachedIdea(makeBacklog("files", "[文件: /shared.pdf] [File #8: /new.txt]"));
		expect(item.files).toEqual(["/shared.pdf", "/new.txt"]);
		const result = serializeAttachedIdeasForPrompt([
			item,
			makeAttached("more", "[文件: /new.txt] 📎 #1", { files: ["/extra.zip"] }),
		], [], { baseFiles: [{ path: "/shared.pdf" }] });
		expect(result.files).toEqual(["/new.txt", "/extra.zip"]);
		expect(result.text).toBe("1. [想法] [文件 #1: /shared.pdf] [文件 #2: /new.txt]\n2. [想法] [文件 #2: /new.txt] [文件 #3: /extra.zip]");
	});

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
			files: [],
			ideaIds: ["solo"],
		});
	});

	it("collects unified image slots after baseImages with deduplication and unreferenced images", () => {
		const items = [
			makeAttached("i1", "先看 🖼️ #1 再看 🖼️ #2", {
				images: [" /base-2.png ", "/idea-a.png"],
			}),
			makeAttached("i2", "旧标记 [图片: /idea-b.png] 与 🖼️ #1", {
				images: ["/idea-a.png", "/idea-extra.png"],
			}),
		];
		const index = collectAttachedIdeaImages(items, [
			{ path: "/base-1.png" },
			{ path: "/base-2.png" },
		]);
		expect(index.addedImages).toEqual(["/idea-a.png", "/idea-b.png", "/idea-extra.png"]);
		expect(index.allImages).toEqual([
			"/base-1.png",
			"/base-2.png",
			"/idea-a.png",
			"/idea-b.png",
			"/idea-extra.png",
		]);
		expect(Object.fromEntries(index.slotByPath)).toEqual({
			"/base-1.png": 1,
			"/base-2.png": 2,
			"/idea-a.png": 3,
			"/idea-b.png": 4,
			"/idea-extra.png": 5,
		});
	});

	it("remaps inline tokens and legacy tags for display without mutating item and preserves missing tokens", () => {
		const item = makeAttached("r1", "看 🖼️ #1, 🖼️ #2, 🖼️ #9 和 [图片: /c.png] [图片: /missing.png]", {
			images: ["/a.png", "/unmapped.png"],
		});
		const slots = new Map<string, number>([
			["/a.png", 3],
			["/c.png", 5],
		]);
		expect(remapIdeaTextTokensForDisplay(item, slots)).toBe(
			"看 🖼️ #3, 🖼️ #2, 🖼️ #9 和 🖼️ #5 [图片: /missing.png]",
		);
		expect(item.text).toBe("看 🖼️ #1, 🖼️ #2, 🖼️ #9 和 [图片: /c.png] [图片: /missing.png]");
	});

	it("removes matching image paths from an idea and renumbers remaining item-local tokens", () => {
		const item = makeAttached("rm-img", "主图 🖼️ #1 副图 🖼️ #2 重复 🖼️ #3", {
			images: ["/dup.png", "/keep.png", " /dup.png "],
		});
		expect(removeImagePathFromIdea(item, "/absent.png")).toBeNull();
		expect(removeImagePathFromIdea(item, "   ")).toBeNull();
		expect(removeImagePathFromIdea(item, "/dup.png")).toEqual({
			id: "rm-img",
			kind: "idea",
			text: "主图  副图 🖼️ #1 重复",
			images: ["/keep.png"],
		});
	});

	it("wraps serialized items with preset prefix/suffix and leaves body bare for plain preset", () => {
		const items = [makeAttached("p1", "Check sidebar", { kind: "idea" })];
		const confirm = defaultDispatchPreset("confirm");
		const execute = defaultDispatchPreset("execute");
		const plain = defaultDispatchPreset("plain");

		const wrapped = serializeAttachedIdeasForPrompt(items, [], { preset: confirm });
		expect(wrapped.text).toBe(`${confirm.prefix}\n\n[想法] Check sidebar`);

		const execWrapped = serializeAttachedIdeasForPrompt(items, [], { preset: execute });
		expect(execWrapped.text).toBe(`${execute.prefix}\n\n[想法] Check sidebar\n\n${execute.suffix}`);

		const bare = serializeAttachedIdeasForPrompt(items, [], { preset: plain });
		expect(bare.text).toBe("[想法] Check sidebar");
	});
});

describe("AttachedIdeasList", () => {
	it("respects defaultVisibleCount, renders numeric indices and kind chips, and places the toggle below the list", () => {
		const items = [
			makeAttached("1", "First item", { kind: "bug" }),
			makeAttached("2", "Second item", { kind: "idea" }),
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

		expect(screen.getByText("1.")).toBeTruthy();
		expect(screen.getByText("2.")).toBeTruthy();
		expect(screen.queryByText("3.")).toBeNull();
		expect(screen.getByText("First item")).toBeTruthy();
		expect(screen.getByText("Second item")).toBeTruthy();
		expect(screen.queryByText("Third item")).toBeNull();

		const bugChip = screen.getByText(tNow("backlog.kindBug"));
		expect(bugChip.className).toContain(CHIP);
		expect(bugChip.className).toContain(KIND_META.bug.tone);
		expect(bugChip.querySelector("svg")).not.toBeNull();

		const ideaChip = screen.getByText(tNow("backlog.kindIdea"));
		expect(ideaChip.className).toContain(CHIP);
		expect(ideaChip.className).toContain(KIND_META.idea.tone);
		expect(ideaChip.querySelector("svg")).not.toBeNull();

		const expandBtn = screen.getByRole("button", {
			name: tNow("backlog.expandAllAttached", { count: 4 }),
		});
		expect(
			screen.getByText("Second item").compareDocumentPosition(expandBtn) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();

		fireEvent.click(expandBtn);
		expect(screen.getByText("3.")).toBeTruthy();
		expect(screen.getByText("4.")).toBeTruthy();
		expect(screen.getByText("Third item")).toBeTruthy();
		expect(screen.getByText("Fourth item")).toBeTruthy();

		const collapseBtn = screen.getByRole("button", { name: tNow("backlog.collapseAttached") });
		expect(
			screen.getByText("Fourth item").compareDocumentPosition(collapseBtn) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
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
		fireEvent.click(screen.getByRole("button", { name: tNow("components.closeEsc") }));
		expect(document.querySelector('[data-layer="lightbox"]')).toBeNull();

		// Clicking thumbnail 1 opens ImagePreviewModal at image 1.
		const thumbImg = screen.getByAltText(tNow("chat.imageNum", { index: 1 }));
		fireEvent.click(thumbImg.parentElement!);
		expect(document.querySelector('[data-layer="lightbox"]')).toBeTruthy();
		expect(screen.getByText("1 / 2")).toBeTruthy();

		// Removing image 1 from the thumbnail strip updates this item only via onUpdate.
		fireEvent.click(screen.getByRole("button", { name: tNow("components.closeEsc") }));
		const removeImgBtns = screen.getAllByTitle(tNow("chat.removeImage"));
		fireEvent.click(removeImgBtns[0]);
		expect(onUpdate).toHaveBeenCalledWith("img-1", {
			id: "img-1",
			kind: "bug",
			text: "参考截图  和 🖼️ #1",
			images: ["/shot-2.png"],
		});
	});

	it("renders one unified deduplicated top strip across multiple items, remaps inline tokens, and removes shared images from all matching items", () => {
		const onUpdate = vi.fn();
		const items = [
			makeAttached("m1", "第一条 🖼️ #1 和 🖼️ #2", {
				kind: "bug",
				images: ["/a.png", "/shared.png"],
			}),
			makeAttached("m2", "第二条 🖼️ #1 以及 🖼️ #2", {
				kind: "idea",
				images: ["/shared.png", "/c.png"],
			}),
		];
		render(<AttachedIdeasList items={items} onUpdate={onUpdate} onRemove={vi.fn()} />);

		// Exactly 3 unified thumbnails (#1, #2, #3) — no per-row duplicates.
		expect(screen.getAllByRole("img")).toHaveLength(3);
		expect(screen.getByAltText(tNow("chat.imageNum", { index: 1 }))).toBeTruthy();
		expect(screen.getByAltText(tNow("chat.imageNum", { index: 2 }))).toBeTruthy();
		expect(screen.getByAltText(tNow("chat.imageNum", { index: 3 }))).toBeTruthy();

		// Item 2's inline tokens are remapped to unified #2 (/shared.png) and #3 (/c.png).
		const token3Btn = screen.getByRole("button", { name: `${tNow("chat.clickToZoom")} 🖼️ #3` });
		fireEvent.click(token3Btn);
		expect(document.querySelector('[data-layer="lightbox"]')).toBeTruthy();
		expect(screen.getByText("3 / 3")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: tNow("components.closeEsc") }));

		// Clicking unified thumbnail #2 opens preview at 2 / 3.
		const thumb2 = screen.getByAltText(tNow("chat.imageNum", { index: 2 }));
		fireEvent.click(thumb2.parentElement!);
		expect(screen.getByText("2 / 3")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: tNow("components.closeEsc") }));

		// Removing shared thumbnail #2 (/shared.png) updates both items containing it.
		const removeImgBtns = screen.getAllByTitle(tNow("chat.removeImage"));
		fireEvent.click(removeImgBtns[1]);
		expect(onUpdate).toHaveBeenCalledTimes(2);
		expect(onUpdate).toHaveBeenNthCalledWith(1, "m1", {
			id: "m1",
			kind: "bug",
			text: "第一条 🖼️ #1 和",
			images: ["/a.png"],
		});
		expect(onUpdate).toHaveBeenNthCalledWith(2, "m2", {
			id: "m2",
			kind: "idea",
			text: "第二条  以及 🖼️ #1",
			images: ["/c.png"],
		});
	});

	it("supports externalImages mode by hiding internal strip/modal and delegating remapped token clicks", () => {
		const onOpenExternalImage = vi.fn();
		const items = [
			makeAttached("ext-1", "参考 🖼️ #1 和 🖼️ #2", {
				kind: "bug",
				images: ["/idea-1.png", "/idea-2.png"],
			}),
		];
		const slotByPath = new Map<string, number>([
			["/base-1.png", 1],
			["/base-2.png", 2],
			["/idea-1.png", 3],
			["/idea-2.png", 4],
		]);
		render(
			<AttachedIdeasList
				items={items}
				onUpdate={vi.fn()}
				onRemove={vi.fn()}
				externalImages
				imageSlotByPath={slotByPath}
				externalImageCount={4}
				onOpenExternalImage={onOpenExternalImage}
			/>,
		);

		// No internal thumbnail strip is rendered.
		expect(screen.queryAllByRole("img")).toHaveLength(0);

		// Inline tokens are remapped to #3 and #4 and delegate 0-based index to parent.
		const token4Btn = screen.getByRole("button", { name: `${tNow("chat.clickToZoom")} 🖼️ #4` });
		fireEvent.click(token4Btn);
		expect(onOpenExternalImage).toHaveBeenCalledWith(3);
		expect(document.querySelector('[data-layer="lightbox"]')).toBeNull();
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

		expect(screen.getByText("1.")).toBeTruthy();
		const editBugChip = screen.getByText(tNow("backlog.kindIdea"));
		expect(editBugChip.className).toContain(CHIP);
		expect(editBugChip.querySelector("svg")).not.toBeNull();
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
		const thumbs = screen.getAllByAltText(tNow("chat.imageNum", { index: 1 }));
		fireEvent.click(thumbs[thumbs.length - 1].parentElement!);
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

	it("renders dispatch preset trigger, switches presets, and opens settings via gear icon", () => {
		const presets = defaultDispatchPresets();
		const onSelectPreset = vi.fn();
		const onOpenSettings = vi.fn();

		render(
			<AttachedIdeasList
				items={[makeAttached("d1", "Confirm behavior")]}
				onUpdate={vi.fn()}
				onRemove={vi.fn()}
				dispatchPresetControl={{
					presets,
					activeId: "confirm",
					resolvedPreset: presets[0],
					onSelectPreset,
					onOpenSettings,
				}}
			/>,
		);

		const trigger = screen.getByRole("button", { name: /先确认再动手/ });
		fireEvent.click(trigger);

		const plainOption = screen.getByRole("menuitemradio", { name: /不加要求/ });
		fireEvent.click(plainOption);
		expect(onSelectPreset).toHaveBeenCalledWith("plain");

		// Re-open and click the Settings gear icon
		fireEvent.click(trigger);
		fireEvent.click(screen.getByRole("button", { name: "设置派发预设" }));
		expect(onOpenSettings).toHaveBeenCalledTimes(1);
	});
});
