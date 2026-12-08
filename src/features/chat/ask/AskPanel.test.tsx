// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingUiRequest } from "../../../lib/contracts";
import { emptySessionLive, useLive } from "../../../stores/live";
import { tNow } from "../../../stores/language";
import { useUi } from "../../../stores/ui";
import { OTHER_OPTION, parseAskArgs, type AskAnswer } from "./askDriver";

const rpcUiRespond = vi.fn();
vi.mock("../../../lib/ipc", () => ({
	rpcUiRespond: (...a: unknown[]) => rpcUiRespond(...a),
}));
vi.mock("../../../lib/toast", () => ({ toast: { error: vi.fn() } }));

import { AskPanel, pruneAskState, useAskRouting, useAskPanelLifecycle, useCanDockAskAside } from "./AskPanel";

const SID = "ask-recovery";
const req = {
	sessionId: SID,
	receivedAt: "",
	request: {
		type: "extension_ui_request",
		id: "r1",
		method: "select",
		title: "Pick a colour",
		options: ["Red", "Blue", "Other (type your own)"],
	},
};

beforeEach(() => {
	pruneAskState([SID, "html-sid", "form-sid"]);
	rpcUiRespond.mockReset();
	useLive.setState({
		sessions: {
			[SID]: {
				...emptySessionLive(),
				tools: {
					t1: {
						toolCallId: "t1",
						toolName: "ask",
						status: "running",
						intent: null,
						text: "",
						details: null,
						args: {
							questions: [
								{ id: "c", question: "Pick a colour", options: [{ label: "Red" }, { label: "Blue" }] },
							],
						},
					},
				},
			},
		},
	});
});

afterEach(cleanup);

describe("useAskRouting", () => {
	it("shares submission progress between the stream and aside without duplicate RPC responses", async () => {
		rpcUiRespond.mockResolvedValue(undefined);
		const stream = renderHook(() => useAskRouting(SID, [req]));
		const aside = renderHook(() => useAskRouting(SID, [req]));
		act(() => aside.result.current.submit([{ selected: ["Red"], custom: "" }]));
		expect(stream.result.current.awaiting).toBe(true);
		expect(aside.result.current.awaiting).toBe(true);
		expect(rpcUiRespond).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(stream.result.current.awaiting).toBe(false));
		expect(aside.result.current.awaiting).toBe(false);
		expect(rpcUiRespond).toHaveBeenCalledTimes(1);
	});

	it("recovers after a failed submit so the next submit is sent again", async () => {
		rpcUiRespond.mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
		const { result } = renderHook(() => useAskRouting(SID, [req]));
		expect(result.current.route?.resolution.kind).toBe("present");

		act(() => result.current.submit([{ selected: ["Red"], custom: "" }]));
		await waitFor(() => expect(rpcUiRespond).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(result.current.route?.resolution.kind).toBe("present"));

		act(() => result.current.submit([{ selected: ["Red"], custom: "" }]));
		await waitFor(() => expect(rpcUiRespond).toHaveBeenCalledTimes(2));
	});

	it("releases the composer as soon as the final answer is accepted", async () => {
		pruneAskState([SID]);
		rpcUiRespond.mockResolvedValue(undefined);
		const { result } = renderHook(() => useAskRouting(SID, [req]));
		act(() => result.current.submit([{ selected: ["Red"], custom: "" }]));
		await waitFor(() => expect(rpcUiRespond).toHaveBeenCalledTimes(1));
		// Well under the 4s fallback timer.
		await waitFor(() => expect(result.current.awaiting).toBe(false), { timeout: 1000 });
	});

	it("routes HTML form tool calls and replays option notes via Other -> input", async () => {
		const sid = "html-sid";
		const html = `
			<form>
				<fieldset>
					<legend>Storage</legend>
					<p>Choose persistence backend.</p>
					<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
					<label><input type="radio" name="db" value="pg"> Postgres</label>
				</fieldset>
			</form>
		`;
		useLive.setState({
			sessions: {
				[sid]: {
					...emptySessionLive(),
					tools: {
						tHtml: {
							toolCallId: "tHtml",
							toolName: "ask",
							status: "running",
							intent: null,
							text: "",
							details: null,
							args: { html },
						},
					},
				},
			},
		});
		rpcUiRespond.mockResolvedValue(undefined);
		const selectReq = {
			sessionId: sid,
			receivedAt: "",
			request: {
				type: "extension_ui_request",
				id: "hr1",
				method: "select",
				selectionMarker: "radio",
				title: "Storage\n\nChoose persistence backend.",
				options: ["SQLite", "Postgres", OTHER_OPTION],
			},
		};
		const { result, rerender } = renderHook(
			({ pending }: { pending: PendingUiRequest[] }) => useAskRouting(sid, pending),
			{ initialProps: { pending: [selectReq] as PendingUiRequest[] } },
		);
		expect(result.current.route?.resolution.kind).toBe("present");

		act(() =>
			result.current.submit([
				{ selected: ["SQLite"], custom: "", notes: { SQLite: "WAL mode" } },
			]),
		);
		await waitFor(() =>
			expect(rpcUiRespond).toHaveBeenCalledWith(sid, { id: "hr1", value: OTHER_OPTION }),
		);

		const inputReq = {
			sessionId: sid,
			receivedAt: "",
			request: {
				type: "extension_ui_request",
				id: "hr2",
				method: "input",
				title: "Storage\n\nChoose persistence backend.",
			},
		};
		rerender({ pending: [inputReq] });
		await waitFor(() =>
			expect(rpcUiRespond).toHaveBeenCalledWith(sid, { id: "hr2", value: "SQLite — WAL mode" }),
		);
	});

	it("replays HTML multi-select with per-option notes through Other -> input -> Done without looping", async () => {
		const sid = "html-sid";
		const html = `
			<form>
				<fieldset>
					<legend>Features</legend>
					<label><input type="checkbox" name="feat" value="auth" checked> Auth</label>
					<label><input type="checkbox" name="feat" value="sync"> Sync</label>
				</fieldset>
			</form>
		`;
		useLive.setState({
			sessions: {
				[sid]: {
					...emptySessionLive(),
					tools: {
						tMulti: {
							toolCallId: "tMulti",
							toolName: "ask",
							status: "running",
							intent: null,
							text: "",
							details: null,
							args: { html },
						},
					},
				},
			},
		});
		rpcUiRespond.mockResolvedValue(undefined);
		const done = "✓ Done selecting";
		const mkSelect = (id: string, title: string, checkedIndices: number[]) => ({
			sessionId: sid,
			receivedAt: "",
			request: {
				type: "extension_ui_request",
				id,
				method: "select",
				selectionMarker: "checkbox",
				title,
				options: ["Auth", "Sync", OTHER_OPTION, done],
				checkedIndices,
			},
		});
		const { result, rerender } = renderHook(
			({ pending }: { pending: PendingUiRequest[] }) => useAskRouting(sid, pending),
			{ initialProps: { pending: [mkSelect("m1", "(1 selected) Features", [0])] as PendingUiRequest[] } },
		);
		expect(result.current.route?.resolution.kind).toBe("present");

		act(() =>
			result.current.submit([
				{ selected: ["Auth", "Sync"], custom: "", notes: { Sync: "via iCloud" } },
			]),
		);
		await waitFor(() => expect(rpcUiRespond).toHaveBeenCalledWith(sid, { id: "m1", value: "Sync" }));

		rerender({ pending: [mkSelect("m2", "(2 selected) Features", [0, 1])] });
		await waitFor(() =>
			expect(rpcUiRespond).toHaveBeenCalledWith(sid, { id: "m2", value: OTHER_OPTION }),
		);

		rerender({
			pending: [
				{
					sessionId: sid,
					receivedAt: "",
					request: { type: "extension_ui_request", id: "m3", method: "input", title: "Features" },
				},
			],
		});
		await waitFor(() =>
			expect(rpcUiRespond).toHaveBeenCalledWith(sid, { id: "m3", value: "Sync: via iCloud" }),
		);

		rerender({ pending: [mkSelect("m4", "(3 selected) Features", [0, 1, 2])] });
		await waitFor(() => expect(rpcUiRespond).toHaveBeenCalledWith(sid, { id: "m4", value: done }));
	});

	it("handles direct method:form RPC requests and submits { id, data } in one shot", async () => {
		const sid = "form-sid";
		const html = `
			<form>
				<input type="hidden" name="v" value="1">
				<fieldset>
					<legend>Mode</legend>
					<label><input type="radio" name="mode" value="fast"> Fast</label>
					<label><input type="radio" name="mode" value="safe"> Safe</label>
				</fieldset>
			</form>
		`;
		useLive.setState({ sessions: { [sid]: emptySessionLive() } });
		rpcUiRespond.mockResolvedValue(undefined);
		const formReq = {
			sessionId: sid,
			receivedAt: "",
			request: {
				type: "extension_ui_request",
				id: "f-direct",
				method: "form",
				html,
			},
		};
		const { result } = renderHook(() => useAskRouting(sid, [formReq]));
		expect(result.current.route?.resolution.kind).toBe("present");
		expect(result.current.route?.spec.questions[0].question).toBe("Mode");

		act(() => result.current.submit([{ selected: ["Safe"], custom: "" }]));
		await waitFor(() =>
			expect(rpcUiRespond).toHaveBeenCalledWith(sid, {
				id: "f-direct",
				data: { v: "1", mode: "safe" },
			}),
		);
	});
});

describe("AskPanel", () => {
	const multiFormHtml = `
		<form>
			<fieldset>
				<legend>Database</legend>
				<p>Pick local storage engine.</p>
				<label><input type="radio" name="db" value="sqlite"> SQLite</label>
				<label><input type="radio" name="db" value="duckdb"> DuckDB</label>
			</fieldset>
			<fieldset>
				<legend>Features</legend>
				<label><input type="checkbox" name="feat" value="auth"> Auth</label>
				<label><input type="checkbox" name="feat" value="sync"> Sync</label>
			</fieldset>
			<label>Extra details <textarea name="details" required placeholder="Explain requirements"></textarea></label>
		</form>
	`;

	it("does not auto-advance on click, supports explicit 上一步/下一步/提交 and per-option notes", () => {
		const spec = parseAskArgs("ui-1", { html: multiFormHtml })!;
		const submitted: (readonly (AskAnswer | undefined)[])[] = [];
		render(
			<AskPanel
				spec={spec}
				startIndex={0}
				busy={false}
				onSubmit={(a) => submitted.push(a)}
				onCancel={vi.fn()}
			/>,
		);

		// Context is visible above options and numbered badges 1, 2 are shown.
		expect(screen.getByText("Pick local storage engine.")).toBeTruthy();
		expect(screen.getByText("1")).toBeTruthy();
		expect(screen.getByText("2")).toBeTruthy();

		// Clicking an option selects it and stays on Question 1 (no auto-advance).
		fireEvent.click(screen.getByText("SQLite"));
		expect(screen.getByText("Database")).toBeTruthy();
		expect(screen.queryByText("Features")).toBeNull();

		// Typing into the selected option's inline note input preserves both option and note.
		const noteInput = screen.getByLabelText("SQLite 补充说明") as HTMLInputElement;
		fireEvent.change(noteInput, { target: { value: "use WAL mode" } });
		// Typing digits inside the note input must NOT trigger keyboard 1-9 shortcuts.
		fireEvent.keyDown(noteInput, { key: "2" });
		expect(screen.getByText("Database")).toBeTruthy();
		expect(screen.queryByLabelText("DuckDB 补充说明")).toBeNull();
		expect((screen.getByLabelText("SQLite 补充说明") as HTMLInputElement).value).toBe(
			"use WAL mode",
		);
		// Explicit 下一步 advances to Question 2.
		fireEvent.click(screen.getByRole("button", { name: "下一步" }));
		expect(screen.getByText("Features")).toBeTruthy();

		// Keyboard shortcut "1" and "2" toggle checkboxes without advancing.
		const panel = screen.getByText("Features").closest("[tabindex]")!;
		fireEvent.keyDown(panel, { key: "1" });
		fireEvent.keyDown(panel, { key: "2" });
		expect(screen.getByText("Features")).toBeTruthy();
		const syncNote = screen.getByLabelText("Sync 补充说明");
		fireEvent.change(syncNote, { target: { value: "background only" } });

		// Explicit 上一步 goes back and preserves Question 1 selection and note.
		fireEvent.click(screen.getByRole("button", { name: "上一步" }));
		expect((screen.getByLabelText("SQLite 补充说明") as HTMLInputElement).value).toBe(
			"use WAL mode",
		);

		// Advance to Question 3 (required textarea).
		fireEvent.click(screen.getByRole("button", { name: "下一步" }));
		fireEvent.click(screen.getByRole("button", { name: "下一步" }));
		const submitBtn = screen.getByRole("button", { name: "提交" }) as HTMLButtonElement;
		expect(submitBtn.disabled).toBe(true);

		const textarea = screen.getByPlaceholderText("Explain requirements");
		// Plain Enter inside textarea does NOT submit.
		fireEvent.keyDown(textarea, { key: "Enter" });
		expect(submitted).toHaveLength(0);

		fireEvent.change(textarea, { target: { value: "Ship on Friday" } });
		expect(submitBtn.disabled).toBe(false);
		fireEvent.click(submitBtn);

		expect(submitted).toHaveLength(1);
		expect(submitted[0]).toEqual([
			{ selected: ["SQLite"], custom: "", notes: { SQLite: "use WAL mode" } },
			{ selected: ["Auth", "Sync"], custom: "", notes: { Sync: "background only" } },
			{ selected: [], custom: "", text: "Ship on Friday" },
		]);
	});

	it("clicking add-note on an unselected option selects it, Escape blurs then collapses without cancelling, and skip cancels explicitly", () => {
		const spec = parseAskArgs("ui-2", {
			html: `<form><fieldset><legend>Env</legend>
				<label><input type="radio" name="env" value="dev"> Dev</label>
				<label><input type="radio" name="env" value="prod"> Prod</label>
			</fieldset></form>`,
		})!;
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		render(
			<AskPanel
				spec={spec}
				startIndex={0}
				busy={false}
				hasComposerDraft
				onSubmit={onSubmit}
				onCancel={onCancel}
			/>,
		);

		expect(screen.getByText("输入框中的草稿已保留，回答问题后可继续发送")).toBeTruthy();

		// Click the second option's "备注" button -> selects Prod and focuses its inline note input.
		const addNoteButtons = screen.getAllByRole("button", { name: "备注" });
		fireEvent.click(addNoteButtons[1]);
		const prodNote = screen.getByLabelText("Prod 补充说明");
		expect(document.activeElement).toBe(prodNote);
		fireEvent.change(prodNote, { target: { value: "canary first" } });

		// First Escape inside note input blurs back to panel without cancelling.
		fireEvent.keyDown(prodNote, { key: "Escape" });
		expect(onCancel).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "提交" })).toBeTruthy();

		// Second Escape when panel has focus collapses the panel without cancelling.
		const panel = screen.getByText("Env").closest("[tabindex]") as HTMLElement;
		panel.focus();
		fireEvent.keyDown(panel, { key: "Escape" });
		expect(onCancel).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "展开继续回答" })).toBeTruthy();

		// Expanding restores state cleanly.
		fireEvent.click(screen.getByRole("button", { name: "展开继续回答" }));
		expect((screen.getByLabelText("Prod 补充说明") as HTMLInputElement).value).toBe("canary first");

		// Submit preserves Prod + note.
		fireEvent.click(screen.getByRole("button", { name: "提交" }));
		expect(onSubmit).toHaveBeenCalledWith([
			{ selected: ["Prod"], custom: "", notes: { Prod: "canary first" } },
		]);

		// Cancelling requires clicking the explicit skip button.
		fireEvent.click(screen.getByRole("button", { name: "跳过此问题" }));
		expect(onCancel).toHaveBeenCalledTimes(1);
	});

	it("exposes a visible header collapse button and caps expanded panel and multiline textarea heights", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		render(
			<AskPanel
				spec={{
					toolCallId: "t-collapse",
					questions: [
						{ id: "notes", question: "Provide details", kind: "text", multi: false, multiline: true, options: [] },
					],
				}}
				startIndex={0}
				busy={false}
				onSubmit={onSubmit}
				onCancel={onCancel}
			/>,
		);

		const textarea = screen.getByRole("textbox");
		expect(textarea.className).toContain("max-h-[180px]");
		const panel = textarea.closest("[tabindex]") as HTMLElement;
		expect(panel.style.maxHeight).toBe("min(68vh, 560px)");
		expect(panel.className).toContain("overflow-hidden");
		expect(textarea.closest('[data-ask-region="body"]')?.className).toContain("overflow-y-auto");

		fireEvent.click(screen.getByRole("button", { name: tNow("chat.ask.collapse") }));
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(screen.getByRole("button", { name: tNow("ask.expandToAnswer") })).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: tNow("ask.expandToAnswer") }));
		expect(screen.getByRole("textbox")).toBeTruthy();
	});

	it("anchors aside flow at bottom without flex-1 gap, permanent options border, collapse button, or cramped footer hint", () => {
		const context = "Full context. ".repeat(30);
		const spec = parseAskArgs("aside-structure", { html: `<form><fieldset><legend>Choose storage</legend><p>${context}</p><label><input type="radio" name="db" value="sqlite">SQLite</label><label><input type="radio" name="db" value="pg">Postgres</label></fieldset></form>` })!;
		render(<AskPanel variant="aside" spec={spec} startIndex={0} busy={false} onSubmit={vi.fn()} onCancel={vi.fn()} />);
		const panel = screen.getByText("Choose storage").closest('[data-ask-variant="aside"]') as HTMLElement;
		const flow = panel.querySelector('[data-ask-region="flow"]')!;
		const body = panel.querySelector('[data-ask-region="body"]')!;
		const options = panel.querySelector('[data-ask-region="options"]')!;
		const footer = panel.querySelector('[data-ask-region="footer"]')!;
		expect(flow.className).toContain("flex-1");
		expect(flow.className).toContain("justify-end");
		expect(body.parentElement).toBe(flow);
		expect(body.className).toContain("shrink");
		expect(body.className).not.toContain("flex-1");
		expect(body.className).not.toContain("border-b");
		expect(body.contains(screen.getByText(context.trim()))).toBe(true);
		expect(screen.getByText(context.trim()).className).not.toContain("line-clamp");
		expect(body.contains(options)).toBe(false);
		expect(options.parentElement).toBe(flow);
		expect(options.contains(screen.getByText("SQLite"))).toBe(true);
		expect(options.className).toContain("max-h-[55%]");
		expect(options.className).not.toContain("border-t");
		expect(footer.parentElement).toBe(panel);
		expect(footer.contains(screen.getByRole("button", { name: "提交" }))).toBe(true);
		expect(footer.textContent).not.toContain(tNow("ask.hintSingle"));
		expect(footer.textContent).not.toContain(tNow("ask.hintEsc"));
		expect(screen.queryByRole("button", { name: tNow("chat.ask.collapse") })).toBeNull();
		expect(screen.queryByRole("separator")).toBeNull();

		// Pressing Escape on the aside panel itself does not collapse it into a pill.
		panel.focus();
		fireEvent.keyDown(panel, { key: "Escape" });
		expect(screen.queryByRole("button", { name: tNow("ask.expandToAnswer") })).toBeNull();
		expect(screen.getByText("Choose storage")).toBeTruthy();
	});

	it("shows clickable answered summary chips in multi-question aside and jumps back on click", () => {
		const spec = parseAskArgs("aside-answered", { html: multiFormHtml })!;
		render(<AskPanel variant="aside" spec={spec} startIndex={0} busy={false} onSubmit={vi.fn()} onCancel={vi.fn()} />);
		const panel = screen.getByText("Database").closest('[data-ask-variant="aside"]')!;
		expect(panel.querySelector('[data-ask-region="answered"]')).toBeNull();
		expect(screen.queryByRole("button", { name: tNow("chat.ask.collapse") })).toBeNull();

		fireEvent.click(screen.getByText("SQLite"));
		fireEvent.change(screen.getByLabelText("SQLite 补充说明"), { target: { value: "WAL" } });
		fireEvent.click(screen.getByRole("button", { name: "下一步" }));

		expect(screen.getByText("Features")).toBeTruthy();
		const answered = panel.querySelector('[data-ask-region="answered"]')!;
		expect(answered).toBeTruthy();
		const chip = answered.querySelector("button")!;
		expect(chip.textContent).toContain("1.");
		expect(chip.textContent).toContain("Database");
		expect(chip.textContent).toContain("SQLite (WAL)");

		fireEvent.click(chip);
		expect(screen.getByText("Database")).toBeTruthy();
		expect((screen.getByLabelText("SQLite 补充说明") as HTMLTextAreaElement).value).toBe("WAL");
	});

	it("renders auto-growing scrollable textareas for custom Other and option notes where Enter submits/advances and Shift+Enter does not", () => {
		const spec = parseAskArgs("textarea-enter", {
			questions: [
				{ id: "db", question: "Storage", options: [{ label: "SQLite" }] },
				{ id: "region", question: "Region", options: [{ label: "US" }] },
			],
		})!;
		const onSubmit = vi.fn();
		render(<AskPanel variant="aside" spec={spec} startIndex={0} busy={false} onSubmit={onSubmit} onCancel={vi.fn()} />);

		const other = screen.getByPlaceholderText(tNow("ask.otherLabel")) as HTMLTextAreaElement;
		expect(other.tagName).toBe("TEXTAREA");
		expect(other.className).toContain("overflow-y-auto");
		expect(other.className).toContain("max-h-[120px]");
		fireEvent.change(other, { target: { value: "Custom engine" } });
		fireEvent.keyDown(other, { key: "Enter", shiftKey: true });
		expect(screen.getByText("Storage")).toBeTruthy();
		fireEvent.keyDown(other, { key: "Enter" });
		expect(screen.getByText("Region")).toBeTruthy();

		fireEvent.click(screen.getByText("US"));
		const note = screen.getByLabelText("US 补充说明") as HTMLTextAreaElement;
		expect(note.tagName).toBe("TEXTAREA");
		expect(note.className).toContain("overflow-y-auto");
		expect(note.className).toContain("max-h-[120px]");
		fireEvent.change(note, { target: { value: "us-west-2" } });
		fireEvent.keyDown(note, { key: "Enter", shiftKey: true });
		expect(onSubmit).not.toHaveBeenCalled();
		fireEvent.keyDown(note, { key: "Enter" });
		expect(onSubmit).toHaveBeenCalledWith([
			{ selected: [], custom: "Custom engine" },
			{ selected: ["US"], custom: "", notes: { US: "us-west-2" } },
		]);
	});

	it("keeps dock content unified with fixed actions, a quiet resize handle, and expandable context", () => {
		const context = "Long background. ".repeat(30);
		const spec = parseAskArgs("dock-structure", { html: `<form><fieldset><legend>Choose storage</legend><p>${context}</p><label><input type="radio" name="db" value="sqlite">SQLite</label></fieldset></form>` })!;
		render(<AskPanel spec={spec} startIndex={0} busy={false} onSubmit={vi.fn()} onCancel={vi.fn()} />);
		const handle = screen.getByRole("separator", { name: tNow("ask.resizeHandleAria") });
		expect(handle.textContent).toBe("");
		expect(handle.className).toContain("cursor-ns-resize");
		const panel = handle.parentElement!;
		const body = panel.querySelector('[data-ask-region="body"]')!;
		expect(body.contains(screen.getByText("Choose storage"))).toBe(true);
		expect(body.contains(screen.getByText("SQLite"))).toBe(true);
		expect(body.className).toContain("overflow-y-auto");
		for (const region of ["header", "footer"]) {
			const fixed = panel.querySelector(`[data-ask-region="${region}"]`)!;
			expect(fixed.parentElement).toBe(panel);
			expect(fixed.className).toContain("shrink-0");
		}
		expect(screen.getByText(context.trim()).className).toContain("line-clamp-3");
		fireEvent.click(screen.getByRole("button", { name: tNow("ask.expandContext") }));
		expect(screen.getByText(context.trim()).className).not.toContain("line-clamp-3");
		fireEvent.click(screen.getByRole("button", { name: tNow("ask.collapseContext") }));
		expect(screen.getByText(context.trim()).className).toContain("line-clamp-3");
		vi.spyOn(panel, "getBoundingClientRect").mockReturnValue({ height: 320 } as DOMRect);
		fireEvent.keyDown(handle, { key: "ArrowUp" });
		expect(panel.style.height).toBe("344px");
	});

	it("preserves selections, notes, text, question progress and dock state across layout remounts", () => {
		const spec = parseAskArgs("persistent-layout", { html: `<form><fieldset><legend>Choose storage</legend><p>${"Context. ".repeat(30)}</p><label><input type="radio" name="db" value="sqlite">SQLite</label><label><input type="radio" name="db" value="pg">Postgres</label></fieldset><label>Explain<textarea name="explain"></textarea></label></form>` })!;
		const props = { sessionId: SID, spec, startIndex: 0, busy: false, onSubmit: vi.fn(), onCancel: vi.fn() };
		let view = render(<AskPanel {...props} variant="aside" />);
		fireEvent.click(screen.getByText("SQLite"));
		fireEvent.change(screen.getByLabelText("SQLite 补充说明"), { target: { value: "Use WAL" } });
		view.unmount();
		view = render(<AskPanel {...props} variant="dock" />);
		expect((screen.getByLabelText("SQLite 补充说明") as HTMLInputElement).value).toBe("Use WAL");
		fireEvent.click(screen.getByRole("button", { name: tNow("ask.expandContext") }));
		view.unmount();
		view = render(<AskPanel {...props} variant="dock" />);
		expect(screen.getByRole("button", { name: tNow("ask.collapseContext") })).toBeTruthy();
		vi.spyOn(screen.getByRole("separator").parentElement!, "getBoundingClientRect").mockReturnValue({ height: 320 } as DOMRect);
		fireEvent.keyDown(screen.getByRole("separator"), { key: "ArrowUp" });
		fireEvent.click(screen.getByRole("button", { name: "下一步" }));
		fireEvent.change(screen.getByPlaceholderText("请输入回答"), { target: { value: "Local first" } });
		view.unmount();
		view = render(<AskPanel {...props} variant="aside" />);
		expect((screen.getByPlaceholderText("请输入回答") as HTMLTextAreaElement).value).toBe("Local first");
		fireEvent.click(screen.getByRole("button", { name: "上一步" }));
		expect((screen.getByLabelText("SQLite 补充说明") as HTMLInputElement).value).toBe("Use WAL");
		view.unmount();
		view = render(<AskPanel {...props} variant="dock" />);
		expect(screen.getByRole("separator").parentElement?.style.height).toBe("344px");
		fireEvent.click(screen.getByRole("button", { name: tNow("chat.ask.collapse") }));
		view.unmount();
		view = render(<AskPanel {...props} variant="dock" />);
		expect(screen.getByRole("button", { name: "展开继续回答" })).toBeTruthy();
		view.unmount();
		render(<AskPanel {...props} variant="aside" />);
		expect(screen.queryByRole("button", { name: "展开继续回答" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "下一步" }));
		fireEvent.click(screen.getByRole("button", { name: "提交" }));
		expect(props.onSubmit).toHaveBeenCalledWith([
			{ selected: ["SQLite"], custom: "", notes: { SQLite: "Use WAL" } },
			{ selected: [], custom: "", text: "Local first" },
		]);
	});

	it("auto-opens each selected-session request only once and respects manual tab changes", () => {
		useUi.setState({ selectedSessionId: SID, rightOpen: false, rightTab: null, openRightTabs: [] });
		const view = renderHook(({ request, wide }) => useAskPanelLifecycle(SID, request, wide), {
			initialProps: { request: "tool:request-1", wide: false },
		});
		expect(useUi.getState().rightOpen).toBe(false);
		view.rerender({ request: "tool:request-1", wide: true });
		expect(useUi.getState().rightTab).toBe("ask");
		act(() => useUi.getState().setRightTab("git"));
		view.rerender({ request: "tool:request-1", wide: false });
		view.rerender({ request: "tool:request-1", wide: true });
		expect(useUi.getState().rightTab).toBe("git");
		view.rerender({ request: "tool:request-2", wide: true });
		expect(useUi.getState().rightTab).toBe("ask");
		act(() => useUi.getState().closeRightTab("ask"));
		view.rerender({ request: "tool:request-2", wide: true });
		expect(useUi.getState().rightTab).toBe("git");
	});

	it("uses the dock below 860px and for compact chats regardless of viewport", () => {
		const originalWidth = window.innerWidth;
		Object.defineProperty(window, "innerWidth", { configurable: true, value: 859, writable: true });
		const view = renderHook(({ compact }) => useCanDockAskAside(compact), { initialProps: { compact: false } });
		expect(view.result.current).toBe(false);
		act(() => { window.innerWidth = 860; window.dispatchEvent(new Event("resize")); });
		expect(view.result.current).toBe(true);
		view.rerender({ compact: true });
		expect(view.result.current).toBe(false);
		window.innerWidth = originalWidth;
	});
});
