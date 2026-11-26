// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tNow } from "../../stores/language";
import { ChangesSection } from "./ChangesSection";

const mocks = vi.hoisted(() => ({
	commit: vi.fn(),
	copy: vi.fn(),
	error: vi.fn(),
	success: vi.fn(),
}));
vi.mock("../../lib/ipc", () => ({
	gitCommit: mocks.commit,
	gitCommitSuggest: vi.fn(),
	gitRestoreFile: vi.fn(),
	dispatchPrompt: vi.fn(),
}));
vi.mock("../../lib/dialogs", () => ({ confirmDialog: vi.fn(), copyText: mocks.copy, errMsg: String }));
vi.mock("../../lib/toast", () => ({ toast: { error: mocks.error, success: mocks.success } }));
vi.mock("../../stores/sessions", () => ({ useSessions: () => false }));
vi.mock("../../stores/ui", () => ({ useUi: () => undefined }));

const toplevel = "/fixtures/Work";
const path = "source/Inspiration Box/进化模型.md";
const stderr = [
	`error: short read while indexing ${path}`,
	`error: ${path}: failed to insert into database`,
	`error: unable to index file '${path}'`,
	"fatal: adding files failed",
].join("\n");

function mountArchive() {
	const onChanged = vi.fn();
	render(
		<ChangesSection
			cwd={toplevel}
			toplevel={toplevel}
			summary={{
				isRepo: true,
				branch: "main",
				hasUncommitted: true,
				files: [{ path, status: "??", added: 1, deleted: 0 }],
			}}
			onDiff={vi.fn()}
			onChanged={onChanged}
		/>,
	);
	fireEvent.click(screen.getByRole("button", { name: tNow("git.changes.customDescAria") }));
	const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
	fireEvent.change(editor, { target: { value: "docs: archive notes" } });
	const save = () => fireEvent.click(screen.getByRole("button", { name: tNow("git.changes.saveFilesCount", { count: 1 }) }));
	return { editor, onChanged, save };
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => {
	cleanup();
	localStorage.clear();
});

describe("archive staging failure", () => {
	it("keeps the exact Unicode path and complete failure visible until a successful retry", async () => {
		const error = `git add 失败: ${stderr}`;
		mocks.commit.mockRejectedValueOnce(error).mockResolvedValueOnce("committed");
		const { editor, onChanged, save } = mountArchive();
		save();

		const alert = await screen.findByRole("alert");
		expect(within(alert).getByText(`${toplevel}/${path}`)).toBeTruthy();
		expect(alert.querySelector("pre")?.textContent).toBe(error);
		expect(within(alert).getByText(tNow("git.changes.shortReadRecovery"))).toBeTruthy();
		expect(mocks.error).not.toHaveBeenCalled();
		expect(onChanged).not.toHaveBeenCalled();
		expect(editor.value).toBe("docs: archive notes");
		fireEvent.click(within(alert).getByRole("button", { name: tNow("git.changes.shortReadCopyPath") }));
		expect(mocks.copy).toHaveBeenCalledWith(`${toplevel}/${path}`, expect.any(Object));
		expect(mocks.commit).toHaveBeenCalledExactlyOnceWith(toplevel, "docs: archive notes");

		save();
		await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
		expect(mocks.commit).toHaveBeenNthCalledWith(2, toplevel, "docs: archive notes");
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("does not attribute a commit-hook error to unreadable working-tree data", async () => {
		const error = `git commit 失败: ${stderr}`;
		mocks.commit.mockRejectedValueOnce(error);
		const { save } = mountArchive();
		save();

		await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(tNow("git.changes.saveFailed", { error })));
		expect(screen.queryByRole("alert")).toBeNull();
	});
});
