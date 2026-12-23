// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef, useRef } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useComposer } from "../../stores/composer";
import { SelectionToolbar } from "./SelectionToolbar";

// sessions/ui stores pull in Tauri plumbing; the toolbar only reads these slots.
const h = vi.hoisted(() => ({
	sessions: {} as Record<string, { forkDepth: number; kind?: "side" | "fork" | null }>,
	openChild: {} as Record<string, string>,
	openNewSideChat: vi.fn(),
	revealSideChat: vi.fn(),
	setOpenChild: vi.fn(),
	saveClipboardImage: vi.fn(async (_base64: string) => "/clip/pasted.png"),
	pick: vi.fn(),
	clipboardFilePaths: vi.fn(async () => [] as string[]),
}));
vi.mock("../../stores/sessions", () => ({
	useSessions: (selector: (s: { sessions: typeof h.sessions }) => unknown) =>
		selector({ sessions: h.sessions }),
}));
vi.mock("../sidechat/viewStore", () => ({
	useSideChatView: {
		getState: () => ({ openChild: h.openChild, setOpenChild: h.setOpenChild }),
		subscribe: () => () => {},
	},
	isBlankTab: (id: string) => id.startsWith("new:"),
	openNewSideChat: h.openNewSideChat,
	revealSideChat: h.revealSideChat,
}));

const setRightTab = vi.fn();
const openModal = vi.fn();
vi.mock("../../stores/ui", () => ({
	useUi: Object.assign(
		(
			selector: (s: {
				setRightTab: typeof setRightTab;
				openModal: typeof openModal;
			}) => unknown,
		) => selector({ setRightTab, openModal }),
		{ subscribe: () => () => {}, getState: () => ({ setRightTab, openModal }) },
	),
}));

vi.mock("../../lib/ipc", () => ({
	saveClipboardImage: h.saveClipboardImage,
	importImageFile: vi.fn(async (p: string) => p),
	clipboardFilePaths: h.clipboardFilePaths,
	validatePath: vi.fn(async () => ({ exists: false })),
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, isTauri: () => false }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: h.pick }));

beforeAll(() => {
	class RO {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	vi.stubGlobal("ResizeObserver", RO);
	// jsdom older builds may miss Range rects.
	if (typeof Range.prototype.getBoundingClientRect !== "function") {
		Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 10, 10);
	}
    if (typeof Range.prototype.getClientRects !== "function") {
        Range.prototype.getClientRects = () => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList;
    }
});

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	useComposer.setState({ annotations: {}, focusNonce: {}, annotationTarget: "main" });
	h.sessions = {};
	h.openChild = {};
});

afterEach(cleanup);

const STREAM_TEXT = "hello world from transcript";

function Host({ sessionId = "sess-1", compact = false }: { sessionId?: string; compact?: boolean }) {
	const ref = useRef<HTMLDivElement>(null);
	return (
		<div>
			<div ref={ref} data-testid="stream">
				<div id="msg-42">{STREAM_TEXT}</div>
				<a href="https://example.com" data-chat-link="web">Related link</a>
			</div>
			<SelectionToolbar sessionId={sessionId} containerRef={ref} compact={compact} />
		</div>
	);
}

/** Select `start..end` of the message text: press inside the stream, mark the
 *  range, lift the mouse — the same gesture a real user makes. */
function selectRange(start: number, end: number) {
	const stream = screen.getByTestId("stream");
	fireEvent.mouseDown(stream);
	const node = screen.getByText(STREAM_TEXT).firstChild!;
	const range = document.createRange();
	range.setStart(node, start);
	range.setEnd(node, end);
	const sel = window.getSelection()!;
	sel.removeAllRanges();
	sel.addRange(range);
	fireEvent.mouseUp(stream);
}
function openCommentBox(actionLabel: "批注" | "批注到辅助对话" = "批注"): HTMLTextAreaElement {
	selectRange(6, 11);
	fireEvent.click(screen.getByRole("button", { name: actionLabel }));
	return screen.getByRole("textbox", { name: "添加批注" }) as HTMLTextAreaElement;
}

describe("SelectionToolbar actions", () => {
	it("shows 批注 and 批注到辅助对话 without 记到收集箱", () => {
		render(<Host />);
		selectRange(6, 11);
		expect(screen.getByRole("button", { name: "批注" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "批注到辅助对话" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "记到收集箱" })).toBeNull();
		expect(screen.getByRole("button", { name: "批注" }).className).not.toContain("bg-[var(--text)]");
		expect(screen.getByRole("button", { name: "批注到辅助对话" }).querySelector(".lucide-panel-right")).toBeTruthy();
	});

	it.each([{ button: 2 }, { button: 0, ctrlKey: true }])("keeps existing selection on link context press ($button)", (press) => {
		render(<Host />);
		selectRange(6, 11);
		fireEvent.mouseDown(screen.getByRole("link", { name: "Related link" }), press);
		expect(window.getSelection()?.toString()).toBe("world");
		expect(screen.getByRole("button", { name: "批注" })).toBeTruthy();
	});

	it("hides 批注到辅助对话 when side chat nesting reaches max depth", () => {
		h.sessions = { "sess-1": { forkDepth: 3, kind: "side" } };
		render(<Host />);
		selectRange(6, 11);
		expect(screen.getByRole("button", { name: "批注" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "批注到辅助对话" })).toBeNull();
	});
});

const annsOf = (key: string) => useComposer.getState().annotations[key];

describe("SelectionToolbar comment box", () => {
	it("is a multi-line textarea; Shift+Enter stays a newline, Enter sends", () => {
		render(<Host />);
		const ta = openCommentBox();
		expect(ta.tagName).toBe("TEXTAREA");
		expect(ta.hasAttribute("title")).toBe(false);

		fireEvent.change(ta, { target: { value: "第一行" } });
		fireEvent.keyDown(ta, { key: "Enter", shiftKey: true });
		// Shift+Enter neither sends nor closes the box.
		expect(annsOf("sess-1")).toBeUndefined();
		expect(screen.getByRole("textbox", { name: "添加批注" })).toBeTruthy();

		fireEvent.change(ta, { target: { value: "第一行\n第二行\n第三行" } });
		fireEvent.keyDown(ta, { key: "Enter" });
		const anns = annsOf("sess-1");
		expect(anns).toHaveLength(1);
		expect(anns[0].comment).toBe("第一行\n第二行\n第三行");
		expect(anns[0].text).toBe("world");
		expect(anns[0].itemId).toBe("42");
		expect(anns[0].source).toBe("message");
		// Send focuses the destination composer and closes the bubble.
		expect(useComposer.getState().focusNonce["sess-1"]).toBe(1);
		expect(screen.queryByRole("textbox", { name: "添加批注" })).toBeNull();
	});


	it("stages a non-empty comment into the main composer on click-away, exactly once", () => {
		render(<Host />);
		const ta = openCommentBox();
		fireEvent.change(ta, { target: { value: "记住这条\n细节" } });

		// Clicking elsewhere in the stream dismisses the box…
		fireEvent.mouseDown(screen.getByTestId("stream"));
		fireEvent.mouseUp(screen.getByTestId("stream"));
		const anns = annsOf("sess-1");
		expect(anns).toHaveLength(1);
		expect(anns[0].comment).toBe("记住这条\n细节");
		expect(anns[0].text).toBe("world");
		expect(anns[0].itemId).toBe("42");
		// …quietly: no focus steal, no right-tab switch.
		expect(setRightTab).not.toHaveBeenCalled();
		expect(screen.queryByRole("textbox", { name: "添加批注" })).toBeNull();

		// A press fully outside the stream also stages — and still only once.
		openCommentBox();
		fireEvent.change(screen.getByRole("textbox", { name: "添加批注" }), {
			target: { value: "again" },
		});
		fireEvent.mouseDown(document.body);
		fireEvent.mouseUp(document.body);
		expect(annsOf("sess-1")).toHaveLength(2);
	});

	it("main selection: clicking 批注到辅助对话 stages for the side chat and reveals a blank new tab", () => {
		render(<Host />);
		const ta = openCommentBox("批注到辅助对话");
		expect(screen.queryByRole("radio")).toBeNull();
		expect(useComposer.getState().annotationTarget).toBe("sidechat");
		expect(localStorage.getItem("ompws:annotation-target")).toBe("sidechat");
		fireEvent.change(ta, { target: { value: "侧聊批注" } });
		fireEvent.click(screen.getByRole("button", { name: "确认批注" }));
		expect(annsOf("sidechat:sess-1")).toHaveLength(1);
		expect(annsOf("sidechat:sess-1")[0].comment).toBe("侧聊批注");
		expect(annsOf("sess-1")).toBeUndefined();
		expect(h.openNewSideChat).toHaveBeenCalledWith("sess-1");
	});

	it("main selection: reuses the open side-chat thread's composer", () => {
		h.openChild = { "sess-1": "child-9" };
		render(<Host />);
		const ta = openCommentBox("批注到辅助对话");
		fireEvent.change(ta, { target: { value: "x" } });
		fireEvent.click(screen.getByRole("button", { name: "确认批注" }));
		expect(annsOf("child-9")).toHaveLength(1);
		expect(h.setOpenChild).toHaveBeenCalledWith("sess-1", "child-9");
		expect(h.revealSideChat).toHaveBeenCalled();
		expect(h.openNewSideChat).not.toHaveBeenCalled();
	});

	it("main selection: clicking 批注 stages into the main composer without radio toggle", () => {
		useComposer.getState().setAnnotationTarget("sidechat");
		render(<Host />);
		const ta = openCommentBox("批注");
		expect(screen.queryByRole("radio")).toBeNull();
		fireEvent.change(ta, { target: { value: "主" } });
		fireEvent.click(screen.getByRole("button", { name: "确认批注" }));
		expect(annsOf("sess-1")).toHaveLength(1);
		expect(h.openNewSideChat).not.toHaveBeenCalled();
	});

	it("selection inside the right-panel side chat hides 批注到辅助对话 and stages into its own session", () => {
		h.sessions = { "sess-1": { forkDepth: 1, kind: "side" } };
		useComposer.getState().setAnnotationTarget("sidechat");
		render(<Host compact />);
		selectRange(6, 11);
		expect(screen.queryByRole("button", { name: "批注到辅助对话" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "批注" }));
		const ta = screen.getByRole("textbox", { name: "添加批注" }) as HTMLTextAreaElement;
		expect(screen.queryByRole("radio")).toBeNull();
		fireEvent.change(ta, { target: { value: "当前对话批注" } });
		fireEvent.click(screen.getByRole("button", { name: "确认批注" }));
		expect(annsOf("sess-1")).toHaveLength(1);
		expect(annsOf("sess-1")[0].comment).toBe("当前对话批注");
		expect(annsOf("sidechat:sess-1")).toBeUndefined();
		expect(h.openNewSideChat).not.toHaveBeenCalled();
		expect(h.revealSideChat).not.toHaveBeenCalled();
	});

	it("a side-chat session shown in the main area still offers 批注到辅助对话", () => {
		h.sessions = { "sess-1": { forkDepth: 1, kind: "side" } };
		render(<Host />);
		selectRange(6, 11);
		expect(screen.getByRole("button", { name: "批注" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "批注到辅助对话" })).toBeTruthy();
	});

	it("Esc discards the typed comment instead of staging it", () => {
		render(<Host />);
		const ta = openCommentBox();
		fireEvent.change(ta, { target: { value: "丢弃我" } });
		fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		expect(annsOf("sess-1")).toBeUndefined();
		expect(screen.queryByRole("textbox", { name: "添加批注" })).toBeNull();
	});

	it("empty box dismissal stages nothing; send then click-away does not double-stage", () => {
		render(<Host />);
		openCommentBox();
		// No text typed: plain dismissal.
		fireEvent.mouseDown(document.body);
		expect(annsOf("sess-1")).toBeUndefined();

		const ta = openCommentBox();
		fireEvent.change(ta, { target: { value: "once" } });
		fireEvent.keyDown(ta, { key: "Enter" });
		expect(annsOf("sess-1")).toHaveLength(1);
		// Follow-up press outside must not re-stage the sent comment.
		fireEvent.mouseDown(document.body);
		fireEvent.mouseUp(document.body);
		expect(annsOf("sess-1")).toHaveLength(1);
	});
});

describe("streaming selection anchors", () => {
	it("does not persist the transient live-answer DOM id as a real message id", () => {
		render(<Host />);
		screen.getByText(STREAM_TEXT).id = "msg-live-answer";
		const ta = openCommentBox();
		fireEvent.change(ta, { target: { value: "streaming quote" } });
		fireEvent.click(screen.getByRole("button", { name: "确认批注" }));
		expect(annsOf("sess-1")[0].text).toBe("world");
		expect(annsOf("sess-1")[0].itemId).toBeUndefined();
	});
});

describe("comment image draft", () => {
	/** Paste a screenshot, then wait until the saved image shows as a thumbnail (FileReader + save are async). */
	const pasteImage = async (ta: HTMLTextAreaElement) => {
		fireEvent.paste(ta, {
			clipboardData: {
				types: ["Files"],
				items: [{ kind: "file", getAsFile: () => new File(["x"], "s.png", { type: "image/png" }) }],
			},
		});
		await waitFor(() => expect(screen.getByAltText("批注图片")).toBeTruthy());
	};

	it("marks the open bubble and keeps draft + pasted image across a parent rerender", async () => {
		const { rerender } = render(<Host />);
		const ta = openCommentBox();
		fireEvent.change(ta, { target: { value: "带图批注" } });
		await pasteImage(ta);
		expect(screen.getByAltText("批注图片")).toBeTruthy();
		expect(document.querySelector('[data-selection-toolbar-active="true"]')).not.toBeNull();

		// Tool completion / streaming update: the parent re-renders with new content.
		rerender(<Host />);
		expect((screen.getByRole("textbox", { name: "添加批注" }) as HTMLTextAreaElement).value).toBe("带图批注 🖼️ #1");
		expect(screen.getByAltText("批注图片")).toBeTruthy();

		fireEvent.keyDown(screen.getByRole("textbox", { name: "添加批注" }), { key: "Enter" });
		expect(annsOf("sess-1")[0].images).toEqual(["/clip/pasted.png"]);
		expect(document.querySelector('[data-selection-toolbar-active="true"]')).toBeNull();
	});

	it("an image-only annotation survives click-away and can drop the image again", async () => {
		render(<Host />);
		const ta = openCommentBox();
		await pasteImage(ta);
		fireEvent.click(screen.getByRole("button", { name: "移除图片" }));
		expect(screen.queryByAltText("批注图片")).toBeNull();
		await pasteImage(ta);
		fireEvent.mouseDown(document.body);
		fireEvent.mouseUp(document.body);
		expect(annsOf("sess-1")).toHaveLength(1);
		expect(annsOf("sess-1")[0].images).toEqual(["/clip/pasted.png"]);
		expect(annsOf("sess-1")[0].comment).toBe("🖼️ #1");
	});

	/** Start a paste whose save stays pending until the returned `release(path)` is called. */
	const pasteDeferred = async (ta: HTMLTextAreaElement) => {
		let release!: (path: string) => void;
		// Executor form on purpose: the project's TS target has no Promise.withResolvers (see sideChatAttachments).
		h.saveClipboardImage.mockImplementationOnce(
			() => new Promise<string>((resolve) => (release = resolve)),
		);
		const before = h.saveClipboardImage.mock.calls.length;
		fireEvent.paste(ta, {
			clipboardData: {
				types: ["Files"],
				items: [{ kind: "file", getAsFile: () => new File(["x"], "s.png", { type: "image/png" }) }],
			},
		});
		await waitFor(() => expect(h.saveClipboardImage.mock.calls.length).toBe(before + 1));
		return (path: string) => act(async () => release(path));
	};

	it("Enter while the image is still saving waits, then stages the comment with that image", async () => {
		render(<Host />);
		const ta = openCommentBox();
		fireEvent.change(ta, { target: { value: "等图" } });
		const release = await pasteDeferred(ta);
		fireEvent.keyDown(ta, { key: "Enter" });
		// Nothing staged yet and the box is still open.
		expect(annsOf("sess-1")).toBeUndefined();
		expect(screen.getByRole("textbox", { name: "添加批注" })).toBeTruthy();
		await release("/clip/late.png");
		expect(annsOf("sess-1")).toHaveLength(1);
		expect(annsOf("sess-1")[0]).toMatchObject({ comment: "等图 🖼️ #1", images: ["/clip/late.png"] });
		expect(screen.queryByRole("textbox", { name: "添加批注" })).toBeNull();
	});

	it("click-away while the image is still saving keeps the bubble open and stages once it lands", async () => {
		render(<Host />);
		const ta = openCommentBox();
		const release = await pasteDeferred(ta);
		fireEvent.mouseDown(document.body);
		fireEvent.mouseUp(document.body);
		expect(annsOf("sess-1")).toBeUndefined();
		await release("/clip/late.png");
		expect(annsOf("sess-1")).toHaveLength(1);
		expect(annsOf("sess-1")[0].images).toEqual(["/clip/late.png"]);
	});

	it("Esc discards and invalidates the pending image: a later selection never receives it", async () => {
		render(<Host />);
		const ta = openCommentBox();
		const release = await pasteDeferred(ta);
		fireEvent.keyDown(ta, { key: "Escape" });
		expect(screen.queryByRole("textbox", { name: "添加批注" })).toBeNull();
		const next = openCommentBox();
		await release("/clip/stale.png");
		expect(screen.queryByAltText("批注图片")).toBeNull();
		fireEvent.change(next, { target: { value: "新批注" } });
		fireEvent.keyDown(next, { key: "Enter" });
		expect(annsOf("sess-1")).toHaveLength(1);
		expect(annsOf("sess-1")[0].images).toBeUndefined();
	});

	it("overlapping pastes: Enter waits for both", async () => {
		render(<Host />);
		const ta = openCommentBox();
		const releaseA = await pasteDeferred(ta);
		const releaseB = await pasteDeferred(ta);
		fireEvent.keyDown(ta, { key: "Enter" });
		await releaseA("/clip/a.png");
		expect(annsOf("sess-1")).toBeUndefined();
		await releaseB("/clip/b.png");
		expect(annsOf("sess-1")[0].images).toEqual(["/clip/a.png", "/clip/b.png"]);
	});

	it.each(["pick", "paste"])("%s inserts mixed attachments inline above the editor", async (mode) => {
		render(<Host />);
		const ta = openCommentBox();
		if (mode === "pick") {
			h.pick.mockResolvedValueOnce(["/x/a.png", "/x/report.pdf"]);
			fireEvent.click(screen.getByRole("button", { name: "添加图片或文件" }));
		} else {
			h.clipboardFilePaths.mockResolvedValueOnce(["/x/a.png", "/x/report.pdf"]);
			fireEvent.paste(ta, { clipboardData: { types: ["Files"], items: [] } });
		}
		await waitFor(() => expect(ta.value).toBe("🖼️ #1 📎 #1"));
		expect(screen.getByAltText("批注图片").compareDocumentPosition(ta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.getByText("report.pdf").compareDocumentPosition(ta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		fireEvent.keyDown(ta, { key: "Enter" });
		expect(annsOf("sess-1")[0]).toMatchObject({ comment: "🖼️ #1 📎 #1", images: ["/x/a.png"], files: ["/x/report.pdf"] });
	});
});

describe("focus lifecycle and immediate annotation typing", () => {
	function HostWithComposer({
		sessionId = "sess-1",
		compact = false,
		tick = 0,
	}: {
		sessionId?: string;
		compact?: boolean;
		tick?: number;
	}) {
		const ref = useRef<HTMLDivElement>(null);
		return (
			<div data-tick={tick}>
				<div ref={ref} data-testid="stream">
					<div id="msg-42">{STREAM_TEXT}</div>
				</div>
				<SelectionToolbar sessionId={sessionId} containerRef={ref} compact={compact} />
				<div data-testid="unrelated">outside selectable text</div>
				<textarea data-composer={sessionId} aria-label="main composer" defaultValue="" />
			</div>
		);
	}

	it("hides transient selection actions when clicking and typing in the main Composer, keeping saved annotations", () => {
		useComposer.getState().addAnnotation("sess-1", {
			source: "message",
			itemId: "42",
			text: "hello",
			comment: "saved marker",
		});
		render(<HostWithComposer />);
		selectRange(6, 11);
		expect(screen.getByRole("button", { name: "批注" })).toBeTruthy();
		expect(document.querySelector('[data-selection-toolbar-active="true"]')).not.toBeNull();

		const composer = screen.getByRole("textbox", { name: "main composer" }) as HTMLTextAreaElement;
		fireEvent.pointerDown(composer);
		fireEvent.mouseDown(composer);
		act(() => {
			composer.focus();
		});
		fireEvent.mouseUp(composer);
		fireEvent.input(composer, { target: { value: "follow-up reply" } });

		expect(screen.queryByRole("button", { name: "批注" })).toBeNull();
		expect(document.querySelector('[data-selection-toolbar-active="true"]')).toBeNull();
		expect(document.activeElement).toBe(composer);
		expect(composer.value).toBe("follow-up reply");
		expect(window.getSelection()?.isCollapsed).toBe(true);
		expect(annsOf("sess-1")).toHaveLength(1);
		expect(annsOf("sess-1")[0]).toMatchObject({ itemId: "42", text: "hello", comment: "saved marker" });
	});

	it("hides on programmatic/keyboard focus into Composer without clearing selections in unrelated scopes", () => {
		render(<HostWithComposer />);
		const composer = screen.getByRole("textbox", { name: "main composer" }) as HTMLTextAreaElement;
		composer.value = "draft value";

		// Programmatic focus departure from transient selection actions.
		selectRange(6, 11);
		expect(screen.getByRole("button", { name: "批注" })).toBeTruthy();
		act(() => {
			composer.focus();
			composer.setSelectionRange(0, 5);
		});
		expect(screen.queryByRole("button", { name: "批注" })).toBeNull();
		expect(document.activeElement).toBe(composer);
		expect(composer.selectionStart).toBe(0);
		expect(composer.selectionEnd).toBe(5);

		// Dismissing must not clear a text selection belonging to an unrelated scope.
		const ta = openCommentBox();
		expect(document.activeElement).toBe(ta);
		const unrelatedNode = screen.getByTestId("unrelated").firstChild!;
		const unrelatedRange = document.createRange();
		unrelatedRange.setStart(unrelatedNode, 0);
		unrelatedRange.setEnd(unrelatedNode, 7);
		const sel = window.getSelection()!;
		sel.removeAllRanges();
		sel.addRange(unrelatedRange);
		try {
			// Exercise toolbar dismissal without the browser's default caret placement.
			fireEvent.focusIn(composer);
			expect(screen.queryByRole("textbox", { name: "添加批注" })).toBeNull();
			expect(window.getSelection()?.toString()).toBe("outside");
		} finally {
			window.getSelection()?.removeAllRanges();
		}
	});

	it("preserves toolbar and annotation box while focus moves within them or into a lightbox", () => {
		render(<HostWithComposer />);
		selectRange(6, 11);
		const sideBtn = screen.getByRole("button", { name: "批注到辅助对话" });
		act(() => {
			sideBtn.focus();
		});
		expect(screen.getByRole("button", { name: "批注" })).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "批注" }));
		const ta = screen.getByRole("textbox", { name: "添加批注" }) as HTMLTextAreaElement;
		expect(document.activeElement).toBe(ta);

		const addImgBtn = screen.getByRole("button", { name: "添加图片或文件" });
		act(() => {
			addImgBtn.focus();
		});
		expect(screen.getByRole("textbox", { name: "添加批注" })).toBe(ta);

		const lightbox = document.createElement("div");
		lightbox.setAttribute("data-layer", "lightbox");
		const closeBtn = document.createElement("button");
		closeBtn.type = "button";
		lightbox.append(closeBtn);
		document.body.append(lightbox);
		try {
			act(() => {
				closeBtn.focus();
			});
			expect(screen.getByRole("textbox", { name: "添加批注" })).toBe(ta);
		} finally {
			lightbox.remove();
		}
	});

	it("accepts typing immediately without stealing focus on rerenders, and preserves both annotation targets", () => {
		const { rerender } = render(<HostWithComposer tick={0} />);
		selectRange(6, 11);
		fireEvent.click(screen.getByRole("button", { name: "批注" }));

		const ta = screen.getByRole("textbox", { name: "添加批注" });
		expect(document.activeElement).toBe(ta);
		fireEvent.change(document.activeElement!, { target: { value: "AB" } });

		const addImgBtn = screen.getByRole("button", { name: "添加图片或文件" });
		act(() => {
			addImgBtn.focus();
		});
		rerender(<HostWithComposer tick={1} />);
		expect(document.activeElement).toBe(addImgBtn);

		fireEvent.click(screen.getByRole("button", { name: "确认批注" }));
		expect(annsOf("sess-1")).toHaveLength(1);
		expect(annsOf("sess-1")[0]).toMatchObject({
			source: "message",
			itemId: "42",
			text: "world",
			comment: "AB",
		});

		const sideTa = openCommentBox("批注到辅助对话");
		expect(document.activeElement).toBe(sideTa);
		fireEvent.change(document.activeElement!, { target: { value: "S" } });
		fireEvent.click(screen.getByRole("button", { name: "确认批注" }));
		expect(annsOf("sidechat:sess-1")).toHaveLength(1);
		expect(annsOf("sidechat:sess-1")[0]).toMatchObject({
			source: "message",
			itemId: "42",
			text: "world",
			comment: "S",
		});
		expect(h.openNewSideChat).toHaveBeenCalledWith("sess-1");
	});
});

describe("annotation typing & drag performance regressions", () => {
	it("typing in the comment box does not rebuild RangeHighlightOverlay rects", () => {
		render(<Host />);
		const ta = openCommentBox();
		const spy = vi.spyOn(Range.prototype, "getClientRects");
		spy.mockClear();
		fireEvent.change(ta, { target: { value: "a" } });
		fireEvent.change(ta, { target: { value: "ab" } });
		fireEvent.change(ta, { target: { value: "abc" } });
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});

	it("keeps native selection while dragging, then retains only the draft highlight", () => {
		render(<Host />);
		selectRange(6, 11);
		expect(window.getSelection()?.toString()).toBe("world");
		expect(document.querySelector("[data-annotation-overlay]")).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "批注" }));
		expect(window.getSelection()?.isCollapsed).toBe(true);
		expect(document.querySelector('[data-annotation-overlay="pending"]')).not.toBeNull();
		fireEvent.keyDown(screen.getByRole("textbox", { name: "添加批注" }), { key: "Escape" });
		expect(document.querySelector("[data-annotation-overlay]")).toBeNull();
	});
});

it.each(["before", "after", "both messages"])("anchors only selected content across a row boundary: %s", (edge) => {
	const ref = createRef<HTMLDivElement>();
	const { container } = render(
		<div ref={ref}>
			<div id="msg-first">Previous row</div>
			<div id="msg-a-answer-part-1" data-message-item-id="a" data-answer-part="1">
				<p><strong>Rendering, not the Rust process.</strong></p>
			</div>
			<div id="msg-next">Next row</div>
			<SelectionToolbar sessionId="sess-1" containerRef={ref} />
		</div>,
	);
	const previous = container.querySelector("#msg-first")!.firstChild as Text;
	const bold = container.querySelector("strong")!.firstChild as Text;
	const next = container.querySelector("#msg-next")!.firstChild!;
	fireEvent.mouseDown(bold.parentElement!);
	const range = document.createRange();
	if (edge === "after") range.setStart(bold, 0);
	else range.setStart(previous, edge === "before" ? previous.length : 0);
	if (edge === "after") range.setEnd(next, 0);
	else range.setEnd(bold, bold.length);
	const selection = window.getSelection()!;
	selection.removeAllRanges();
	selection.addRange(range);
	const copied = selection.toString();
	fireEvent.mouseUp(bold.parentElement!);
	expect(selection.toString()).toBe(copied);
	fireEvent.click(screen.getByRole("button", { name: "批注" }));
	fireEvent.click(screen.getByRole("button", { name: "确认批注" }));
	const note = annsOf("sess-1")[0];
	expect(note.text).toBe(copied);
	if (edge === "both messages") expect(note.itemId).toBeUndefined();
	else expect(note).toMatchObject({ itemId: "a", answerPart: 1, text: bold.data });
});

it("keeps the platform quote but anchors a streaming selection across inline code and paragraphs", () => {
	const ref = createRef<HTMLDivElement>();
	const { container } = render(
		<div ref={ref}>
			<div id="msg-live-answer" data-annotation-turn-id="user-item">
				<p>try <code>myCommand</code></p>
				<p>next line ends here</p>
			</div>
			<SelectionToolbar sessionId="sess-1" containerRef={ref} />
		</div>,
	);
	const code = container.querySelector("code")!;
	fireEvent.mouseDown(code);
	const range = document.createRange();
	range.setStart(code.firstChild!, 0);
	range.setEnd(container.querySelectorAll("p")[1].firstChild!, "next line".length);
	const selection = window.getSelection()!;
	selection.removeAllRanges();
	selection.addRange(range);
	const copied = selection.toString();
	fireEvent.mouseUp(code);
	fireEvent.click(screen.getByRole("button", { name: "批注" }));
	fireEvent.click(screen.getByRole("button", { name: "确认批注" }));
	expect(annsOf("sess-1")[0]).toMatchObject({
		text: copied,
		anchorText: "myCommand\nnext line",
		annotationTurnId: "user-item",
	});
});

it("reattaches an in-progress table-cell note on live handoff and follows later scroll without replacing its input", async () => {
	const rectSpy = vi.spyOn(Range.prototype, "getBoundingClientRect");
	let top = 160;
	rectSpy.mockImplementation(() => new DOMRect(80, top, 90, 20));
	vi.stubGlobal("CSS", { highlights: new Map() });
	vi.stubGlobal("Highlight", Set);
	const ref = createRef<HTMLDivElement>();
	const host = (live: boolean) => (
		<div ref={ref}>
			<div id="msg-unrelated" data-annotation-turn-id="other"><p>picked</p></div>
			<div key={String(live)} id={live ? "msg-live-answer" : "msg-answer"}
				data-message-item-id={live ? undefined : "answer"} data-answer-part={live ? undefined : "0"}
				data-annotation-turn-id="user-item">
				<table><tbody><tr><td>before</td><td><code>picked</code></td><td>after</td></tr></tbody></table>
			</div>
			<SelectionToolbar sessionId="sess-1" containerRef={ref} />
		</div>
	);
	try {
		const { container, rerender } = render(host(true));
		const code = container.querySelector("code")!;
		fireEvent.mouseDown(code);
		const range = document.createRange();
		range.selectNodeContents(code);
		const selection = window.getSelection()!;
		selection.removeAllRanges(); selection.addRange(range);
		fireEvent.mouseUp(code);
		fireEvent.click(screen.getByRole("button", { name: "批注" }));
		const input = screen.getByRole("textbox", { name: "添加批注" });
		fireEvent.change(input, { target: { value: "unfinished note" } });
		const bubble = input.closest<HTMLElement>('[data-layer="menu"]')!;
		const oldTop = bubble.style.top;
		top = 240;
		rerender(host(false));
		await waitFor(() => {
			expect(bubble.style.top).not.toBe(oldTop);
			const ranges = Array.from(CSS.highlights.get("annotation-pending") ?? []);
			expect(ranges[0]?.startContainer).toBe(container.querySelector("code")!.firstChild);
		});
		expect(screen.getByRole("textbox", { name: "添加批注" })).toBe(input);
		expect(document.activeElement).toBe(input);
		expect((input as HTMLTextAreaElement).value).toBe("unfinished note");
		const handoffTop = bubble.style.top;
		top = 200;
		fireEvent.scroll(ref.current!);
		await waitFor(() => expect(bubble.style.top).not.toBe(handoffTop));
		fireEvent.click(screen.getByRole("button", { name: "确认批注" }));
		expect(annsOf("sess-1")[0]).toMatchObject({ itemId: "answer", answerPart: 0, comment: "unfinished note", text: "picked" });
	} finally {
		cleanup();
		rectSpy.mockRestore();
		vi.unstubAllGlobals();
	}
});
