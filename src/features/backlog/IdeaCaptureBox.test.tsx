// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { backlogAdd, backlogList, pickFiles, importImageFile, clipboardFilePaths } = vi.hoisted(() => ({ backlogAdd: vi.fn(), backlogList: vi.fn(), pickFiles: vi.fn(), importImageFile: vi.fn(), clipboardFilePaths: vi.fn() }));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: pickFiles }));
vi.mock("../../lib/ipc", () => ({ backlogAdd, backlogList, importImageFile, clipboardFilePaths, saveClipboardImage: vi.fn(), validatePath: vi.fn().mockResolvedValue({ exists: false }) }));
vi.mock("../../lib/events", () => ({ onBacklogChanged: vi.fn(() => Promise.resolve(() => {})) }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p }));
vi.mock("../../lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("../chat/imageTokens", async (original) => ({ ...(await original<Record<string, unknown>>()), getImageTokenPalette: () => ({ hex: "#888888" }) }));

import { useSessions } from "../../stores/sessions";
import { useUi } from "../../stores/ui";
import { useBacklog } from "./backlogStore";
import { IdeaCaptureBox } from "./IdeaCaptureBox";
import { resetLastCompositionEndForTest } from "../../lib/hooks";

beforeEach(() => {
	resetLastCompositionEndForTest();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	pickFiles.mockReset().mockResolvedValue(null);
	importImageFile.mockReset().mockImplementation(async (path: string) => `/cache${path}`);
	clipboardFilePaths.mockReset().mockResolvedValue([]);
	backlogAdd.mockReset().mockResolvedValue({ id: "n1" });
	backlogList.mockReset().mockResolvedValue([]);
	useBacklog.setState({ draft: { text: "", kind: "idea", images: [], files: [] }, lastKind: "idea", captureProject: null });
	useUi.setState({ selectedSessionId: "s1" });
	useSessions.setState({ sessions: { s1: { id: "s1", cwd: "/work/proj", title: "T" } } } as never);
});

afterEach(() => {
	cleanup();
	resetLastCompositionEndForTest();
	vi.unstubAllGlobals();
});

describe("IdeaCaptureBox", () => {
	it.each(["panel", "quick"] as const)("%s picks unrestricted mixed attachments, previews above the editor, and persists file tags", async (variant) => {
		pickFiles.mockResolvedValue(["/shot.PNG", "/report.pdf"]);
		const { container } = render(<IdeaCaptureBox variant={variant} />);
		fireEvent.click(screen.getByRole("button", { name: "添加图片或文件" }));
		await waitFor(() => expect(useBacklog.getState().draft.files).toEqual(["/report.pdf"]));
		expect(pickFiles).toHaveBeenCalledWith({ multiple: true, directory: false, title: "选择图片或文件" });
		expect(useBacklog.getState().draft.text).toBe("🖼️ #1 📎 #1");
		expect(importImageFile).toHaveBeenCalledWith("/shot.PNG");
		const strip = container.querySelector("[data-idea-attachments]")!;
		expect(strip.compareDocumentPosition(screen.getByRole("textbox")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
		await waitFor(() => expect(backlogAdd).toHaveBeenCalled());
		expect(backlogAdd.mock.calls[0][0]).toBe("[图片: /cache/shot.PNG] [文件: /report.pdf]");
		await waitFor(() => expect(useBacklog.getState().draft.files).toEqual([]));
	});

	it("uses Finder paths on paste to preserve non-image file attachments", async () => {
		clipboardFilePaths.mockResolvedValue(["/report.pdf", "/shot.jpg"]);
		render(<IdeaCaptureBox variant="panel" />);
		fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { types: ["Files"], items: [] } });
		await waitFor(() => expect(useBacklog.getState().draft.files).toEqual(["/report.pdf"]));
		expect(useBacklog.getState().draft.images).toEqual(["/cache/shot.jpg"]);
	});

	it("idle: pill with placeholder and a disabled send button, no kind/project pills", () => {
		render(<IdeaCaptureBox variant="panel" />);
		expect(screen.getByPlaceholderText("记一条想法")).toBeTruthy();
		expect((screen.getByTitle("记录（Enter）") as HTMLButtonElement).disabled).toBe(true);
		expect(screen.queryByText("缺陷")).toBeNull();
	});

	it("expands on focus and shows project, kind pills; quick variant adds the session toggle", () => {
		render(<IdeaCaptureBox variant="quick" />);
		fireEvent.focus(screen.getByPlaceholderText("记一条想法"));
		expect(screen.getByText("缺陷")).toBeTruthy();
		expect(screen.getByText("想法")).toBeTruthy();
		expect(screen.getByText("proj")).toBeTruthy();
		expect(screen.getByText("附带当前会话")).toBeTruthy();
	});

	it("submits with Enter using the chosen kind, resolved project and inline image tags; clears draft", async () => {
		const onSubmitted = vi.fn();
		useBacklog.setState({ draft: { text: "修一下 🖼️ #1", kind: "idea", images: ["/tmp/a.png"], files: [] } });
		render(<IdeaCaptureBox variant="panel" onSubmitted={onSubmitted} />);
		const ta = screen.getByPlaceholderText("记一条想法");
		fireEvent.focus(ta);
		fireEvent.click(screen.getByText("缺陷"));
		fireEvent.keyDown(ta, { key: "Enter" });
		await waitFor(() => expect(backlogAdd).toHaveBeenCalledTimes(1));
		expect(backlogAdd).toHaveBeenCalledWith("修一下 [图片: /tmp/a.png]", "bug", [], "/work/proj");
		await waitFor(() => expect(onSubmitted).toHaveBeenCalled());
		expect(useBacklog.getState().draft.text).toBe("");
		expect(useBacklog.getState().draft.images).toEqual([]);
	});

	it("Shift+Enter does not submit; empty draft never submits", () => {
		render(<IdeaCaptureBox variant="panel" />);
		const ta = screen.getByPlaceholderText("记一条想法");
		fireEvent.keyDown(ta, { key: "Enter" });
		useBacklog.setState({ draft: { text: "x", kind: "idea", images: [], files: [] } });
		fireEvent.keyDown(ta, { key: "Enter", shiftKey: true });
		expect(backlogAdd).not.toHaveBeenCalled();
	});

	it.each(["panel", "quick"] as const)("%s keeps IME confirmation Enter native without submitting", (variant) => {
		useBacklog.setState({ draft: { text: "🖼️ #1 不是", kind: "idea", images: ["/tmp/a.png"], files: [] } });
		render(<IdeaCaptureBox variant={variant} />);
		const textarea = screen.getByRole("textbox");
		for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
			expect(fireEvent.keyDown(textarea, { key: "Enter", ...ime })).toBe(true);
		}
		expect(backlogAdd).not.toHaveBeenCalled();
		expect(useBacklog.getState().draft).toEqual({ text: "🖼️ #1 不是", kind: "idea", images: ["/tmp/a.png"], files: [] });
	});

	it.each([
		["panel", "confirm"], ["panel", "cancel"], ["quick", "confirm"], ["quick", "cancel"],
	] as const)("%s handles ordered IME %s events without submitting or losing image references", (variant, outcome) => {
		const original = "😀中文 🖼️ #1 选词 🖼️ #2";
		const images = ["/tmp/first.png", "/tmp/second.png"];
		const onSubmitted = vi.fn();
		useBacklog.setState({ draft: { text: original, images, kind: "idea", files: [] } });
		const view = render(<IdeaCaptureBox variant={variant} onSubmitted={onSubmitted} />);
		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		const start = original.indexOf("选词");
		const end = start + 2;
		textarea.setSelectionRange(start, end, "backward");
		fireEvent.compositionStart(textarea);
		fireEvent.input(textarea, { inputType: "insertCompositionText", isComposing: true, target: { value: original.slice(0, start) + "ni" + original.slice(end) } });
		textarea.setSelectionRange(start, end, "backward");
		view.rerender(<IdeaCaptureBox variant={variant} onSubmitted={onSubmitted} />);
		expect(textarea.value).toBe(original.slice(0, start) + "ni" + original.slice(end));
		expect([textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection]).toEqual([start, end, "backward"]);
		expect(useBacklog.getState().draft).toEqual({ text: original, images, kind: "idea" , files: [] });
		fireEvent.keyDown(textarea, { key: outcome === "confirm" ? "Enter" : "Escape", keyCode: 229, isComposing: true });
		const finalText = outcome === "confirm" ? original.slice(0, start) + "你" + original.slice(end) : original;
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, finalText);
		const caret = outcome === "confirm" ? start + 1 : end;
		textarea.setSelectionRange(outcome === "confirm" ? caret : start, caret, outcome === "confirm" ? "none" : "backward");
		fireEvent.compositionEnd(textarea, { data: outcome === "confirm" ? "你" : "" });
		fireEvent.input(textarea, { inputType: "insertCompositionText", isComposing: false });
		fireEvent.blur(textarea);
		expect(useBacklog.getState().draft).toEqual({ text: finalText, images, kind: "idea" , files: [] });
		expect(textarea.value).toBe(finalText);
		expect([textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection]).toEqual(outcome === "confirm" ? [caret, caret, "none"] : [start, end, "backward"]);
		expect(backlogAdd).not.toHaveBeenCalled();
		expect(onSubmitted).not.toHaveBeenCalled();
		expect(screen.getByTitle("/tmp/first.png")).toBeTruthy();
		expect(screen.getByTitle("/tmp/second.png")).toBeTruthy();
		expect(screen.getByRole("textbox")).toBe(textarea);
	});

	it.each(["panel", "quick"] as const)("%s preserves native text edits and stable image slots through Undo", (variant) => {
		const original = "🖼️ #1 中文 English 🖼️  #2 尾部";
		const images = ["/tmp/a.png", "/tmp/b.png"];
		useBacklog.setState({ draft: { text: original, kind: "idea", images, files: [] } });
		render(<IdeaCaptureBox variant={variant} />);
		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;

		expect(fireEvent.paste(textarea, { clipboardData: { items: [] } })).toBe(true);
		const replaced = "替换的内容 🖼️  #2 尾部";
		fireEvent.input(textarea, { inputType: "insertFromPaste", target: { value: replaced } });
		expect(textarea.value).toBe(replaced);
		expect(useBacklog.getState().draft).toEqual({ text: replaced, kind: "idea", images , files: [] });
		expect(screen.queryByTitle("/tmp/a.png")).toBeNull();

		fireEvent.input(textarea, { inputType: "historyUndo", target: { value: original } });
		expect(textarea.value).toBe(original);
		expect(useBacklog.getState().draft).toEqual({ text: original, kind: "idea", images , files: [] });
		expect(screen.getByTitle("/tmp/a.png")).toBeTruthy();
	});

	it("quick variant attaches the session ref only while the toggle is on", async () => {
		useBacklog.setState({ draft: { text: "记一下", kind: "idea", images: [], files: [] } });
		render(<IdeaCaptureBox variant="quick" />);
		fireEvent.keyDown(screen.getByPlaceholderText("记一条想法"), { key: "Enter" });
		await waitFor(() => expect(backlogAdd).toHaveBeenCalled());
		expect(backlogAdd.mock.calls[0][2]).toEqual([
			{ kind: "session", sessionId: "s1", path: null, text: null, lines: null },
		]);
	});
});
