import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scripts = path.dirname(fileURLToPath(import.meta.url));
const version = "1.2.3";
const tag = `v${version}`;

function fixture(t, { checkoutTag = tag, cargoVersion = version, notesVersion = version } = {}) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vecway-release-test-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const source = path.join(root, "source checkout");
	const tmpdir = path.join(root, "tmp");
	fs.mkdirSync(tmpdir);
	fs.mkdirSync(path.join(source, "scripts"), { recursive: true });
	fs.mkdirSync(path.join(source, "src-tauri"));
	fs.copyFileSync(path.join(scripts, "release-notes.mjs"), path.join(source, "scripts", "release-notes.mjs"));
	fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({ version }));
	fs.writeFileSync(path.join(source, "src-tauri", "tauri.conf.json"), JSON.stringify({ version }));
	fs.writeFileSync(path.join(source, "src-tauri", "Cargo.toml"), `[package]\nversion = "${cargoVersion}"\n`);
	fs.writeFileSync(path.join(source, "CHANGELOG.md"), `# Changelog\n\n## [v${notesVersion}] - 2025-01-01\n\n- Fixture release notes.\n`);

	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|APPLE_|TAURI_SIGNING_)/i.test(key))),
		GIT_CONFIG_GLOBAL: os.devNull,
		GIT_CONFIG_NOSYSTEM: "1",
		TMPDIR: tmpdir,
	};
	function git(...args) {
		const result = spawnSync("git", ["-C", source, ...args], { encoding: "utf8", env, timeout: 5000 });
		assert.ifError(result.error);
		assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
		return result.stdout.trim();
	}
	git("init", "-q", "-b", "main", "--template=");
	git("config", "user.name", "Release Test");
	git("config", "user.email", "release-test@example.invalid");
	git("add", ".");
	git("commit", "-qm", "fixture");
	if (checkoutTag) git("tag", "-am", "fixture release", checkoutTag);

	function release({ requestedTag = tag, check = true, commandPath = env.PATH } = {}) {
		const args = [path.join(scripts, "release-local.mjs"), requestedTag, "--source", source];
		if (check) args.push("--check");
		const result = spawnSync(process.execPath, args, {
			cwd: root,
			encoding: "utf8",
			env: { ...env, PATH: commandPath },
			timeout: 10000,
		});
		assert.ifError(result.error);
		assert.equal(result.signal, null);
		return { status: result.status, output: result.stdout + result.stderr };
	}
	return { root, source, tmpdir, git, release };
}

function failure(result, pattern) {
	assert.notEqual(result.status, 0, result.output);
	assert.match(result.output, pattern);
	return result.output;
}

test("--check accepts a clean checkout at the annotated release tag", (t) => {
	const { release, git } = fixture(t);
	const result = release();
	assert.equal(result.status, 0, result.output);
	assert.equal(git("status", "--porcelain"), "");
});

for (const [kind, file] of [["modified tracked", "CHANGELOG.md"], ["untracked", "new-file.txt"]]) {
	test(`--check rejects a checkout with a ${kind} file`, (t) => {
		const { source, release } = fixture(t);
		fs.appendFileSync(path.join(source, file), "\nPending change.\n");
		failure(release(), /\b(?:dirty|uncommitted|untracked|unclean)\b|\bclean\b.*\b(?:tree|checkout)\b|\b(?:tree|checkout)\b.*\bclean\b/i);
	});
}

test("--check rejects a release tag on another commit", (t) => {
	const { git, release } = fixture(t);
	git("commit", "--allow-empty", "-qm", "after the tagged release");
	failure(release(), /\bHEAD\b.*\b(?:tag|commit)\b|\btag\b.*\b(?:HEAD|commit)\b|not (?:checked out|at the tag)|checkout.*(?:exactly|points to)/i);
});

test("--check rejects a missing tag even if a branch has the same name", (t) => {
	const { git, release } = fixture(t, { checkoutTag: null });
	git("branch", tag);
	failure(release(), /\b(?:missing|unknown|no|cannot (?:find|resolve))\b.*\btag\b|\btag\b.*\b(?:missing|unknown|not found|not exist)|refs\/tags\/.*(?:unknown|missing|not found)|needed a single revision/i);
});

test("--check rejects a tag that is not in release version format", (t) => {
	const invalidTag = "release-1.2.3";
	const { release } = fixture(t, { checkoutTag: invalidTag });
	failure(release({ requestedTag: invalidTag }), /\b(?:invalid|expected|malformed)\b.*\b(?:tag|version)\b|\btag\b.*\b(?:invalid|format|must|expected)\b|vX\.Y\.Z/i);
});

test("--check rejects a tagged checkout with a mismatched Cargo version", (t) => {
	const { release } = fixture(t, { cargoVersion: "1.2.2" });
	const output = failure(release(), /\bversion\b.*\b(?:mismatch|expected)\b|\bexpected\b.*\bversion\b/i);
	assert.match(output, /Cargo\.toml/i);
});

test("--check rejects a tagged checkout without release notes for that version", (t) => {
	const { release } = fixture(t, { notesVersion: "1.2.2" });
	const output = failure(release(), /CHANGELOG\.md/i);
	assert.match(output, /\b(?:missing|empty|no entry|not found)\b/i);
});

test("a local release without signing credentials stops before building or staging on macOS", { skip: process.platform !== "darwin" }, (t) => {
	const { root, tmpdir, git, release } = fixture(t);
	// Let the CLI use Git and Node without exposing installed package managers or build tools.
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	fs.symlinkSync(process.execPath, path.join(bin, "node"));
	const before = fs.readdirSync(root).sort();
	const output = failure(release({ check: false, commandPath: `${bin}:/usr/bin:/bin` }), /\b(?:credentials|TAURI_SIGNING_PRIVATE_KEY|APPLE_SIGNING_IDENTITY)\b/i);
	assert.match(output, /\b(?:missing|required|unset|not set|not configured|provide|set)\b/i);
	assert.deepEqual(fs.readdirSync(root).sort(), before);
	assert.deepEqual(fs.readdirSync(tmpdir), []);
	assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
});
