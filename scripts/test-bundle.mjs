#!/usr/bin/env node
/**
 * Build, launch, inspect, and clean an isolated macOS `.app` acceptance sandbox.
 *
 * Guarantees three-layer isolation from the installed `/Applications/Vecway.app`:
 *   1. Distinct bundle identifier (`ai.omp.workspace.acceptance.<slug>`) and product name.
 *   2. Isolated app data and OMP agent/session directories under the sandbox,
 *      without changing HOME or using the installed app's session catalog.
 *   3. Staged under `~/Library/Caches/vecway-acceptance/<slug>/` (never `/Applications`,
 *      and outside `/tmp` because macOS LaunchServices ignores `/tmp`, which breaks
 *      `tccutil reset`), with `--clean` removing only the test bundle, data dir, and
 *      test-identifier TCC rows.
 *
 * Usage:
 *   node scripts/test-bundle.mjs [slug] [--release] [--no-build] [--no-launch]
 *   node scripts/test-bundle.mjs [slug] --status
 *   node scripts/test-bundle.mjs [slug] --dry-run
 *   node scripts/test-bundle.mjs [slug] --clean [--keep-screenshots]
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROD_IDENTIFIER = "ai.omp.workspace";
const PROD_PRODUCT_NAME = "Vecway";
const TEST_ID_PREFIX = "ai.omp.workspace.acceptance.";
function defaultSandboxBase(homeDir = os.homedir()) {
	// Stage under ~/Library/Caches instead of /tmp: macOS LaunchServices ignores
	// bundles in /tmp, which causes `tccutil reset All <test-id>` to fail with -10814.
	return path.join(homeDir, "Library", "Caches", "vecway-acceptance");
}

export function sanitizeSlug(raw) {
	const cleaned = String(raw ?? "acceptance")
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
	if (!cleaned) {
		throw new Error(`invalid sandbox slug: "${raw}"`);
	}
	return cleaned.slice(0, 32);
}

export function resolveSandboxSpec(rawSlug = "acceptance", opts = {}) {
	const slug = sanitizeSlug(rawSlug);
	const homeDir = opts.homeDir ?? os.homedir();
	const baseDir = path.resolve(opts.sandboxRoot ?? defaultSandboxBase(homeDir));
	const productName =
		slug === "acceptance" ? "Vecway Acceptance" : `Vecway Test ${slug}`;
	const identifier = `${TEST_ID_PREFIX}${slug}`;
	const rootDir = path.join(baseDir, slug);
	const appPath = path.join(rootDir, `${productName}.app`);
	const dataDir = path.join(rootDir, "data");
	const agentDir = path.join(dataDir, "omp", "agent");
	const screenshotsDir = path.join(rootDir, "screenshots");
	const configPath = path.join(rootDir, "tauri.acceptance.conf.json");
	const statePath = path.join(rootDir, "state.json");

	const spec = {
		slug,
		productName,
		identifier,
		rootDir,
		appPath,
		dataDir,
		agentDir,
		screenshotsDir,
		configPath,
		statePath,
	};
	assertSafeSandboxSpec(spec, opts.homeDir ?? os.homedir());
	return spec;
}

export function assertSafeSandboxSpec(spec, homeDir = os.homedir()) {
	if (
		!spec.identifier ||
		spec.identifier === PROD_IDENTIFIER ||
		!spec.identifier.startsWith(TEST_ID_PREFIX)
	) {
		throw new Error(
			`refusing unsafe test bundle identifier: "${spec.identifier}"`,
		);
	}
	if (!spec.productName || spec.productName === PROD_PRODUCT_NAME) {
		throw new Error(
			`refusing unsafe test product name: "${spec.productName}"`,
		);
	}
	const resolvedApp = path.resolve(spec.appPath);
	if (
		resolvedApp === "/Applications" ||
		resolvedApp.startsWith("/Applications/")
	) {
		throw new Error(
			`refusing to stage test bundle inside /Applications: "${resolvedApp}"`,
		);
	}
	const prodDataDir = path.resolve(homeDir, ".vecway");
	const resolvedData = path.resolve(spec.dataDir);
	if (
		resolvedData === prodDataDir ||
		resolvedData.startsWith(`${prodDataDir}${path.sep}`)
	) {
		throw new Error(
			`refusing to use production data dir: "${resolvedData}"`,
		);
	}
	if (spec.agentDir !== path.join(resolvedData, "omp", "agent")) {
		throw new Error("test agent directory must be inside this sandbox's data directory");
	}
}

export function buildTauriOverrideConfig(spec) {
	assertSafeSandboxSpec(spec);
	return {
		productName: spec.productName,
		identifier: spec.identifier,
		bundle: {
			createUpdaterArtifacts: false,
		},
	};
}

export function parseCliArgs(argv) {
	const flags = new Set();
	const positional = [];
	for (const arg of argv) {
		if (arg.startsWith("--")) {
			flags.add(arg);
		} else {
			positional.push(arg);
		}
	}
	return {
		slug: positional[0] ?? "acceptance",
		release: flags.has("--release"),
		noBuild: flags.has("--no-build"),
		noLaunch: flags.has("--no-launch"),
		clean: flags.has("--clean"),
		keepScreenshots: flags.has("--keep-screenshots"),
		status: flags.has("--status"),
		dryRun: flags.has("--dry-run"),
		help: flags.has("--help") || flags.has("-h"),
	};
}

function sh(cmd, args, opts = {}) {
	return spawnSync(cmd, args, { encoding: "utf8", ...opts });
}

function sleepMs(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function findBundlePids(appPath) {
	const needle = `${path.resolve(appPath)}/Contents/MacOS/`;
	const out = sh("pgrep", ["-f", needle]);
	if (out.status !== 0 || !out.stdout.trim()) return [];
	return out.stdout
		.trim()
		.split(/\s+/)
		.map((s) => Number(s))
		.filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
}

function gitHeadShort() {
	const out = sh("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO });
	return out.status === 0 ? out.stdout.trim() : null;
}

function gracefulQuitBundle(spec) {
	assertSafeSandboxSpec(spec);
	const before = findBundlePids(spec.appPath);
	if (before.length === 0) return { stopped: true, pids: [] };

	sh("osascript", [
		"-e",
		`tell application id "${spec.identifier}" to quit`,
	]);

	const deadline = Date.now() + 8000;
	while (Date.now() < deadline) {
		if (findBundlePids(spec.appPath).length === 0) {
			return { stopped: true, pids: before };
		}
		sleepMs(200);
	}
	return { stopped: false, pids: findBundlePids(spec.appPath) };
}

function buildAndStageBundle(spec, { release }) {
	assertSafeSandboxSpec(spec);
	fs.mkdirSync(spec.rootDir, { recursive: true });
	fs.mkdirSync(spec.dataDir, { recursive: true });
	fs.mkdirSync(spec.screenshotsDir, { recursive: true });

	// Quit any running copy of this test bundle before replacing it.
	const quit = gracefulQuitBundle(spec);
	if (!quit.stopped) {
		throw new Error(
			`test bundle "${spec.productName}" is still running (PIDs: ${quit.pids.join(", ")}); close it first`,
		);
	}

	const overrideConfig = buildTauriOverrideConfig(spec);
	fs.writeFileSync(
		spec.configPath,
		`${JSON.stringify(overrideConfig, null, 2)}\n`,
		"utf8",
	);

	const tauriArgs = [
		path.join(REPO, "scripts", "tauri.mjs"),
		"build",
		...(release ? [] : ["--debug"]),
		"--bundles",
		"app",
		"--no-sign",
		"--config",
		spec.configPath,
	];

	const build = spawnSync(process.execPath, tauriArgs, {
		cwd: REPO,
		stdio: "inherit",
		env: { ...process.env },
	});
	if (build.status !== 0) {
		throw new Error(`tauri build exited with status ${build.status ?? 1}`);
	}

	const profile = release ? "release" : "debug";
	const builtApp = path.join(
		REPO,
		"src-tauri",
		"target",
		profile,
		"bundle",
		"macos",
		`${spec.productName}.app`,
	);
	if (!fs.existsSync(builtApp)) {
		throw new Error(`expected built bundle not found at ${builtApp}`);
	}

	// Replace staged bundle and remove the target/ copy so LaunchServices only sees one copy.
	fs.rmSync(spec.appPath, { recursive: true, force: true });
	const copy = sh("ditto", [builtApp, spec.appPath]);
	if (copy.status !== 0) {
		throw new Error(`ditto failed: ${copy.stderr.trim()}`);
	}
	fs.rmSync(builtApp, { recursive: true, force: true });

	// Seal the copied `.app` with an ad-hoc signature + Entitlements.plist so macOS TCC
	// binds Info.plist and entitlements properly.
	const entitlements = path.join(REPO, "src-tauri", "Entitlements.plist");
	const sign = sh("codesign", [
		"--force",
		"--deep",
		"--sign",
		"-",
		"--entitlements",
		entitlements,
		spec.appPath,
	]);
	if (sign.status !== 0) {
		throw new Error(`ad-hoc codesign failed: ${sign.stderr.trim()}`);
	}

	return { profile, builtAt: new Date().toISOString() };
}

function launchBundle(spec) {
	assertSafeSandboxSpec(spec);
	if (!fs.existsSync(spec.appPath)) {
		throw new Error(
			`test bundle does not exist at ${spec.appPath}; build it first`,
		);
	}
	fs.mkdirSync(path.join(spec.agentDir, "sessions"), { recursive: true });
	fs.mkdirSync(spec.screenshotsDir, { recursive: true });

	const openRes = sh("/usr/bin/open", [
		"-g",
		"--env",
		`OMPWS_DATA_DIR=${spec.dataDir}`,
		"--env",
		`PI_CODING_AGENT_DIR=${spec.agentDir}`,
		spec.appPath,
	]);
	if (openRes.status !== 0) {
		throw new Error(`open failed: ${openRes.stderr.trim()}`);
	}

	const deadline = Date.now() + 20000;
	let pids = [];
	while (Date.now() < deadline) {
		pids = findBundlePids(spec.appPath);
		if (pids.length > 0) break;
		sleepMs(250);
	}
	return pids;
}

function resetTestTcc(spec, lsregister) {
	assertSafeSandboxSpec(spec);
	// `tccutil` looks up the bundle identifier via LaunchServices, so it MUST run
	// before `lsregister -u` and before deleting the `.app`.
	if (fs.existsSync(spec.appPath) && fs.existsSync(lsregister)) {
		sh(lsregister, ["-f", spec.appPath]);
	}
	let res = sh("tccutil", ["reset", "All", spec.identifier]);
	if (res.status === 0 || !fs.existsSync(lsregister)) {
		return res;
	}

	// Fallback when the test `.app` was already deleted/unregistered: register a
	// minimal temporary Info.plist stub so LaunchServices resolves the test ID for
	// `tccutil`, then immediately unregister and delete the stub.
	const cachesDir = path.join(os.homedir(), "Library", "Caches");
	fs.mkdirSync(cachesDir, { recursive: true });
	const stubRoot = fs.mkdtempSync(path.join(cachesDir, "vecway-tcc-reset-"));
	const stubApp = path.join(stubRoot, `${spec.productName}.app`);
	const stubContents = path.join(stubApp, "Contents");
	const stubMacos = path.join(stubContents, "MacOS");
	try {
		fs.mkdirSync(stubMacos, { recursive: true });
		fs.writeFileSync(
			path.join(stubContents, "Info.plist"),
			`<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>CFBundleIdentifier</key><string>${spec.identifier}</string>\n  <key>CFBundleName</key><string>${spec.productName}</string>\n  <key>CFBundleExecutable</key><string>stub</string>\n  <key>CFBundlePackageType</key><string>APPL</string>\n</dict></plist>\n`,
			"utf8",
		);
		const stubExe = path.join(stubMacos, "stub");
		fs.writeFileSync(stubExe, "#!/bin/sh\nexit 0\n", "utf8");
		fs.chmodSync(stubExe, 0o755);
		sh(lsregister, ["-f", stubApp]);
		res = sh("tccutil", ["reset", "All", spec.identifier]);
		sh(lsregister, ["-u", stubApp]);
	} finally {
		fs.rmSync(stubRoot, { recursive: true, force: true });
	}
	return res;
}

function cleanSandbox(spec, { keepScreenshots }) {
	assertSafeSandboxSpec(spec);
	const quit = gracefulQuitBundle(spec);

	const lsregister =
		"/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

	// Reset TCC entries ONLY for the verified test identifier — must happen BEFORE
	// unregistering from LaunchServices or deleting the `.app` bundle.
	const tccReset = resetTestTcc(spec, lsregister);

	if (fs.existsSync(spec.appPath) && fs.existsSync(lsregister)) {
		sh(lsregister, ["-u", spec.appPath]);
	}

	fs.rmSync(spec.appPath, { recursive: true, force: true });
	fs.rmSync(spec.dataDir, { recursive: true, force: true });
	fs.rmSync(spec.configPath, { recursive: true, force: true });
	fs.rmSync(spec.statePath, { recursive: true, force: true });

	const hasScreenshots =
		fs.existsSync(spec.screenshotsDir) &&
		fs.readdirSync(spec.screenshotsDir).length > 0;
	if (!keepScreenshots || !hasScreenshots) {
		fs.rmSync(spec.rootDir, { recursive: true, force: true });
	}

	return {
		cleaned: true,
		quit,
		tccResetOk: tccReset.status === 0,
		screenshotsPreserved: keepScreenshots && hasScreenshots,
		screenshotsDir: keepScreenshots && hasScreenshots ? spec.screenshotsDir : null,
	};
}

function printStatus(spec) {
	let saved = null;
	try {
		saved = JSON.parse(fs.readFileSync(spec.statePath, "utf8"));
	} catch {
		saved = null;
	}
	const pids = findBundlePids(spec.appPath);
	const screenshots = fs.existsSync(spec.screenshotsDir)
		? fs
				.readdirSync(spec.screenshotsDir)
				.map((f) => path.join(spec.screenshotsDir, f))
				.sort()
		: [];
	console.log(
		JSON.stringify(
			{
				...spec,
				exists: fs.existsSync(spec.appPath),
				running: pids.length > 0,
				pids,
				screenshots,
				saved,
			},
			null,
			2,
		),
	);
}

function main() {
	if (process.platform !== "darwin") {
		console.error("error: scripts/test-bundle.mjs is macOS-only");
		process.exit(1);
	}
	const args = parseCliArgs(process.argv.slice(2));
	if (args.help) {
		console.log(
			[
				"Usage: node scripts/test-bundle.mjs [slug] [options]",
				"",
				"Options:",
				"  --release           Build release profile instead of fast debug bundle",
				"  --no-build          Reuse existing staged .app bundle without rebuilding",
				"  --no-launch         Build and stage only; do not launch",
				"  --status            Print sandbox paths, running PIDs, and screenshots",
				"  --dry-run           Print resolved isolated paths and override config only",
				"  --clean             Quit test bundle, reset test TCC grants, remove temp files",
				"  --keep-screenshots  With --clean, keep screenshots directory for review",
			].join("\n"),
		);
		return;
	}

	const spec = resolveSandboxSpec(args.slug);

	if (args.dryRun) {
		console.log(
			JSON.stringify(
				{
					spec,
					overrideConfig: buildTauriOverrideConfig(spec),
				},
				null,
				2,
			),
		);
		return;
	}

	if (args.status) {
		printStatus(spec);
		return;
	}

	if (args.clean) {
		const res = cleanSandbox(spec, {
			keepScreenshots: args.keepScreenshots,
		});
		console.log(JSON.stringify({ spec, ...res }, null, 2));
		if (!res.quit.stopped) {
			process.exitCode = 1;
		}
		return;
	}

	let buildMeta = null;
	if (!args.noBuild) {
		buildMeta = buildAndStageBundle(spec, { release: args.release });
	}

	let pids = findBundlePids(spec.appPath);
	if (!args.noLaunch) {
		pids = launchBundle(spec);
	}

	const state = {
		...spec,
		profile: buildMeta?.profile ?? (args.release ? "release" : "debug"),
		builtAt: buildMeta?.builtAt ?? null,
		gitHead: gitHeadShort(),
		pids,
	};
	fs.mkdirSync(spec.rootDir, { recursive: true });
	fs.writeFileSync(spec.statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
	console.log(JSON.stringify(state, null, 2));
}

const isDirectRun =
	Boolean(process.argv[1]) &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
	try {
		main();
	} catch (err) {
		console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	}
}
