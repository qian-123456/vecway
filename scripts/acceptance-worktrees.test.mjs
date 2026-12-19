import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import {
	createAcceptanceWorktree,
	abandonAcceptanceWorktree,
	sweepAcceptanceWorktrees,
} from "./acceptance-worktrees.mjs";

const scripts = path.dirname(fileURLToPath(import.meta.url));
const helperUrl = pathToFileURL(path.join(scripts, "acceptance-worktrees.mjs")).href;

function git(cwd, ...args) {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.trim();
}

function fixture(t) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vecway-acceptance-test-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const main = path.join(root, "main");
	const linked = path.join(root, "unrelated");
	fs.mkdirSync(path.join(main, "scripts"), { recursive: true });
	for (const name of ["open-worktree.mjs", "restore-worktree-vite.mjs", "worktree-roles.mjs", "acceptance-worktrees.mjs"]) {
		fs.copyFileSync(path.join(scripts, name), path.join(main, "scripts", name));
	}
	fs.writeFileSync(path.join(main, ".gitignore"), ".cache/\nnode_modules\nignored.txt\n");
	fs.writeFileSync(path.join(main, "tracked.txt"), "original\n");
	git(main, "init", "-q", "-b", "main");
	git(main, "config", "user.name", "Acceptance Test");
	git(main, "config", "user.email", "acceptance@example.invalid");
	git(main, "config", "commit.gpgsign", "false");
	git(main, "add", ".");
	git(main, "commit", "-q", "-m", "fixture");
	git(main, "worktree", "add", "-q", "-b", "unrelated", linked);
	fs.symlinkSync(path.resolve(scripts, "../node_modules"), path.join(main, "node_modules"));
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, "osascript"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
	const marker = path.join(root, "child-cwd");
	fs.writeFileSync(path.join(bin, "pnpm"), '#!/bin/sh\nif [ "$1" = install ]; then mkdir -p node_modules; printf generated > node_modules/generated.txt; printf installed > "$ACCEPTANCE_TEST_INSTALL_MARKER"; exit 0; fi\npwd > "$ACCEPTANCE_TEST_MARKER"\nif [ -z "$ACCEPTANCE_TEST_FAST" ]; then sleep 1; fi\nprintf "error: could not compile (fixture)\\n"\n', { mode: 0o700 });
	const installMarker = path.join(root, "installed");
	const env = { ...process.env, HOME: root, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ACCEPTANCE_TEST_MARKER: marker, ACCEPTANCE_TEST_INSTALL_MARKER: installMarker };
	const launch = (cwd, ...args) => spawnSync(process.execPath, [path.join(main, "scripts", "open-worktree.mjs"), ...args], {
		cwd, env, encoding: "utf8", timeout: 15000,
	});
	const launchFast = (cwd, ...args) => spawnSync(process.execPath, [path.join(main, "scripts", "open-worktree.mjs"), ...args], {
		cwd, env: { ...env, ACCEPTANCE_TEST_FAST: "1" }, encoding: "utf8", timeout: 15000,
	});
	return { root, main, linked, marker, installMarker, launch, launchFast };
}

function trees(repo) {
	return git(repo, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9));
}

async function until(predicate, message) {
	const deadline = Date.now() + 10000;
	while (!predicate()) {
		assert.ok(Date.now() < deadline, message);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

// The owner must live in a separate process: its death is what makes a record stale.
async function owner(t, repo, arm = false) {
	const source = `
		import { createAcceptanceWorktree, beginAcceptanceLaunch, armAcceptanceCleanup } from ${JSON.stringify(helperUrl)};
		const owned = createAcceptanceWorktree(process.argv[1], 'HEAD');
		if (process.argv[2] === 'arm') {
			beginAcceptanceLaunch(process.argv[1], owned);
			armAcceptanceCleanup(process.argv[1], owned, process.pid);
		}
		console.log(JSON.stringify(owned));
		process.stdin.resume();
	`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", source, repo, arm ? "arm" : "stale"], {
		detached: true, stdio: ["pipe", "pipe", "pipe"],
	});
	t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
	const exited = once(child, "exit");
	let text = "";
	let errors = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => { errors += chunk; });
	child.stdout.setEncoding("utf8");
	while (!text.includes("\n")) {
		const event = await Promise.race([
			once(child.stdout, "data").then(([chunk]) => ({ chunk })),
			exited.then(([code, signal]) => ({ code, signal })),
		]);
		assert.ok("chunk" in event, `owner exited before creating checkout: ${errors}`);
		text += event.chunk;
	}
	const owned = JSON.parse(text.slice(0, text.indexOf("\n")));
	return {
		owned,
		async stop() {
			child.stdin.end();
			const [code, signal] = await exited;
			assert.equal(signal, null, errors);
			assert.equal(code, 0, errors);
		},
	};
}

test("default dry-run reuses the current main or linked checkout without altering pending edits", (t) => {
	const f = fixture(t);
	for (const cwd of [f.main, f.linked]) {
		fs.writeFileSync(path.join(cwd, "tracked.txt"), `pending in ${path.basename(cwd)}\n`);
		const before = trees(f.main);
		const status = git(cwd, "status", "--porcelain");
		const result = f.launch(cwd, "--dry-run");
		assert.equal(result.status, 0, result.stderr);
		assert.ok(result.stdout.includes(cwd), result.stdout);
		assert.deepEqual(trees(f.main), before);
		assert.equal(git(cwd, "status", "--porcelain"), status);
		assert.equal(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8"), `pending in ${path.basename(cwd)}\n`);
	}
});

test("reopening an orphaned window restores only its Vite server until the window exits", async (t) => {
	if (process.platform !== "darwin") return t.skip("macOS launcher process discovery");
	const f = fixture(t);
	const dir = path.join(f.main, ".cache/dev-worktree");
	fs.mkdirSync(dir, { recursive: true });
	const log = path.join(dir, "main.log");
	const fd = fs.openSync(log, "w");
	const app = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
		cwd: f.main, stdio: ["pipe", fd, fd],
	});
	fs.closeSync(fd);
	t.after(() => app.stdin.end());
	const bin = path.join(f.root, "bin");
	fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\necho '${app.pid} target/debug/vecway'\n`, { mode: 0o700 });
	fs.writeFileSync(path.join(bin, "swift"), "#!/bin/sh\necho Fixture\n", { mode: 0o700 });
	fs.writeFileSync(path.join(f.main, "vite.config.mjs"), 'export default { cacheDir: ".cache/vite", optimizeDeps: { noDiscovery: true } };');
	const other = createServer();
	other.listen(0, "localhost");
	await once(other, "listening");
	const { port } = other.address();
	fs.writeFileSync(path.join(dir, "main.json"), JSON.stringify({
		path: f.main, port, dataDir: path.join(f.root, ".vecway-dev"), log,
	}));
	const conflict = f.launch(f.main);
	other.close();
	await once(other, "close");
	assert.notEqual(conflict.status, 0);
	assert.match(conflict.stderr, /not serving Vite/);
	assert.match(f.launch(f.main, "--dry-run").stdout, /frontend offline/);
	const restored = f.launch(f.main, "--timeout", "5");
	assert.equal(restored.status, 0, restored.stderr + fs.readFileSync(log, "utf8"));
	const url = `http://localhost:${port}/@vite/client`;
	const response = await fetch(url);
	assert.match(await response.text(), /createHotContext/);
	assert.match(f.launch(f.main).stdout, /already running/);
	assert.equal(fs.existsSync(f.marker), false);
	app.stdin.end();
	await once(app, "exit");
	await until(() => spawnSync("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"]).status === 1, "Vite outlived the window");
});

test("temporary launcher disposes its checkout after the real child exits, preserving unrelated worktree and evidence", async (t) => {
	const f = fixture(t);
	const evidence = path.join(f.root, "screenshot.png");
	fs.writeFileSync(evidence, "evidence outside checkout");
	fs.writeFileSync(path.join(f.linked, "tracked.txt"), "unrelated edit\n");
	const before = trees(f.main);
	const dryRun = f.launch(f.main, "--temporary", "HEAD", "--dry-run");
	assert.equal(dryRun.status, 0, dryRun.stderr);
	assert.deepEqual(trees(f.main), before);
	for (const launch of [f.launch, f.launchFast]) {
		fs.rmSync(f.marker, { force: true });
		fs.rmSync(f.installMarker, { force: true });
		const result = launch(f.main, "--temporary", "HEAD", "--timeout", "3");
		assert.notEqual(result.status, null, result.error?.message);
		await until(() => fs.existsSync(f.marker), `child did not start: ${result.stderr}`);
		assert.equal(fs.readFileSync(f.installMarker, "utf8"), "installed");
		const checkout = fs.readFileSync(f.marker, "utf8").trim();
		assert.notEqual(checkout, f.main);
		assert.notEqual(checkout, f.linked);
		await until(() => !fs.existsSync(checkout) && !trees(f.main).includes(checkout), `temporary checkout was not disposed: ${checkout}`);
		assert.deepEqual(trees(f.main), before);
		assert.equal(fs.readFileSync(path.join(f.linked, "tracked.txt"), "utf8"), "unrelated edit\n");
		assert.equal(fs.readFileSync(evidence, "utf8"), "evidence outside checkout");
	}
});

test("live owned checkout survives sweep; stale owned checkout is recovered", async (t) => {
	const f = fixture(t);
	const process = await owner(t, f.main);
	assert.ok(fs.existsSync(process.owned.path));
	sweepAcceptanceWorktrees(f.main);
	assert.ok(fs.existsSync(process.owned.path), "live owner's checkout was removed");
	await process.stop();
	const result = f.launch(f.main, "--timeout", "3");
	assert.notEqual(result.status, null, result.error?.message);
	assert.equal(fs.existsSync(process.owned.path), false);
	assert.ok(trees(f.main).includes(f.linked));
});

test("armed cleanup follows natural detached process exit without a subsequent sweep", async (t) => {
	const f = fixture(t);
	const process = await owner(t, f.main, true);
	assert.ok(fs.existsSync(process.owned.path));
	await process.stop();
	await until(() => !fs.existsSync(process.owned.path) && !trees(f.main).includes(process.owned.path), "armed cleanup did not remove checkout");
	assert.ok(trees(f.main).includes(f.linked));
});

for (const [name, change] of [
	["tracked edit", (cwd) => fs.writeFileSync(path.join(cwd, "tracked.txt"), "modified\n")],
	["staged edit", (cwd) => { fs.writeFileSync(path.join(cwd, "tracked.txt"), "staged\n"); git(cwd, "add", "tracked.txt"); }],
	["untracked file", (cwd) => fs.writeFileSync(path.join(cwd, "unexpected.txt"), "untracked\n")],
	["ignored file", (cwd) => fs.writeFileSync(path.join(cwd, "ignored.txt"), "ignored\n")],
	["changed HEAD", (cwd) => { fs.writeFileSync(path.join(cwd, "tracked.txt"), "new commit\n"); git(cwd, "add", "tracked.txt"); git(cwd, "commit", "-q", "-m", "unexpected commit"); }],
	["changed branch", (cwd) => git(cwd, "switch", "-q", "-c", "unexpected-branch")],
]) {
	test(`cleanup retains an owned checkout with ${name}`, (t) => {
		const f = fixture(t);
		const owned = createAcceptanceWorktree(f.main, "HEAD");
		change(owned.path);
		const head = git(owned.path, "rev-parse", "HEAD");
		const status = git(owned.path, "status", "--porcelain", "--ignored");
		const result = abandonAcceptanceWorktree(f.main, owned);
		assert.ok(result, "unsafe checkout reported as removed");
		assert.ok(fs.existsSync(owned.path));
		assert.equal(git(owned.path, "rev-parse", "HEAD"), head);
		assert.equal(git(owned.path, "status", "--porcelain", "--ignored"), status);
		assert.ok(trees(f.main).includes(f.linked));
	});
}

test("temporary creation checks out the requested commit detached and uniquely", (t) => {
	const f = fixture(t);
	const revision = git(f.main, "rev-parse", "HEAD");
	fs.writeFileSync(path.join(f.main, "tracked.txt"), "newer\n");
	git(f.main, "add", "tracked.txt");
	git(f.main, "commit", "-q", "-m", "newer");
	const first = createAcceptanceWorktree(f.main, revision);
	const second = createAcceptanceWorktree(f.main, revision);
	assert.notEqual(first.path, second.path);
	for (const owned of [first, second]) {
		assert.equal(git(owned.path, "rev-parse", "HEAD"), revision);
		assert.equal(git(owned.path, "branch", "--show-current"), "");
		assert.equal(fs.readFileSync(path.join(owned.path, "tracked.txt"), "utf8"), "original\n");
		assert.equal(abandonAcceptanceWorktree(f.main, owned), null);
		assert.equal(fs.existsSync(owned.path), false);
	}
	assert.ok(trees(f.main).includes(f.linked));
});
