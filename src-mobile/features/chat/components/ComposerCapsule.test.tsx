// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installViewportTracking } from "../../../app/viewport";
import type { NativeKeyboardEvent } from "../../../core/nativeBridge";
import { ComposerCapsule } from "./ComposerCapsule";

vi.mock("./useVoiceInput", () => ({
	useVoiceInput: ({ onTranscribed }: { onTranscribed: (text: string) => void }) => ({ recording: false, transcribing: false, toggleRecording: async () => onTranscribed("转写") }),
}));

beforeEach(() => {
 vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// The phone runtime includes iOS 15, which does not expose Promise.withResolvers.
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

describe("ComposerCapsule", () => {
	it("gives the editor its own target and leaves edits unsent until explicit send", async () => {
		const onSend = vi.fn();
		render(<ComposerCapsule placeholder="消息" onPlus={vi.fn()} onSend={onSend} />);
		const field = screen.getByRole("textbox") as HTMLTextAreaElement;
		expect(screen.queryByRole("button", { name: "全屏编辑消息" })).toBeNull();
		await act(async () => {
			fireEvent.input(field, { target: { value: "粘贴一段比较长的中文" } });
			await frame();
		});
		const expand = screen.getByRole("button", { name: "全屏编辑消息" });
		expect(expand.classList.contains("absolute")).toBe(false);
		fireEvent.click(expand);
		const editor = screen.getByRole("textbox", { name: "全屏编辑消息内容" });
		fireEvent.change(editor, { target: { value: "保留编辑" } });
		fireEvent.click(screen.getByRole("button", { name: "完成" }));
		expect(field.value).toBe("保留编辑");
		expect(onSend).not.toHaveBeenCalled();
	});

	it("renders split model and thinking triggers plus compact context when the keyboard is closed", () => {
		const onModel = vi.fn();
		const onThinking = vi.fn();
		const onContext = vi.fn();
		const { container } = render(
			<ComposerCapsule placeholder="消息" onPlus={() => {}} onSend={() => {}} model="openai/gpt-5" thinking="high" contextText="15%" contextPercent={15} onModel={onModel} onThinking={onThinking} onContext={onContext} />,
		);
		expect(container.querySelector(".m-glass-panel, .m-glass-btn")).toBeNull();
		expect(screen.getByRole("textbox").closest(".bg-m-composer-bg")).not.toBeNull();
		const modelBtn = screen.getByRole("button", { name: "当前模型：gpt-5，点击切换" });
		const thinkBtn = screen.getByRole("button", { name: "思考强度：High，点击切换" });
		expect(modelBtn.textContent).toContain("gpt-5");
		expect(thinkBtn.textContent).toContain("High");
		fireEvent.click(modelBtn);
		expect(onModel).toHaveBeenCalledTimes(1);
		fireEvent.click(thinkBtn);
		expect(onThinking).toHaveBeenCalledTimes(1);

		const context = screen.getByRole("button", { name: "上下文用量：15%" });
		fireEvent.click(context);
		expect(onContext).toHaveBeenCalledTimes(1);
		const circles = context.querySelectorAll("circle");
		expect(circles).toHaveLength(2);
		expect(Number(circles[1].getAttribute("stroke-dashoffset"))).toBeCloseTo(2 * Math.PI * 7 * 0.85);
		const mic = screen.getByRole("button", { name: "语音输入" });
		expect(mic.className).toContain("h-11 w-11");
		expect(mic.className).not.toContain("bg-m-danger");
		const send = screen.getByRole("button", { name: "发送" });
		expect(send.querySelector("span")?.className).toContain("bg-m-surface-2");
		fireEvent.focus(screen.getByRole("textbox"));
		// Focus without a soft keyboard does not collapse the options.
		expect(screen.getByRole("button", { name: /当前模型/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: /上下文用量/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: "添加" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "语音输入" })).toBe(mic);
		expect(screen.getByRole("button", { name: "发送" })).toBe(send);
	});
	it("uses native keyboard frames to collapse and restore options without replacing the input or primary actions", async () => {
		let reportKeyboard!: (event: NativeKeyboardEvent) => void;
		vi.stubGlobal("__VECWAY_NATIVE__", {
			onKeyboardChange: (cb: typeof reportKeyboard) => { reportKeyboard = cb; return () => {}; },
		});
		const uninstall = installViewportTracking();
		try {
			const onPlus = vi.fn();
			const onSend = vi.fn();
			const onStop = vi.fn();
			const options = {
				placeholder: "消息", onPlus, onSend, onStop, working: true,
				model: "openai/gpt-5", thinking: "high", contextText: "15%",
				onModel: vi.fn(), onThinking: vi.fn(), onContext: vi.fn(),
				extraLeft: <button type="button">额外操作</button>,
			};
			render(<ComposerCapsule {...options} />);
			const model = screen.getByRole("button", { name: /当前模型/ });
			const row = model.closest(".m-composer-options");
			const plus = screen.getByRole("button", { name: "添加" });
			const field = screen.getByRole("textbox") as HTMLTextAreaElement;
			expect(row?.getAttribute("data-collapsed")).toBe("false");
			expect(plus.className).toContain("h-11 w-11");
			act(() => field.focus());
			fireEvent.compositionStart(field);
			fireEvent.input(field, { target: { value: "ni" } });

			act(() => reportKeyboard({ height: 317, durationMs: 250 }));
			expect(row?.getAttribute("data-collapsed")).toBe("true");
			expect(row?.hasAttribute("inert")).toBe(true);
			expect(row?.contains(model)).toBe(true);
			for (const name of [/当前模型/, /思考强度/, /上下文用量/, /额外操作/]) {
				expect(screen.queryByRole("button", { name })).toBeNull();
			}
			expect(screen.getByRole("textbox")).toBe(field);
			expect(document.activeElement).toBe(field);
			expect(field.value).toBe("ni");
			expect(screen.getByRole("button", { name: "添加" })).toBe(plus);
			expect(fireEvent.mouseDown(plus)).toBe(false);
			fireEvent.click(plus);
			expect(onPlus).toHaveBeenCalledOnce();
			fireEvent.click(screen.getByRole("button", { name: "停止" }));
			expect(onStop).toHaveBeenCalledOnce();

			await act(async () => {
				fireEvent.compositionEnd(field, { target: { value: "你" } });
				await frame();
			});
			fireEvent.click(screen.getByRole("button", { name: "发送" }));
			expect(onSend).toHaveBeenCalledExactlyOnceWith("你");
			act(() => reportKeyboard({ height: 0, durationMs: 250 }));
			expect(row?.getAttribute("data-collapsed")).toBe("false");
			expect(row?.hasAttribute("inert")).toBe(false);
			expect(screen.getByRole("button", { name: /当前模型/ })).toBe(model);
			expect(screen.getByRole("button", { name: /思考强度/ })).toBeTruthy();
			expect(screen.getByRole("button", { name: /上下文用量/ })).toBeTruthy();
			expect(screen.getByRole("button", { name: "添加" })).toBe(plus);
			expect(field.value).toBe("你");
		} finally {
			act(uninstall);
		}
	});

	it("tracks the web visual viewport without requiring a focus transition", async () => {
		const vv = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0 });
		vi.stubGlobal("visualViewport", vv);
		const uninstall = installViewportTracking();
		try {
			render(<ComposerCapsule placeholder="消息" onPlus={vi.fn()} onSend={vi.fn()} model="openai/gpt-5" />);
			expect(screen.getByRole("button", { name: /当前模型/ })).toBeTruthy();
			vv.height -= 280;
			await act(async () => { vv.dispatchEvent(new Event("resize")); await frame(); });
			expect(screen.queryByRole("button", { name: /当前模型/ })).toBeNull();
			vv.height += 280;
			await act(async () => { vv.dispatchEvent(new Event("resize")); await frame(); });
			expect(screen.getByRole("button", { name: /当前模型/ })).toBeTruthy();
		} finally {
			act(uninstall);
		}
	});

	it("defines immediate options-row collapse and expansion under reduced motion", () => {
		const baseCss = readFileSync("src-mobile/styles/base.css", "utf8");
		expect(baseCss).toMatch(/\.m-composer-options\s*\{[^}]*transition:\s*height var\(--m-dur-fast\)/);
		expect(baseCss).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.m-composer-options,\s*\.m-composer-options\[data-collapsed="true"\] \{\s*transition: none;/);
	});

	it("keeps input uncontrolled and emits nothing during IME composition", async () => {
		const onInput = vi.fn();
		const onSync = vi.fn();
		render(<ComposerCapsule placeholder="消息" onPlus={() => {}} onSend={() => {}} onInput={onInput} onSync={onSync} />);
		onInput.mockClear();
		onSync.mockClear();
		const field = screen.getByRole("textbox") as HTMLTextAreaElement;
		fireEvent.compositionStart(field);
		await act(async () => { fireEvent.input(field, { target: { value: "ni" } }); await frame(); });
		expect(onInput).not.toHaveBeenCalled();
		expect(onSync).not.toHaveBeenCalled();
		expect(field.value).toBe("ni");
		await act(async () => { fireEvent.compositionEnd(field, { target: { value: "你" } }); await frame(); });
		expect(onInput).toHaveBeenCalledTimes(1);
		expect(onSync).toHaveBeenLastCalledWith("你");
		expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
	});

	it("does not submit an unfinished IME candidate through the send button", async () => {
		const onSend = vi.fn();
		render(<ComposerCapsule initialText="原文" placeholder="消息" onPlus={() => {}} onSend={onSend} />);
		const field = screen.getByRole("textbox");
		fireEvent.compositionStart(field);
		fireEvent.input(field, { target: { value: "原文ni" } });
		fireEvent.click(screen.getByRole("button", { name: "发送" }));
		expect(onSend).not.toHaveBeenCalled();
		await act(async () => { fireEvent.compositionEnd(field, { target: { value: "原文你" } }); await frame(); });
		fireEvent.click(screen.getByRole("button", { name: "发送" }));
		expect(onSend).toHaveBeenCalledExactlyOnceWith("原文你");
	});

	it("inserts voice text at the caret and does not send", async () => {
		const onSend = vi.fn();
		render(<ComposerCapsule initialText="前后" placeholder="消息" onPlus={() => {}} onSend={onSend} />);
		const field = screen.getByRole("textbox") as HTMLTextAreaElement;
		field.setSelectionRange(1, 1);
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "语音输入" })); });
		expect(field.value).toBe("前 转写后");
		expect(onSend).not.toHaveBeenCalled();
	});

	it("sends typed content and keeps stop available during a run", async () => {
		const onSend = vi.fn();
		const onStop = vi.fn();
		const { rerender } = render(<ComposerCapsule placeholder="消息" onPlus={() => {}} onSend={onSend} onStop={onStop} />);
		await act(async () => { fireEvent.input(screen.getByRole("textbox"), { target: { value: "发送内容" } }); await frame(); });
		fireEvent.click(screen.getByRole("button", { name: "发送" }));
		expect(onSend).toHaveBeenCalledWith("发送内容");
		await act(async () => { fireEvent.input(screen.getByRole("textbox"), { target: { value: "" } }); await frame(); });
		rerender(<ComposerCapsule placeholder="消息" working onPlus={() => {}} onSend={onSend} onStop={onStop} />);
		fireEvent.click(screen.getByRole("button", { name: "停止" }));
		expect(onStop).toHaveBeenCalledTimes(1);
	});
 it("keeps mobile Enter and IME commits as text while explicit hardware submission sends once", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const onSend = vi.fn();
  render(<ComposerCapsule initialText="保留这段输入" placeholder="消息" onPlus={() => {}} onSend={onSend} />);
  const field = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.compositionStart(field);
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  fireEvent.compositionEnd(field);
  fireEvent.keyDown(field, { key: "Enter", keyCode: 229, ctrlKey: true });
  expect(onSend).not.toHaveBeenCalled();
  expect(field.value).toBe("保留这段输入");
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true, repeat: true });
  expect(onSend).toHaveBeenCalledExactlyOnceWith("保留这段输入");
 });

 it("does not reinterpret a retained Send control as Stop when a run begins", () => {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const props = { placeholder: "消息", onPlus: () => {}, onSend, onStop };
  const view = render(<ComposerCapsule {...props} />);
  const send = screen.getByRole("button", { name: "发送" });
  view.rerender(<ComposerCapsule {...props} working />);
  fireEvent.click(send);
  expect(onStop).not.toHaveBeenCalled();
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "停止" }));
  expect(onStop).toHaveBeenCalledTimes(1);
	});

	it("keeps split model and English thinking triggers while truncating only long model names", () => {
		const onModel = vi.fn();
		const onThinking = vi.fn();
		render(
			<ComposerCapsule
				placeholder="消息"
				onPlus={() => {}}
				onSend={() => {}}
				model="anthropic/very-long-custom-model-slug"
				thinking="high"
				contextText="25%"
				contextPercent={25}
				onModel={onModel}
				onThinking={onThinking}
			/>,
		);
		const modelBtn = screen.getByRole("button", { name: "当前模型：very-long-custom-model-slug，点击切换" });
		const thinkBtn = screen.getByRole("button", { name: "思考强度：High，点击切换" });
		expect(modelBtn.textContent).toContain("very-long-custom-model-slug");
		expect(thinkBtn.textContent).toContain("High");
		expect(modelBtn.querySelector(".truncate")).not.toBeNull();
		fireEvent.click(modelBtn);
		expect(onModel).toHaveBeenCalledTimes(1);
		fireEvent.click(thinkBtn);
		expect(onThinking).toHaveBeenCalledTimes(1);

		const contextBtn = screen.getByRole("button", { name: "上下文用量：25%" });
		expect(contextBtn.querySelectorAll("circle")).toHaveLength(2);
	});

	it("parses embedded thinking suffix from model ref when thinking prop is null", () => {
		render(
			<ComposerCapsule
				placeholder="消息"
				onPlus={() => {}}
				onSend={() => {}}
				model="google/gemini-4-neon:high"
				thinking={null}
				onModel={() => {}}
				onThinking={() => {}}
			/>,
		);
		const modelBtn = screen.getByRole("button", { name: "当前模型：gemini-4-neon，点击切换" });
		const thinkBtn = screen.getByRole("button", { name: "思考强度：High，点击切换" });
		expect(modelBtn.textContent).toContain("gemini-4-neon");
		expect(thinkBtn.textContent).toContain("High");
		expect(modelBtn.textContent).not.toContain(":high");
		expect(thinkBtn.textContent).not.toContain("Auto");
	});

	it("keeps thinking control visible with read-only 不支持思考 when unsupported, avoids premature unsupported while loading, and disables Stop while stopping", () => {
		const { rerender } = render(
			<ComposerCapsule
				placeholder="消息"
				onPlus={() => {}}
				onSend={() => {}}
				model="openai/gpt-4"
				thinking={null}
				thinkingSupported={null}
				onModel={() => {}}
				onThinking={() => {}}
			/>,
		);
		expect(screen.queryByText("不支持思考")).toBeNull();
		expect(screen.getByRole("button", { name: /思考强度/ })).toBeTruthy();

		rerender(
			<ComposerCapsule
				placeholder="消息"
				onPlus={() => {}}
				onSend={() => {}}
				model="openai/gpt-4"
				thinking={null}
				thinkingSupported={false}
				onModel={() => {}}
				onThinking={() => {}}
			/>,
		);
		expect(screen.getByText("不支持思考")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /思考强度/ })).toBeNull();

		rerender(
			<ComposerCapsule
				placeholder="消息"
				working
				stopping
				onPlus={() => {}}
				onSend={() => {}}
				onStop={() => {}}
			/>,
		);
		const stopBtn = screen.getByRole("button", { name: "正在停止" }) as HTMLButtonElement;
		expect(stopBtn.disabled).toBe(true);
	});
});
