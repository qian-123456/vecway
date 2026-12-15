// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as apiModule from "../../core/api";
import { GitPanel } from "./GitPage";

const base = "/sessions/test/git";
const roots: string[] = [];
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Real index/worktree behind a local adapter for the existing mobile Git routes.
// No remote, live session, model call or changes to the developer's checkout.
function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "vecway-mobile-git-"));
	roots.push(cwd);
	const git = (...args: string[]) => execFileSync("git", args, {
		cwd, encoding: "utf8",
		env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
	});
	const write = (path: string, text: string) => writeFileSync(join(cwd, path), text);
	git("init", "-q", "-b", "main");
	git("config", "user.name", "GitPanel test");
	git("config", "user.email", "gitpanel@test.invalid");
	const middle = "context\n".repeat(12);
	write("partial.txt", `base\n${middle}original\n`);
	write("local.txt", "before\n");
	git("add", "--", "partial.txt", "local.txt");
	git("commit", "-qm", "base");
	const staged = `selected\n${middle}original\n`;
	const working = `selected\n${middle}not selected\n`;
	write("partial.txt", staged);
	git("add", "--", "partial.txt");
	write("partial.txt", working);
	write("local.txt", "unstaged\n");
	write("new.txt", "untracked\n");

	const calls: string[] = [];
	const settings = { truncated: false, rejectStage: false };
	vi.spyOn(apiModule, "api").mockImplementation(async (method, path, body) => {
		if (method === "GET" && path === `${base}/status`) {
			const files = git("status", "--porcelain=v1", "-z", "-uall").split("\0").filter(Boolean).map((row) => ({
				path: row.slice(3), index: row[0], worktree: row[1],
				status: row[0] === "?" ? "??" : "M",
				staged: row[0] !== " " && row[0] !== "?", unstaged: row[1] !== " ",
			}));
			return { isRepo: true, branch: git("branch", "--show-current").trim(), files, truncated: settings.truncated };
		}
		if (method !== "POST") return [];
		calls.push(path);
		if (path === `${base}/suggest`) return { suggestion: "all changes" };
		if (path === `${base}/stage`) {
			if (settings.rejectStage) throw new Error("index unavailable");
			git("add", "-A", "--", ...(body as { paths: string[] }).paths.map((p) => `:(literal)${p}`));
			return { ok: true };
		}
		if (path === `${base}/commit`) return { output: git("commit", "-m", (body as { message: string }).message) };
		throw new Error(`Unexpected request: ${path}`);
	});
	return { git, calls, settings, staged, working, cwd };
}

async function chooseScope(name: string) {
	render(<GitPanel sessionId="test" embedded />);
	fireEvent.click(await screen.findByRole("button", { name }));
	const dialog = within(await screen.findByRole("dialog"));
	const field = dialog.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement;
	const confirm = dialog.getByRole("button", { name: "确认提交" }) as HTMLButtonElement;
	return { dialog, field, confirm };
}

describe("mobile Git commit scope", () => {
	it("defaults mixed changes to the existing index, preserving other hunks, unstaged files and new files", async () => {
		const { git, calls, staged, working, cwd } = fixture();
		const { dialog, field, confirm } = await chooseScope("仅提交已暂存");
		expect(dialog.getByText(/未暂存的部分和未跟踪文件会保留/)).toBeTruthy();
		expect(dialog.queryByRole("button", { name: "重新生成" })).toBeNull();
		expect(confirm.disabled).toBe(true);
		expect(calls).toEqual([]);
		fireEvent.change(field, { target: { value: " selected only " } });
		fireEvent.click(confirm);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(calls).toEqual([`${base}/commit`]);
		expect(git("log", "-1", "--format=%s").trim()).toBe("selected only");
		expect(git("show", "HEAD:partial.txt")).toBe(staged);
		expect(readFileSync(join(cwd, "partial.txt"), "utf8")).toBe(working);
		expect(git("show", "HEAD:local.txt")).toBe("before\n");
		expect(git("status", "--porcelain")).toBe(" M local.txt\n M partial.txt\n?? new.txt\n");
		await screen.findByText(/将暂存并提交全部 3 个文件，含 1 个未跟踪文件/);
		expect(screen.queryByRole("button", { name: "仅提交已暂存" })).toBeNull();
	});

	it("offers a separate, confirmed action to stage and commit everything", async () => {
		const { git, calls, working } = fixture();
		const { dialog, field, confirm } = await chooseScope("暂存并提交全部");
		expect(dialog.getByText(/含 1 个未跟踪文件。部分暂存的文件也会整份提交/)).toBeTruthy();
		await waitFor(() => expect(field.value).toBe("all changes"));
		expect(calls).toEqual([`${base}/suggest`]);
		fireEvent.click(confirm);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(calls).toEqual([`${base}/suggest`, `${base}/stage`, `${base}/commit`]);
		expect(git("show", "HEAD:partial.txt")).toBe(working);
		expect(git("show", "HEAD:new.txt")).toBe("untracked\n");
		expect(git("status", "--porcelain")).toBe("");
	});

	it.each(["empty index", "different staged file", "different branch", "truncated list"])("stops without staging or committing after a scope change: %s", async (change) => {
		const { git, calls, settings } = fixture();
		const { field, confirm } = await chooseScope("仅提交已暂存");
		fireEvent.change(field, { target: { value: "do not broaden" } });
		if (change === "truncated list") settings.truncated = true;
		else if (change === "different branch") git("switch", "-qc", "other");
		else {
			git("restore", "--staged", "--", "partial.txt");
			if (change === "different staged file") git("add", "--", "local.txt");
		}
		fireEvent.click(confirm);
		await screen.findByRole("alert");
		expect(confirm.disabled).toBe(true);
		expect(field.value).toBe("do not broaden");
		expect(calls).toEqual([]);
		expect(git("rev-list", "--count", "HEAD").trim()).toBe("1");
	});

	it("does not commit the old index if explicitly staging everything fails", async () => {
		const { calls, settings } = fixture();
		settings.rejectStage = true;
		const { field, confirm } = await chooseScope("暂存并提交全部");
		await waitFor(() => expect(field.value).toBe("all changes"));
		fireEvent.click(confirm);
		expect((await screen.findByRole("alert")).textContent).toContain("index unavailable");
		expect(calls).toEqual([`${base}/suggest`, `${base}/stage`]);
	});

	it("does not offer a partial-list commit when the server truncated the status", async () => {
		const { settings, calls } = fixture();
		settings.truncated = true;
		render(<GitPanel sessionId="test" embedded />);
		await screen.findByText(/请在电脑端提交/);
		expect(screen.queryByRole("button", { name: /提交/ })).toBeNull();
		expect(calls).toEqual([]);
	});
});
