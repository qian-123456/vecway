// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ScheduleDraft } from "../../lib/contracts";
import type * as IpcModule from "../../lib/ipc";
import { useLanguageStore } from "../../stores/language";
import { AutomationConfigTab, type AutomationConfigHandle } from "./AutomationConfigTab";

vi.mock("../../lib/ipc", async (importOriginal) => ({
	...await importOriginal<typeof IpcModule>(),
	gitRepoRoot: vi.fn().mockResolvedValue(null),
}));
vi.mock("../chat/PromptComposer", () => ({ PromptComposer: () => null }));

const originalLocale = useLanguageStore.getState().locale;
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(2031, 11, 15, 12));
	vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
	useLanguageStore.setState({ locale: "en-US" });
});
afterEach(() => {
	cleanup();
	useLanguageStore.setState({ locale: originalLocale });
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function editor(template: Partial<ScheduleDraft>) {
	const config = createRef<AutomationConfigHandle>();
	const onSave = vi.fn(async (_draft: ScheduleDraft) => null);
	render(<AutomationConfigTab ref={config} editingSchedule={null} onSave={onSave} onClose={vi.fn()}
		template={{ cwd: "/tmp/repo", prompt: "Check the release", ...template }} />);
	return { onSave, save: () => act(async () => { await config.current!.submit(); }) };
}

it("edits a one-time wall clock across New Year, discards on Escape and persists only on explicit save", async () => {
	const { onSave, save } = editor({ cadence: { kind: "once", at: new Date(2031, 11, 31, 18, 42).toISOString() } });
	const trigger = screen.getByRole("button", { name: /^Run time:.*18:42/ });
	fireEvent.click(trigger);
	const dialog = within(screen.getByRole("dialog", { name: "Run time" }));
	const time = dialog.getByRole("textbox", { name: /Time/ });
	fireEvent.change(time, { target: { value: "28:00" } });
	expect((dialog.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);
	fireEvent.keyDown(time, { key: "Escape" });
	expect(screen.queryByRole("dialog")).toBeNull();
	expect(document.activeElement).toBe(trigger);

	fireEvent.click(trigger);
	const calendar = within(screen.getByRole("dialog", { name: "Run time" }));
	const clock = calendar.getByRole("textbox", { name: /Time/ }) as HTMLInputElement;
	expect(clock.value).toBe("18:42");
	fireEvent.keyDown(calendar.getByRole("button", { name: /December 31, 2031/ }), { key: "ArrowRight" });
	const tomorrow = calendar.getByRole("button", { name: /January 1, 2032/ });
	expect(document.activeElement).toBe(tomorrow);
	fireEvent.click(tomorrow);
	fireEvent.change(clock, { target: { value: "07:06" } });
	fireEvent.click(calendar.getByRole("button", { name: "Apply" }));
	expect(onSave).not.toHaveBeenCalled();
	await save();
	expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
		cadence: { kind: "once", at: new Date(2032, 0, 1, 7, 6).toISOString() },
	}));
});

it("clears and validates a recurring end date, allows today, and saves the selected local end of day", async () => {
	const cadence = { kind: "interval", minutes: 30 } as const;
	const { onSave, save } = editor({ cadence, endAt: new Date(2031, 11, 16, 23, 59, 59, 999).toISOString() });
	fireEvent.click(screen.getByText("Advanced options").closest("summary")!);
	const trigger = screen.getByRole("button", { name: /^Select end date:/ });
	fireEvent.click(trigger);
	fireEvent.click(screen.getByRole("button", { name: "Clear" }));
	await save();
	expect(onSave).not.toHaveBeenCalled();
	expect(trigger.getAttribute("aria-invalid")).toBe("true");

	fireEvent.click(trigger);
	const calendar = within(screen.getByRole("dialog", { name: "Select end date" }));
	expect((calendar.getByRole("button", { name: /December 14, 2031/ }) as HTMLButtonElement).disabled).toBe(true);
	fireEvent.click(calendar.getByRole("button", { name: "Next month" }));
	expect(calendar.getByText("January 2032")).toBeTruthy();
	fireEvent.click(calendar.getByRole("button", { name: "Previous month" }));
	fireEvent.click(calendar.getByRole("button", { name: /December 15, 2031/ }));
	expect(screen.queryByRole("dialog")).toBeNull();
	expect(onSave).not.toHaveBeenCalled();
	await save();
	expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
		cadence, endAt: new Date(2031, 11, 15, 23, 59, 59, 999).toISOString(),
	}));
});
