// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { backlogAdd, backlogList } = vi.hoisted(() => ({ backlogAdd: vi.fn(), backlogList: vi.fn() }));

vi.mock("../../lib/ipc", () => ({ backlogAdd, backlogList, saveClipboardImage: vi.fn() }));
vi.mock("../../lib/events", () => ({ onBacklogChanged: vi.fn(() => Promise.resolve(() => {})) }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, isTauri: () => false }));
vi.mock("../../lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("../chat/imageTokens", async (original) => ({ ...(await original<Record<string, unknown>>()), getImageTokenPalette: () => ({ hex: "#888888" }) }));

import { useSessions } from "../../stores/sessions";
import { resetLastCompositionEndForTest } from "../../lib/hooks";
import { IdeaEditor } from "./IdeaEditor";
import { useBacklog } from "./backlogStore";
import { IdeaEditBox } from "./IdeaEditBox";

const rangeRects = vi.fn((_text: string) => [new DOMRect(10, 10, 40, 14)]);
const originalRangeRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");

beforeEach(() => {
	resetLastCompositionEndForTest();
	rangeRects.mockReset().mockReturnValue([new DOMRect(10, 10, 40, 14)]);
	Object.defineProperty(Range.prototype, "getClientRects", {
		configurable: true,
		value(this: Range) { return rangeRects(this.toString()); },
	});
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	useBacklog.setState({
		editBuffer: { id: "item-1", text: "🖼️ #1hello", images: ["/tmp/img.png"] },
	});
	useSessions.setState({
		workspaces: [{ path: "/work/p1", name: "Project 1", isPrimary: true }],
		sessions: {},
	} as never);
});

afterEach(() => {
	cleanup();
	resetLastCompositionEndForTest();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	if (originalRangeRects) Object.defineProperty(Range.prototype, "getClientRects", originalRangeRects);
	else Reflect.deleteProperty(Range.prototype, "getClientRects");
	document.body.innerHTML = "";
});

describe("IdeaEditBox ESC and overlay layering", () => {
	it.each(["Backspace", "Delete"] as const)("selects the adjacent image marker for native %s and keeps its slot for Undo", (key) => {
		render(<IdeaEditBox id="item-1" kind="idea" onKindChange={() => {}} project="" onProjectChange={() => {}} onSave={() => {}} onCancel={() => {}} />);
		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		const caret = key === "Backspace" ? "🖼️ #1".length : 0;
		textarea.setSelectionRange(caret, caret);
		expect(fireEvent.keyDown(textarea, { key })).toBe(true);
		expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("🖼️ #1");
		fireEvent.input(textarea, { inputType: "deleteContentBackward", target: { value: "hello" } });
		expect(useBacklog.getState().editBuffer?.text).toBe("hello");
		expect(useBacklog.getState().editBuffer?.images).toEqual(["/tmp/img.png"]);
		expect(screen.queryByTitle("/tmp/img.png（点击预览）")).toBeNull();
		fireEvent.input(textarea, { inputType: "historyUndo", target: { value: "🖼️ #1hello" } });
		expect(screen.getByTitle("/tmp/img.png（点击预览）")).toBeTruthy();
	});

	it.each(["Enter", "Escape", "Backspace", "Delete"])("leaves IME %s native without saving, cancelling or removing the image", (key) => {
		const onSave = vi.fn();
		const onCancel = vi.fn();
		render(<IdeaEditBox id="item-1" kind="idea" onKindChange={() => {}} project="" onProjectChange={() => {}} onSave={onSave} onCancel={onCancel} />);
		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		const caret = key === "Delete" ? 0 : "🖼️ #1".length;
		textarea.setSelectionRange(caret, caret);
		for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
			expect(fireEvent.keyDown(textarea, { key, ...ime })).toBe(true);
		}
		expect(onSave).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();
		expect(useBacklog.getState().editBuffer).toEqual({ id: "item-1", text: "🖼️ #1hello", images: ["/tmp/img.png"] });
	});

	it.each(["compositionend", "blur"])("keeps the image range styled through native preedit, then commits once on %s", (finish) => {
		const onChange = vi.fn();
		function Editor() {
			const [doc, setDoc] = useState({ text: "🖼️ #1不是", images: ["/tmp/img.png"] });
			return <IdeaEditor doc={doc} onChange={(next) => { onChange(next); setDoc(next); }} minHeight={74} maxHeight={74} />;
		}
		render(<Editor />);
		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		const mirror = textarea.previousElementSibling as HTMLDivElement;
		const nativeStyle = textarea.className;
		expect(nativeStyle).toContain("text-[var(--text)]");
		expect(mirror.childNodes).toHaveLength(1);
		expect(screen.getByTitle("/tmp/img.png（点击预览）")).toBeTruthy();

		fireEvent.compositionStart(textarea);
		rangeRects.mockReturnValueOnce([new DOMRect(140, 10, 10, 14), new DOMRect(10, 30, 24, 14)]);
		fireEvent.input(textarea, { inputType: "insertCompositionText", target: { value: "这是🖼️ #1不是直接" } });
		expect(onChange).not.toHaveBeenCalled();
		expect(textarea.className).toBe(nativeStyle);
		expect(mirror.textContent).toBe("这是🖼️ #1不是直接");
		expect(rangeRects).toHaveBeenCalledWith("🖼️ #1");
		expect(screen.getAllByTitle("/tmp/img.png（点击预览）")).toHaveLength(2);

		// Native preedit can advance before React receives the final input event.
		const text = "🖼️ #1不是直接就发送。";
		const setNativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
		setNativeValue.call(textarea, text);
		if (finish === "compositionend") fireEvent.compositionEnd(textarea);
		else fireEvent.blur(textarea);
		expect(textarea.value).toBe(text);
		expect(textarea.className).toBe(nativeStyle);
		expect(screen.getByTitle("/tmp/img.png（点击预览）")).toBeTruthy();
		expect(mirror.textContent).toBe(text);
		expect(onChange).toHaveBeenLastCalledWith({ text, images: ["/tmp/img.png"] });
		expect(onChange).toHaveBeenCalledTimes(1);

		fireEvent.input(textarea, { target: { value: text } });
		expect(onChange).toHaveBeenCalledTimes(1);
	});

	it.each(["confirm", "cancel"] as const)("handles ordered IME %s events without rewriting native text or selection on parent rerender", (outcome) => {
		const original = "中文😀 🖼️ #1 尾部 🖼️ #2";
		const images = ["/tmp/first.png", "/tmp/second.png"];
		const onChange = vi.fn();
		function Editor({ revision }: { revision: number }) {
			const [doc, setDoc] = useState({ text: original, images });
			return <div data-revision={revision}><IdeaEditor doc={{ ...doc, images: [...doc.images] }} onChange={(next) => { onChange(next); setDoc(next); }} minHeight={74} maxHeight={74} /></div>;
		}
		const view = render(<Editor revision={0} />);
		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		const start = original.indexOf("尾部");
		const end = start + "尾部".length;
		textarea.setSelectionRange(start, end, "backward");
		fireEvent.compositionStart(textarea);
		const preedit = original.slice(0, start) + "ni" + original.slice(end);
		fireEvent.input(textarea, { inputType: "insertCompositionText", isComposing: true, target: { value: preedit } });
		textarea.setSelectionRange(start, start + 2, "backward");
		const valueWrites = vi.spyOn(textarea, "value", "set");
		view.rerender(<Editor revision={1} />);
		expect(textarea.value).toBe(preedit);
		expect([textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection]).toEqual([start, start + 2, "backward"]);
		expect(valueWrites).not.toHaveBeenCalled();
		expect(onChange).not.toHaveBeenCalled();

		const finalText = outcome === "confirm" ? original.slice(0, start) + "你" + original.slice(end) : original;
		expect(fireEvent.keyDown(textarea, { key: outcome === "confirm" ? "Enter" : "Escape", isComposing: true, keyCode: 229 })).toBe(true);
		// jsdom has no IME: emulate the native engine's commit/cancel value and selection.
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, finalText);
		const finalEnd = outcome === "confirm" ? start + 1 : end;
		textarea.setSelectionRange(outcome === "confirm" ? finalEnd : start, finalEnd, outcome === "confirm" ? "none" : "backward");
		fireEvent.compositionEnd(textarea, { data: outcome === "confirm" ? "你" : "" });
		fireEvent.input(textarea, { inputType: "insertCompositionText", isComposing: false });
		fireEvent.blur(textarea);
		expect(textarea.value).toBe(finalText);
		expect([textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection]).toEqual(outcome === "confirm" ? [finalEnd, finalEnd, "none"] : [start, end, "backward"]);
		expect(valueWrites).not.toHaveBeenCalled();
		expect(onChange.mock.calls).toEqual(outcome === "confirm" ? [[{ text: finalText, images }]] : []);
		expect(screen.getByTitle("/tmp/first.png（点击预览）")).toBeTruthy();
		expect(screen.getByTitle("/tmp/second.png（点击预览）")).toBeTruthy();
	});

	it("does not save or close the edit buffer when an IME cancellation is followed by final input and window blur", () => {
		const onSave = vi.fn();
		const onCancel = vi.fn();
		const original = { id: "item-1", text: "中😀 🖼️ #1 文", images: ["/tmp/img.png"] };
		useBacklog.setState({ editBuffer: original });
		vi.spyOn(document, "hasFocus").mockReturnValue(false);
		render(<IdeaEditBox id="item-1" kind="idea" onKindChange={() => {}} project="" onProjectChange={() => {}} onSave={onSave} onCancel={onCancel} />);
		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		const caret = original.text.length;
		textarea.setSelectionRange(caret, caret);
		fireEvent.compositionStart(textarea);
		fireEvent.input(textarea, { inputType: "insertCompositionText", isComposing: true, target: { value: `${original.text}ni` } });
		fireEvent.keyDown(textarea, { key: "Escape", isComposing: true, keyCode: 229 });
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, original.text);
		textarea.setSelectionRange(caret, caret);
		fireEvent.compositionEnd(textarea, { data: "" });
		fireEvent.input(textarea, { inputType: "insertCompositionText", isComposing: false });
		fireEvent.blur(textarea);
		expect(onSave).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();
		expect(useBacklog.getState().editBuffer).toEqual(original);
		expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([caret, caret]);
		expect(screen.getByRole("textbox")).toBe(textarea);
	});

	it.each(["Backspace", "Delete"] as const)("keeps UTF-16 image identities across whole-token %s and supplied history input events", (key) => {
		const original = "开头😀 🖼️ #1 中文👩‍💻 🖼️ #2 结尾🖼️ #3";
		const images = ["/tmp/one.png", "/tmp/two.png", "/tmp/three.png"];
		useBacklog.setState({ editBuffer: { id: "item-1", text: original, images } });
		render(<IdeaEditBox id="item-1" kind="idea" onKindChange={() => {}} project="" onProjectChange={() => {}} onSave={() => {}} onCancel={() => {}} />);
		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		const start = original.indexOf("🖼️ #2");
		const end = start + "🖼️ #2".length;
		textarea.setSelectionRange(key === "Backspace" ? end : start, key === "Backspace" ? end : start);
		expect(fireEvent.keyDown(textarea, { key })).toBe(true);
		expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([start, end]);
		// We supply the engine's result; this tests event handling, not jsdom native Undo.
		const removed = original.slice(0, start) + original.slice(end);
		for (const [inputType, value] of [["deleteContentBackward", removed], ["historyUndo", original], ["historyRedo", removed]]) {
			fireEvent.input(textarea, { inputType, target: { value } });
			expect(useBacklog.getState().editBuffer).toEqual({ id: "item-1", text: value, images });
			expect(textarea.value).toBe(value);
			expect(screen.getByTitle("/tmp/one.png（点击预览）").dataset.imageIndex).toBe("1");
			expect(screen.getByTitle("/tmp/three.png（点击预览）").dataset.imageIndex).toBe("3");
			expect(!!screen.queryByTitle("/tmp/two.png（点击预览）")).toBe(value === original);
		}
	});

	it("converts mocked range geometry at zoom and resynchronizes scroll on composition resize (not browser layout)", () => {
		let resize: (() => void) | undefined;
		vi.stubGlobal("ResizeObserver", class {
			constructor(callback: () => void) { resize = callback; }
			observe() {}
			disconnect() {}
		});
		const original = "😀中 🖼️ #1 文 🖼️ #2";
		const images = ["/tmp/one.png", "/tmp/two.png"];
		render(<IdeaEditor doc={{ text: original, images }} onChange={() => {}} minHeight={74} maxHeight={74} />);
		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		const mirror = textarea.previousElementSibling as HTMLDivElement;
		mirror.style.width = "200px";
		vi.spyOn(mirror, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 50, 400, 148));
		rangeRects.mockImplementation((token) => token === "🖼️ #1"
			? [new DOMRect(140, 90, 60, 28)]
			: [new DOMRect(420, 90, 40, 28), new DOMRect(120, 130, 20, 28)]);
		fireEvent.compositionStart(textarea);
		fireEvent.input(textarea, { inputType: "insertCompositionText", isComposing: true, target: { value: `${original}ni` } });
		const first = screen.getByTitle("/tmp/one.png（点击预览）");
		expect([first.style.left, first.style.top, first.style.width, first.style.height]).toEqual(["20px", "20px", "30px", "14px"]);
		const second = screen.getAllByTitle("/tmp/two.png（点击预览）");
		expect(second.map((mark) => [mark.style.left, mark.style.top, mark.style.width])).toEqual([["160px", "20px", "20px"], ["10px", "40px", "10px"]]);
		fireEvent.scroll(textarea, { target: { scrollTop: 12 } });
		expect(first.parentElement!.style.transform).toBe("translateY(-12px)");

		// A width change can clamp/adjust native scroll without an input event.
		textarea.scrollTop = 28;
		rangeRects.mockReturnValue([new DOMRect(120, 170, 80, 28)]);
		act(() => resize!());
		const resized = screen.getByTitle("/tmp/one.png（点击预览）");
		expect([resized.style.left, resized.style.top, resized.style.width]).toEqual(["10px", "60px", "40px"]);
		expect(resized.parentElement!.style.transform).toBe("translateY(-28px)");
		expect(textarea.value).toBe(`${original}ni`);
		expect(screen.getAllByTitle("/tmp/two.png（点击预览）")).toHaveLength(1);
	});

	it("ESC with image preview open keeps editor mounted and content; second ESC cancels the editor", async () => {
		const onCancel = vi.fn();
		const onSave = vi.fn();

		const { unmount } = render(
			<IdeaEditBox
				id="item-1"
				kind="idea"
				onKindChange={() => {}}
				project=""
				onProjectChange={() => {}}
				onSave={onSave}
				onCancel={onCancel}
			/>,
		);

		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		expect(textarea.value).toBe("🖼️ #1hello");

		// The textarea owns drag/shift selection, including selections across an image range.
		const chip = screen.getByTitle("/tmp/img.png（点击预览）");
		vi.spyOn(chip, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 40, 14));
		textarea.setSelectionRange(0, 10);
		fireEvent.click(textarea, { clientX: 20, clientY: 15, detail: 1 });
		expect(document.querySelector('[data-layer="lightbox"]')).toBeNull();
		expect(textarea.selectionEnd).toBe(10);
		textarea.setSelectionRange(1, 1);
		fireEvent.click(textarea, { clientX: 20, clientY: 15, detail: 1 });

		// Lightbox is now visible in the DOM
		expect(document.querySelector('[data-layer="lightbox"]')).toBeTruthy();

		// First ESC: should close the lightbox only; editor stays mounted and onCancel is not called
		act(() => {
			fireEvent.keyDown(window, { key: "Escape" });
		});

		expect(document.querySelector('[data-layer="lightbox"]')).toBeNull();
		expect(onCancel).not.toHaveBeenCalled();
		expect(screen.getByRole("textbox")).toBeTruthy();
		expect(textarea.value).toBe("🖼️ #1hello");

		// Focus is returned to the textarea
		expect(document.activeElement).toBe(textarea);

		// Second ESC: closes the editor
		act(() => {
			fireEvent.keyDown(textarea, { key: "Escape" });
		});

		expect(onCancel).toHaveBeenCalledTimes(1);
		unmount();
	});

	it("ESC when project picker popover is open closes only the picker; second ESC cancels the editor", async () => {
		const onCancel = vi.fn();
		const onSave = vi.fn();

		const { unmount } = render(
			<IdeaEditBox
				id="item-1"
				kind="idea"
				onKindChange={() => {}}
				project="/work/p1"
				onProjectChange={() => {}}
				onSave={onSave}
				onCancel={onCancel}
			/>,
		);

		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;

		// Open project picker
		const pickerBtn = screen.getByRole("button", { name: /归属项目/ });
		fireEvent.click(pickerBtn);

		// Project picker popover should be open
		expect(screen.getByRole("listbox")).toBeTruthy();

		// First ESC: closes only the project picker popover
		act(() => {
			fireEvent.keyDown(textarea, { key: "Escape" });
		});

		expect(screen.queryByRole("listbox")).toBeNull();
		expect(onCancel).not.toHaveBeenCalled();
		expect(screen.getByRole("textbox")).toBeTruthy();

		// Second ESC: cancels the editor
		act(() => {
			fireEvent.keyDown(textarea, { key: "Escape" });
		});

		expect(onCancel).toHaveBeenCalledTimes(1);
		unmount();
	});

	it("bare ESC with no overlays open cancels immediately", () => {
		const onCancel = vi.fn();
		const onSave = vi.fn();

		render(
			<IdeaEditBox
				id="item-1"
				kind="idea"
				onKindChange={() => {}}
				project=""
				onProjectChange={() => {}}
				onSave={onSave}
				onCancel={onCancel}
			/>,
		);

		const textarea = screen.getByRole("textbox");
		fireEvent.keyDown(textarea, { key: "Escape" });

		expect(onCancel).toHaveBeenCalledTimes(1);
	});
});

describe("IdeaEditBox stable 3-line editor display and interactions", () => {
	it("renders stable 3-line textarea and 3-line hint while preserving Enter-to-save, Shift+Enter, and Esc", () => {
		const onCancel = vi.fn();
		const onSave = vi.fn();

		render(
			<IdeaEditBox
				id="item-1"
				kind="idea"
				onKindChange={() => {}}
				project=""
				onProjectChange={() => {}}
				onSave={onSave}
				onCancel={onCancel}
			/>,
		);

		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		expect(textarea.getAttribute("rows")).toBe("3");
		expect(textarea.rows).toBe(3);
		expect(textarea.style.minHeight).toBe("74px");
		expect(textarea.style.height).toBe("74px");

		// Hint is split into 3 distinct lines with whitespace-nowrap
		expect(screen.getByText("Enter 保存").className).toContain("whitespace-nowrap");
		expect(screen.getByText("Shift+Enter 换行").className).toContain("whitespace-nowrap");
		expect(screen.getByText("Esc 取消").className).toContain("whitespace-nowrap");

		// Preserves text contents & update
		fireEvent.change(textarea, { target: { value: "new text line" } });
		expect(useBacklog.getState().editBuffer?.text).toBe("new text line");

		// Preserves Shift+Enter (no save)
		fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
		expect(onSave).not.toHaveBeenCalled();

		// Preserves Enter-to-save
		fireEvent.keyDown(textarea, { key: "Enter" });
		expect(onSave).toHaveBeenCalledTimes(1);

		// Preserves Escape cancel
		fireEvent.keyDown(textarea, { key: "Escape" });
		expect(onCancel).toHaveBeenCalledTimes(1);
	});
});
