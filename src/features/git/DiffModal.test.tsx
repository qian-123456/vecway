// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as diffLib from "../../lib/diff";
import { useComposer } from "../../stores/composer";
import { useUi } from "../../stores/ui";
import { DiffModal } from "./DiffModal";

const mockDispatchPrompt = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock("../../lib/ipc", () => ({
	dispatchPrompt: (...args: unknown[]) => mockDispatchPrompt(...args),
}));

beforeAll(() => {
	class RO {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	vi.stubGlobal("ResizeObserver", RO);
});

beforeEach(() => {
	useUi.setState({ selectedSessionId: "sess-diff", diffViewMode: "unified", diffWrap: false });
	useComposer.setState({ annotations: {} });
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const SAMPLE_DIFF = [
	"diff --git a/src/example.ts b/src/example.ts",
	"--- a/src/example.ts",
	"+++ b/src/example.ts",
	"@@ -1,3 +1,4 @@",
	" const a = 1;",
	"-const b = 2;",
	"+const b = 42;",
	"+const c = 'hello';",
].join("\n");

describe("DiffModal annotation performance", () => {
	it("does not re-run syntax highlighting on diff rows while typing an annotation comment", async () => {
		const highlightSpy = vi.spyOn(diffLib, "renderHighlightedCode");
		const load = vi.fn(async () => SAMPLE_DIFF);
		const onClose = vi.fn();

		render(<DiffModal title="Diff" load={load} onClose={onClose} />);
		await waitFor(() => expect(screen.getByText(/42/)).toBeTruthy());

		fireEvent.click(screen.getByText(/42/));

		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		highlightSpy.mockClear();

		fireEvent.change(textarea, { target: { value: "f" } });
		fireEvent.change(textarea, { target: { value: "fi" } });
		fireEvent.change(textarea, { target: { value: "fix this" } });
		expect(highlightSpy).not.toHaveBeenCalled();

		fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
		expect(useComposer.getState().annotations["sess-diff"]).toHaveLength(1);
		expect(useComposer.getState().annotations["sess-diff"][0].comment).toBe("fix this");
	});

	it("preserves the typed comment when sendToAgent fails so the user can retry", async () => {
		mockDispatchPrompt.mockRejectedValueOnce(new Error("network fail"));
		const load = vi.fn(async () => SAMPLE_DIFF);
		const onClose = vi.fn();

		render(<DiffModal title="Diff" load={load} onClose={onClose} />);
		await waitFor(() => expect(screen.getByText(/42/)).toBeTruthy());

		fireEvent.click(screen.getByText(/42/));
		const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
		fireEvent.change(textarea, { target: { value: "keep this on error" } });

		const sendBtn = screen.getByRole("button", { name: /发给 Agent/ });
		fireEvent.click(sendBtn);

		await waitFor(() => expect(mockDispatchPrompt).toHaveBeenCalledTimes(1));
		expect(textarea.value).toBe("keep this on error");
		expect(onClose).not.toHaveBeenCalled();
	});
});
