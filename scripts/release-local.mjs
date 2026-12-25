#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { accessSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const repository = "https://github.com/qian-123456/vecway";
const targets = [
	{ rust: "aarch64-apple-darwin", asset: "aarch64", cpu: "arm64" },
	{ rust: "x86_64-apple-darwin", asset: "x64", cpu: "x86_64" },
];
const signingVariables = [
	"APPLE_SIGNING_IDENTITY", "APPLE_API_ISSUER", "APPLE_API_KEY",
	"APPLE_API_KEY_PATH", "TAURI_SIGNING_PRIVATE_KEY",
];
const usage = "Usage: node scripts/release-local.mjs vX.Y.Z [--source path] [--check]\n"
	+ "--check verifies the tagged source without building or using credentials.";

function command(cwd, bin, args, { capture = false, env } = {}) {
	const result = spawnSync(bin, args, {
		cwd, env, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${bin} ${args[0]} failed (${result.signal ?? result.status}).`);
	return capture ? result.stdout.trimEnd() : undefined;
}

function releaseNotes(source, tag) {
	const git = (...args) => command(source, "git", args, { capture: true });
	if (git("rev-parse", "--show-prefix")) throw new Error("--source must be the root of the release checkout.");
	const tagged = git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`);
	if (git("rev-parse", "HEAD") !== tagged) throw new Error(`HEAD does not match tag ${tag}.`);
	if (git("status", "--porcelain", "--untracked-files=all")) {
		throw new Error("The release checkout is not clean. Use a separate worktree for the release tag.");
	}
	return command(source, process.execPath, ["scripts/release-notes.mjs", "--tag", tag, "--verify-versions"], { capture: true });
}

function checkBuildPrerequisites(source) {
	if (process.platform !== "darwin") throw new Error("Local macOS releases must be built on macOS.");
	const missing = signingVariables.filter((key) => !process.env[key]);
	if (missing.length) throw new Error(`Missing signing credentials: ${missing.join(", ")}.`);
	if (!isAbsolute(process.env.APPLE_API_KEY_PATH)) throw new Error("APPLE_API_KEY_PATH must be an absolute path.");
	accessSync(process.env.APPLE_API_KEY_PATH);
	command(source, "pnpm", ["--version"], { capture: true });
	command(source, "minisign", ["-v"], { capture: true });
	const rustup = join(process.env.CARGO_HOME ?? join(homedir(), ".cargo"), "bin", "rustup");
	const installed = command(join(source, "src-tauri"), rustup, ["target", "list", "--installed"], { capture: true }).split("\n");
	const missingTargets = targets.filter(({ rust }) => !installed.includes(rust)).map(({ rust }) => rust);
	if (missingTargets.length) throw new Error(`Install the missing Rust targets: rustup target add ${missingTargets.join(" ")}`);
	command(source, "xcrun", ["--sdk", "macosx", "--show-sdk-path"], { capture: true });
}

function stageArchitecture({ source, output, targetDir, config, version, target, started }) {
	const appName = `${config.productName}.app`;
	const stem = `${config.productName}_${version}_${target.asset}`;
	const bundle = join(targetDir, target.rust, "release", "bundle");
	const app = join(bundle, "macos", appName);
	const dmg = join(bundle, "dmg", `${stem}.dmg`);
	const archive = join(bundle, "macos", `${appName}.tar.gz`);
	for (const file of [dmg, archive, `${archive}.sig`]) {
		const { size, mtimeMs } = statSync(file);
		if (!size || mtimeMs < started) throw new Error(`Missing, empty or stale bundle artifact: ${file}`);
	}

	const plist = join(app, "Contents", "Info.plist");
	const field = (name) => command(source, "/usr/bin/plutil", ["-extract", name, "raw", "-o", "-", plist], { capture: true });
	if (field("CFBundleShortVersionString") !== version || field("CFBundleIdentifier") !== config.identifier) {
		throw new Error(`Unexpected version or app identity in ${app}.`);
	}
	const arch = command(source, "xcrun", ["lipo", "-archs", join(app, "Contents", "MacOS", field("CFBundleExecutable"))], { capture: true });
	if (arch !== target.cpu) throw new Error(`Expected ${target.cpu}, got ${arch} in ${app}.`);
	const developerId = "anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists";
	command(source, "/usr/bin/codesign", ["--verify", "--strict", "--deep", `-R=${developerId}`, app]);
	command(source, "xcrun", ["stapler", "validate", app]);

	const signature = readFileSync(`${archive}.sig`, "utf8").trim();
	const publicKey = Buffer.from(config.plugins.updater.pubkey, "base64").toString("utf8").split("\n")[1]?.trim();
	if (!publicKey) throw new Error("The release configuration has no usable updater public key.");
	const decodedSignature = join(output, ".minisign-verification");
	writeFileSync(decodedSignature, Buffer.from(signature, "base64"));
	try {
		command(source, "minisign", ["-Vm", archive, "-x", decodedSignature, "-P", publicKey]);
	} finally {
		unlinkSync(decodedSignature);
	}

	const updateName = `${stem}.app.tar.gz`;
	copyFileSync(dmg, join(output, `${stem}.dmg`));
	copyFileSync(archive, join(output, updateName));
	copyFileSync(`${archive}.sig`, join(output, `${updateName}.sig`));
	return { signature, url: `${repository}/releases/download/v${version}/${encodeURIComponent(updateName)}` };
}

function buildRelease(source, tag, notes) {
	checkBuildPrerequisites(source);
	const config = JSON.parse(readFileSync(join(source, "src-tauri", "tauri.conf.json"), "utf8"));
	const version = tag.slice(1);
	const targetDir = join(source, "src-tauri", "target");
	const setupEnv = { ...process.env };
	for (const key of Object.keys(setupEnv)) {
		if (key.startsWith("APPLE_") || key.startsWith("TAURI_SIGNING_")) delete setupEnv[key];
	}
	command(source, "pnpm", ["install", "--frozen-lockfile"], { env: setupEnv });

	const outputRoot = join(homedir(), "Library", "Caches", "vecway-releases");
	mkdirSync(outputRoot, { recursive: true });
	const output = mkdtempSync(join(outputRoot, `${tag}-`));
	const platforms = {};
	for (const target of targets) {
		const started = Date.now();
		command(source, "pnpm", ["build:app", "--ci", "--target", target.rust, "--bundles", "app,dmg", "--", "--locked"], {
			env: { ...process.env, CI: "true", CARGO_TARGET_DIR: targetDir },
		});
		platforms[`darwin-${target.cpu === "arm64" ? "aarch64" : target.cpu}`] = stageArchitecture({
			source, output, targetDir, config, version, target, started,
		});
	}
	writeFileSync(join(output, "release-notes.md"), `${notes}\n`);
	writeFileSync(join(output, "latest.json"), `${JSON.stringify({ version, notes, pub_date: new Date().toISOString(), platforms }, null, 2)}\n`);
	console.log(`Release ${tag} is ready for upload: ${output}`);
}

try {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: {
		source: { type: "string" }, check: { type: "boolean" }, help: { type: "boolean", short: "h" },
	} });
	if (values.help) {
		console.log(usage);
	} else {
		const [tag] = positionals;
		if (positionals.length !== 1 || !/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(usage);
		const source = resolve(values.source ?? process.cwd());
		const notes = releaseNotes(source, tag);
		if (values.check) console.log(`Verified the clean release source for ${tag}.`);
		else buildRelease(source, tag, notes);
	}
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
