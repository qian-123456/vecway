#!/usr/bin/env node
/**
 * Open the dev instance (Tauri dev window) of one worktree of this repo.
 *
 *   node scripts/open-worktree.mjs  # use the registered checkout containing cwd
 *   node scripts/open-worktree.mjs main
 *   node scripts/open-worktree.mjs omp/bugfixs-1104-0055
 *   node scripts/open-worktree.mjs s-1104-0055
 *   node scripts/open-worktree.mjs /abs/path/to/worktree
 *   node scripts/open-worktree.mjs --temporary <revision>
 *
 * Flags: --dry-run (resolve only), --close (stop the recorded instance),
 *        --timeout <seconds> (default 600).
 *
 * One instance per worktree. Port and data dir are persisted in
 * `.cache/dev-worktree/<slug>.json` so a second call reports the running
 * window instead of spawning a duplicate; the data dir is always isolated
 * from the release app (~/.vecway).
 */

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { inheritWorktreeRoles } from "./worktree-roles.mjs";
import {
	abandonAcceptanceWorktree,
	armAcceptanceCleanup,
	beginAcceptanceLaunch,
	createAcceptanceWorktree,
	sweepAcceptanceWorktrees,
} from "./acceptance-worktrees.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT_BASE = 1425;
const PORT_RANGE = 75;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const timeoutArg = argv.indexOf("--timeout");
const timeoutSec =
	timeoutArg >= 0 ? Number(argv[timeoutArg + 1]) || 600 : 600;
const temporaryArg = argv.indexOf("--temporary");
const revision = temporaryArg < 0 ? null : argv[temporaryArg + 1];
const dryRun = flags.has("--dry-run");
const positional = argv.filter(
	(a, i) => !a.startsWith("--") && argv[i - 1] !== "--timeout" && argv[i - 1] !== "--temporary",
);
const selector = positional[0];

function die(msg) {
	throw new Error(msg);
}

function reportRetention(retained) {
	console.error(`retained temporary worktree ${retained.path}: ${retained.reason}`);
}

function sh(cmd, args, opts = {}) {
	return spawnSync(cmd, args, { encoding: "utf8", ...opts });
}

/** Parsed `git worktree list --porcelain`, main checkout first. */
function listWorktrees() {
	const out = sh("git", ["worktree", "list", "--porcelain", "-z"], { cwd: REPO });
	if (out.status !== 0) die(`git worktree list failed: ${out.error?.message ?? out.stderr.trim()}`);
	const entries = [];
	let cur = null;
	for (const line of out.stdout.split("\0")) {
		if (line.startsWith("worktree ")) {
			if (cur) entries.push(cur);
			cur = { path: line.slice(9), branch: null, head: null };
		} else if (line.startsWith("branch ") && cur) {
			cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
		} else if (line.startsWith("HEAD ") && cur) {
			cur.head = line.slice(5).trim();
		}
	}
	if (cur) entries.push(cur);
	return entries;
}

function currentWorktree(worktrees) {
	const root = sh("git", ["rev-parse", "--show-toplevel"], { cwd: process.cwd() });
	const checkout = root.status === 0 ? root.stdout.replace(/\n$/, "") : null;
	const worktree = worktrees.find((w) => w.path === checkout);
	if (!worktree) die("current directory is not in a registered Vecway worktree; specify a worktree or --temporary <revision>");
	return worktree;
}

function resolveWorktree(worktrees, sel) {
	const wanted = sel.trim().replace(/\/+$/, "");
	for (const candidate of new Set([sel, wanted])) {
		for (const base of [REPO, process.cwd()]) {
			const abs = path.resolve(base, candidate);
			const exact = worktrees.find((w) => w.path === abs);
			if (exact) return exact;
		}
	}
	const bare = (b) => (b ?? "").replace(/^omp\//, "");
	const matches = worktrees.filter(
		(w) =>
			path.basename(w.path) === wanted ||
			w.branch === wanted ||
			bare(w.branch) === bare(wanted),
	);
	if (matches.length === 1) return matches[0];
	if (matches.length > 1) {
		die(
			`ambiguous selector "${sel}":\n${matches.map((m) => `  ${m.path} (${m.branch ?? "detached"})`).join("\n")}`,
		);
	}
	const known = worktrees
		.map((w) => `  ${path.basename(w.path)}  ${w.branch ?? "detached"}`)
		.join("\n");
	die(`no worktree matches "${sel}". Known worktrees:\n${known}`);
}

function acceptanceId(checkout) {
	if (path.basename(checkout) !== "checkout") return null;
	const recordDir = path.dirname(checkout);
	const id = path.basename(recordDir);
	if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) return null;
	const base = path.dirname(recordDir);
	if (path.basename(base) !== "vecway-acceptance") return null;
	const gitDir = sh("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: REPO });
	if (gitDir.status !== 0) die("could not locate the Git common directory for the acceptance worktree");
	const common = fs.realpathSync(gitDir.stdout.replace(/\n$/, ""));
	return base === path.join(common, "vecway-acceptance") ? id : null;
}

function slugOf(wt, index, id) {
	if (id) return `acceptance-${id}`;
	const name = path.basename(wt.path) || "main";
	return index === 0 ? "main" : name.replace(/[^A-Za-z0-9._-]+/g, "-");
}

function statePath(stateDir, slug) {
	return path.join(stateDir, `${slug}.json`);
}

function readState(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

function portListening(port) {
	const out = sh("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"]);
	return out.status === 0 && out.stdout.trim() !== "";
}

function pidAlive(pid) {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Stable port per worktree: main keeps 1425, others hash into the range. */
function allocatePort(slug, recorded) {
	if (recorded) return recorded;
	if (slug === "main") return PORT_BASE;
	let h = 0;
	for (const ch of slug) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
	for (let i = 0; i < PORT_RANGE; i++) {
		const port = PORT_BASE + 1 + ((h + i) % (PORT_RANGE - 1));
		if (!portListening(port)) return port;
	}
	die(`no free port in ${PORT_BASE}..${PORT_BASE + PORT_RANGE - 1}`);
}

function listenerPid(port) {
	const out = sh("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"]);
	if (out.status !== 0) return null;
	const pid = Number(out.stdout.trim().split("\n")[0]);
	return Number.isFinite(pid) && pid > 0 ? pid : null;
}

async function viteReady(port) {
	try {
		const response = await fetch(`http://localhost:${port}/@vite/client`, {
			redirect: "error", signal: AbortSignal.timeout(1500),
		});
		await response.body?.cancel();
		return response.ok && /javascript/.test(response.headers.get("content-type") ?? "");
	} catch {
		return false;
	}
}

async function ensureFrontend(wt, state, port, dataDir, log, pid) {
	const holder = listenerPid(port);
	if (holder) {
		if (cwdOf(holder) !== wt.path || !await viteReady(port)) {
			die(`port ${port} is not serving Vite for ${wt.path} (pid ${holder})`);
		}
		return "already running";
	}

	// A hand-started binary may be using a different dev URL. Only repair a
	// window still attached to this launcher's recorded worktree log.
	const stdout = sh("lsof", ["-a", "-p", String(pid), "-d", "1", "-Fn"]);
	if (state?.path !== wt.path || state.dataDir !== dataDir || state.log !== log ||
		!Number.isInteger(state.port) || port < 1 || port > 65535 ||
		stdout.status !== 0 || !stdout.stdout.split("\n").includes(`n${log}`)) {
		die(`no listener on port ${port}; cannot verify the development URL for pid ${pid}`);
	}
	if (dryRun) return `frontend offline — would restore Vite on port ${port}`;

	const fd = fs.openSync(log, "a");
	let child;
	try {
		child = spawn(process.execPath, [path.join(REPO, "scripts/restore-worktree-vite.mjs"), String(pid)], {
			cwd: wt.path, detached: true, stdio: ["ignore", fd, fd],
			env: { ...process.env, VITE_PORT: String(port), OMPWS_DATA_DIR: dataDir },
		});
		await once(child, "spawn");
		child.unref();
	} finally {
		fs.closeSync(fd);
	}
	const deadline = Date.now() + timeoutSec * 1000;
	while (Date.now() < deadline && child.exitCode === null && child.signalCode === null && pidAlive(pid)) {
		if (await viteReady(port) && listenerPid(port) === child.pid) {
			return `restored Vite (pid ${child.pid}) for the existing window`;
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	die(`could not restore Vite on port ${port} for pid ${pid} — see ${log}`);
}

function cwdOf(pid) {
	const out = sh("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
	if (out.status !== 0) return null;
	const line = out.stdout.split("\n").find((l) => l.startsWith("n"));
	return line ? line.slice(1) : null;
}

function dataDirOfPid(pid) {
	const out = sh("ps", ["eww", "-p", String(pid), "-o", "command="]);
	if (out.status !== 0) return null;
	const m = out.stdout.match(/\bOMPWS_DATA_DIR=([^\s]+)/);
	return m ? m[1] : null;
}

/** Dev binary (`target/debug/vecway`) belonging to `wtPath` and `expectedDataDir`. */
function devPidFor(wtPath, expectedDataDir) {
	const roots = [wtPath, path.join(wtPath, "src-tauri")];
	const out = sh("ps", ["-axo", "pid=,command="]);
	if (out.status !== 0) return null;
	for (const line of out.stdout.split("\n")) {
		const m = line.trim().match(/^(\d+)\s+([^\s]+)/);
		if (!m || !m[2].endsWith("target/debug/vecway")) continue;
		const pid = Number(m[1]);
		if (!roots.includes(cwdOf(pid))) continue;
		if (expectedDataDir) {
			const procDataDir = dataDirOfPid(pid);
			if (procDataDir && path.resolve(procDataDir) !== path.resolve(expectedDataDir)) continue;
		}
		return pid;
	}
	return null;
}

function dataDirFor(slug) {
	// Main keeps the historical dev data dir; worktrees get their own.
	return slug === "main"
		? path.join(os.homedir(), ".vecway-dev")
		: path.join(os.homedir(), `.vecway-dev-${slug}`);
}

/** Best-effort title of the process's main window (proves a window exists). */
function windowTitle(pid) {
	const swift = `
import CoreGraphics
import Foundation
let pid = Int(ProcessInfo.processInfo.environment["PROBE_PID"] ?? "0") ?? 0
let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
var best = ""
var bestH = 0.0
for w in list {
  if (w[kCGWindowOwnerPID as String] as? Int) == pid {
    let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
    let h = (b["Height"] as? NSNumber)?.doubleValue ?? 0
    let name = (w[kCGWindowName as String] as? String) ?? ""
    if h > 100 && (!name.isEmpty || best.isEmpty) && h >= bestH {
      best = name.isEmpty ? best : name
      bestH = max(bestH, h)
    }
  }
}
print(best)
`;
	const probe = sh("swift", ["-e", swift], { env: { ...process.env, PROBE_PID: String(pid) } });
	if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim();
	const fallback = sh("agent-desktop", ["list-windows", "--app", "Vecway"]);
	if (fallback.status !== 0) return null;
	try {
		const parsed = JSON.parse(fallback.stdout);
		const win = (parsed.data ?? []).find((w) => w.pid === pid);
		return win?.title || null;
	} catch {
		return null;
	}
}

function report({ wt, port, dataDir, pid, log, title, note }) {
	const lines = [
		`worktree: ${wt.path}`,
		`branch:   ${wt.branch ?? "detached"}`,
		`port:     ${port}  (http://localhost:${port})`,
		`data:     ${dataDir}`,
		`pid:      ${pid ?? "-"}`,
		`log:      ${log}`,
		`window:   ${title ?? "not detected"}`,
	];
	if (note) lines.push(`note:     ${note}`);
	console.log(lines.join("\n"));
}

async function prepareLaunch() {
	const temporary = temporaryArg >= 0;
	const close = flags.has("--close");
	if (temporary && (
		!revision || revision.startsWith("--") || selector || close ||
		argv.lastIndexOf("--temporary") !== temporaryArg
	)) {
		die("usage: node scripts/open-worktree.mjs --temporary <revision> [--dry-run] [--timeout <seconds>]");
	}
	if (temporary && dryRun) {
		const result = sh(
			"git",
			["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`],
			{ cwd: REPO },
		);
		if (result.status !== 0) die(`cannot resolve temporary revision ${JSON.stringify(revision)} to a commit`);
		console.log(`dry run: would create a unique detached temporary worktree at ${result.stdout.trim()}; nothing created or started`);
		return null;
	}

	const worktrees = listWorktrees();
	let owned;
	let launcherStarted = false;
	try {
		const selected = temporary
			? null
			: selector
				? resolveWorktree(worktrees, selector)
				: currentWorktree(worktrees);
		if (!dryRun && !close) {
			for (const retained of sweepAcceptanceWorktrees(REPO, selected?.path)) reportRetention(retained);
		}
		if (temporary) owned = createAcceptanceWorktree(REPO, revision);
		const wt = owned ? { path: owned.path, branch: null } : selected;
		const id = owned?.id ?? acceptanceId(wt.path);
		const slug = slugOf(wt, worktrees.indexOf(wt), id);
		const stateDir = path.join(owned || id ? worktrees[0].path : REPO, ".cache", "dev-worktree");
		const file = statePath(stateDir, slug);
		const state = readState(file);
		const port = allocatePort(slug, state?.port);
		const dataDir = dataDirFor(slug);
		const log = path.join(stateDir, `${slug}.log`);

		if (close) {
			// Prefer the recorded launcher; fall back to the dev binary for hand-started runs.
			const recorded = state?.pid && pidAlive(state.pid) ? state.pid : null;
			const target = recorded ?? devPidFor(wt.path, dataDir);
			if (!target) {
				console.log(`no running instance for ${slug}`);
				fs.rmSync(file, { force: true });
				return null;
			}
			try {
				process.kill(-target, "SIGTERM");
			} catch {
				try {
					process.kill(target, "SIGTERM");
				} catch {
					/* already gone */
				}
			}
			fs.rmSync(file, { force: true });
			console.log(`stopped ${slug} (pid ${target}, port ${state?.port ?? port})`);
			return null;
		}

		const runningPid = devPidFor(wt.path, dataDir);
		if (runningPid) {
			if (owned) die(`a dev process is already using ${wt.path}`);
			const note = await ensureFrontend(wt, state, port, dataDir, log, runningPid);
			report({ wt, port, dataDir, pid: runningPid, log, title: windowTitle(runningPid), note });
			return null;
		}
		if (dryRun) {
			report({
				wt,
				port,
				dataDir,
				pid: null,
				log,
				title: null,
				note: portListening(port)
					? `port ${port} held by pid ${listenerPid(port)} — a real call would refuse`
					: "dry run: nothing started",
			});
			return null;
		}

		const holder = listenerPid(port);
		if (holder) {
			die(`port ${port} is held by pid ${holder} (cwd ${cwdOf(holder) ?? "?"}), not a dev instance of ${wt.path}; pick another worktree or free the port`);
		}

		if (!owned) {
			// Git lists its primary checkout first, including from linked worktrees.
			try {
				inheritWorktreeRoles(worktrees[0].path, wt.path);
			} catch (error) {
				die(`role inheritance failed: ${error.message}`);
			}
		}

		if (!fs.existsSync(path.join(wt.path, "node_modules"))) {
			console.log(`installing frontend deps in ${wt.path} …`);
			if (owned) beginAcceptanceLaunch(REPO, owned);
			const args = owned ? ["install", "--frozen-lockfile"] : ["install"];
			const install = sh("pnpm", args, { cwd: wt.path, stdio: "inherit" });
			if (install.status !== 0) die(`pnpm install failed${install.error ? `: ${install.error.message}` : ""}`);
		}

		fs.mkdirSync(stateDir, { recursive: true });
		const logFd = fs.openSync(log, "w");
		const env = { ...process.env, VITE_PORT: String(port), OMPWS_DATA_DIR: dataDir };
		const devUrl = JSON.stringify({ build: { devUrl: `http://localhost:${port}` } });
		const args = ["tauri", "dev", "-c", devUrl];
		if (owned) args.push("--no-watch");
		let child;
		try {
			if (owned) beginAcceptanceLaunch(REPO, owned);
			child = spawn("pnpm", args, {
				cwd: wt.path,
				env,
				detached: true,
				stdio: ["ignore", logFd, logFd],
			});
			// A failed spawn leaves pid unset and emits an asynchronous error.
			launcherStarted = child.pid != null;
			await once(child, "spawn");
			if (owned) {
				try {
					armAcceptanceCleanup(REPO, owned, child.pid);
				} catch (error) {
					reportRetention({ path: owned.path, reason: error.message });
					die(`could not arm cleanup for launcher pid ${child.pid} — see ${log}`);
				}
			}
		} finally {
			child?.unref();
			fs.closeSync(logFd);
		}
		fs.writeFileSync(
			file,
			JSON.stringify(
				{
					path: wt.path,
					branch: wt.branch,
					port,
					dataDir,
					pid: child.pid,
					log,
					startedAt: new Date().toISOString(),
				},
				null,
				2,
			),
		);
		return { wt, port, dataDir, log, child };
	} catch (error) {
		if (owned && !launcherStarted) {
			try {
				const retained = abandonAcceptanceWorktree(REPO, owned);
				if (retained) reportRetention(retained);
			} catch (cleanupError) {
				reportRetention({ path: owned.path, reason: cleanupError.message });
			}
		}
		throw error;
	}
}

const prepared = await prepareLaunch().catch((error) => {
	console.error(`error: ${error.message}`);
	process.exit(1);
});
if (!prepared) process.exit(0);
const { wt, port, dataDir, log, child } = prepared;

console.log(`starting dev instance for ${path.basename(wt.path)} on port ${port} …`);
const deadline = Date.now() + timeoutSec * 1000;
while (Date.now() < deadline) {
	const text = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
	const failed = /error\[E\d+\]|error: could not compile/.test(text);
	if (failed) {
		console.error(`build failed — see ${log}`);
		process.exit(1);
	}
	const binPid = devPidFor(wt.path, dataDir);
	if (binPid && portListening(port)) {
		// The webview window trails the process by a moment; wait for it so the
		// report proves a window exists instead of "not detected".
		let title = null;
		for (let i = 0; i < 20 && !title; i++) {
			await new Promise((r) => setTimeout(r, 500));
			title = windowTitle(binPid);
		}
		if (!title || !pidAlive(binPid) || !await viteReady(port)) {
			await new Promise((resolve) => setTimeout(resolve, 500));
			continue;
		}
		report({
			wt,
			port,
			dataDir,
			pid: binPid,
			log,
			title,
			note: `launcher pid ${child.pid}; first build can take minutes, later runs are seconds`,
		});
		process.exit(0);
	}
	if (!pidAlive(child.pid)) {
		console.error(`dev process exited early — see ${log}`);
		process.exit(1);
	}
	await new Promise((r) => setTimeout(r, 1000));
}
console.error(`error: timed out after ${timeoutSec}s waiting for the window — see ${log}`);
process.exit(1);
