import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const MODULE = fileURLToPath(import.meta.url);
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
// pnpm/Vite deps and cache, Cargo target, and Vecway's embedded mobile Vite bundle.
// Deliberately not .cache, .omp, logs, desktop dist, or acceptance evidence.
const GENERATED = new Set(["node_modules", "src-tauri/target", "src-tauri/mobile-dist"]);

function run(command, args, options) {
	const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...options });
	if (result.error) throw result.error;
	return result;
}

function commandError(command, result) {
	return new Error(`${command}: ${result.stderr.trim() || result.signal || `exit ${result.status}`}`);
}

function git(cwd, ...args) {
	// Hooks may launch arbitrary work. Inherited Git path/index overrides must not
	// steer either the checks or the eventual remove at another checkout.
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	env.GIT_OPTIONAL_LOCKS = "0";
	const out = run("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
		"-c", "core.untrackedCache=false", "-c", "core.ignoreStat=false", "-c", "core.fileMode=true", ...args], { cwd, env });
	if (out.status !== 0) throw commandError(`git ${args[0]}`, out);
	return out.stdout;
}

function commonDir(repo) {
	return fs.realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").slice(0, -1));
}

function lstat(file) {
	return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function fingerprint(stat) {
	return stat && `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function requirePrivateDir(dir, stat) {
	if (!stat?.isDirectory() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n)) {
		throw new Error(`ownership directory is not private: ${dir}`);
	}
}

function recordDir(common, id) {
	return path.join(common, "vecway-acceptance", id);
}

function locate(common, id) {
	if (typeof id !== "string" || !ID.test(id)) throw new Error("invalid acceptance worktree id");
	const dir = recordDir(common, id);
	const checkout = path.join(dir, "checkout");
	return { common, id, dir, checkout, file: path.join(dir, "ownership.json") };
}

function save(where, record) {
	const temp = path.join(where.dir, `.ownership-${randomUUID()}`);
	fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
	fs.renameSync(temp, where.file);
}

function validProcess(identity, allowExited = false) {
	return identity && Number.isSafeInteger(identity.pid) && identity.pid > 1 &&
		Number.isSafeInteger(identity.group) && identity.group > 1 &&
		((typeof identity.started === "string" && identity.started.length > 0) || (allowExited && identity.started === null));
}

function load(where) {
	requirePrivateDir(path.dirname(where.dir), lstat(path.dirname(where.dir)));
	requirePrivateDir(where.dir, lstat(where.dir));
	if (!lstat(where.file)?.isFile()) throw new Error("ownership record is missing or not a regular file");
	const record = JSON.parse(fs.readFileSync(where.file, "utf8"));
	if (record.version !== 1 || record.id !== where.id || record.path !== where.checkout ||
		record.host !== os.hostname() || !OID.test(record.head) || !validProcess(record.creator) ||
		typeof record.checkoutIdentity !== "string" ||
		!(["creating", "ready", "starting", "armed"].includes(record.phase)) ||
		typeof record.generated !== "boolean" ||
		(record.phase === "armed" && (!validProcess(record.launcher, true) || record.launcher.pid !== record.launcher.group))) {
		throw new Error("ownership record is invalid or belongs to a different host");
	}
	return record;
}

function probe(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error.code === "ESRCH") return false;
		if (error.code === "EPERM") return true;
		throw error;
	}
}

function processIdentity(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("invalid launcher PID");
	const out = run("ps", ["-p", String(pid), "-o", "pgid=", "-o", "stat=", "-o", "lstart="], {
		env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
	});
	if (out.status === 1 && !out.stdout.trim() && !out.stderr.trim() && !probe(pid)) return null;
	if (out.status !== 0) throw commandError(`ps for PID ${pid}`, out);
	const match = out.stdout.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
	if (!match) throw new Error(`cannot identify PID ${pid}`);
	if (match[2].startsWith("Z")) return null;
	return { pid, group: Number(match[1]), started: match[3] };
}

function sameProcess(expected, actual) {
	return actual && actual.pid === expected.pid && actual.group === expected.group && actual.started === expected.started;
}

function activeReason(record, allowCreator) {
	if (!allowCreator && sameProcess(record.creator, processIdentity(record.creator.pid))) {
		return `creator PID ${record.creator.pid} is active`;
	}
	if (record.phase === "starting" && !allowCreator) return "launch was interrupted before the launcher identity was recorded";
	if (record.launcher) {
		if (record.launcher.started !== null && sameProcess(record.launcher, processIdentity(record.launcher.pid))) {
			return `launcher PID ${record.launcher.pid} is active`;
		}
		if (probe(-record.launcher.group)) return `launcher process group ${record.launcher.group} is still active`;
	}
	return null;
}

function inside(root, candidate) {
	return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function checkoutProcess(checkout) {
	// Include cwd, executable mappings, and open files, not just the original
	// launcher group: a process can detach or someone can open their own shell.
	const out = run("lsof", ["-nP", "-a", "-u", String(process.getuid()), "-F0pn"], { timeout: 15_000 });
	if (out.status !== 0 || out.stderr.trim()) throw commandError("lsof process inspection is inconclusive", out);
	let pid;
	for (const field of out.stdout.split("\0")) {
		const item = field.startsWith("\n") ? field.slice(1) : field;
		if (item[0] === "p") pid = item.slice(1);
		if (item[0] === "n" && inside(checkout, item.slice(1))) return pid;
	}
	return null;
}

function registration(where) {
	const entries = git(where.common, "--git-dir=.", "worktree", "list", "--porcelain", "-z");
	return entries.split("\0\0").map((entry) => entry.split("\0")).find(([first]) => first === `worktree ${where.checkout}`);
}

function verifyCheckout(where, record) {
	const stat = lstat(where.checkout);
	if (!stat) throw new Error("original checkout is missing");
	if (!stat.isDirectory() || fingerprint(stat) !== record.checkoutIdentity) throw new Error("original checkout was replaced");
	const entry = registration(where);
	if (!entry) throw new Error("original Git worktree registration is missing");
	if (entry.some((field) => /^(?:locked|prunable)(?: |$)/.test(field))) throw new Error("Git worktree is locked or marked prunable");
	if (!entry.includes("detached")) throw new Error("checkout is no longer detached (branch changed)");
	if (!entry.includes(`HEAD ${record.head}`)) throw new Error("checkout HEAD changed");
	const link = lstat(path.join(where.checkout, ".git"));
	if (!link?.isFile() || `${fingerprint(link)}:${link.mtimeNs}` !== record.linkIdentity) {
		throw new Error("checkout Git link changed or was replaced");
	}
	const admin = git(where.checkout, "rev-parse", "--absolute-git-dir").slice(0, -1);
	const adminStat = lstat(admin);
	if (admin !== record.admin || path.dirname(admin) !== path.join(where.common, "worktrees") ||
		!adminStat?.isDirectory() || fingerprint(adminStat) !== record.adminIdentity ||
		commonDir(where.checkout) !== where.common) throw new Error("checkout Git administration changed");
	return stat.dev;
}

function cleanReason(checkout, record, device) {
	const status = git(checkout, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none");
	const generated = new Set();
	for (const entry of status.split("\0")) {
		if (!entry) continue;
		const name = entry.slice(3).replace(/\/$/, "");
		if (entry.startsWith("!! ") && record.generated && GENERATED.has(name)) {
			const stat = lstat(path.join(checkout, name));
			if (!stat?.isDirectory() || stat.dev !== device) return `unexpected generated path type: ${JSON.stringify(name)}`;
			generated.add(name);
			continue;
		}
		const kind = entry.startsWith("!! ") ? "ignored data" : entry.startsWith("?? ") ? "untracked data" : "tracked or staged changes";
		return `${kind}: ${JSON.stringify(name)}`;
	}
	const files = new Set();
	const dirs = new Set();
	for (const item of git(checkout, "ls-files", "-v", "-z").split("\0")) {
		if (!item) continue;
		const name = item.slice(2);
		if (!item.startsWith("H ")) return `index hides or does not normally track ${JSON.stringify(name)}`;
		files.add(name);
		for (let dir = path.posix.dirname(name); dir !== "." && !dirs.has(dir); dir = path.posix.dirname(dir)) dirs.add(dir);
	}
	// Git status omits empty directories. Inspect the tree outside the exact
	// generated roots so empty/ignored entries and unusual file types survive.
	const pending = [""];
	while (pending.length) {
		const dir = pending.pop();
		for (const entry of fs.readdirSync(path.join(checkout, dir), { withFileTypes: true })) {
			const name = dir ? `${dir}/${entry.name}` : entry.name;
			if (entry.name.includes("\ufffd")) return `cannot verify checkout path encoding: ${JSON.stringify(name)}`;
			if (name === ".git" || generated.has(name)) continue;
			if (entry.isDirectory() && dirs.has(name)) {
				if (lstat(path.join(checkout, name))?.dev !== device) return `unexpected filesystem at ${JSON.stringify(name)}`;
				pending.push(name);
			} else if (!(files.has(name) && (entry.isFile() || entry.isSymbolicLink()))) {
				return `unexpected checkout data: ${JSON.stringify(name)}`;
			}
		}
	}
	return null;
}

function remove(where, protectedPaths, abandon = false) {
	const finding = (reason) => ({ path: where.checkout, reason });
	const lock = path.join(where.dir, "cleanup.lock");
	try {
		if (!lstat(where.dir)) return null; // another reaper completed
		const record = load(where);
		if (protectedPaths.some((candidate) => inside(where.checkout, candidate))) return finding("checkout is selected for the current launch or contains its working directory");
		if (abandon && (!sameProcess(record.creator, processIdentity(process.pid)) || record.phase === "armed")) {
			return finding("only the creator can abandon a checkout before the launcher is armed");
		}
		const active = activeReason(record, abandon);
		if (active) return finding(active);
		try {
			fs.mkdirSync(lock, { mode: 0o700 });
		} catch (error) {
			if (error.code === "EEXIST") return finding("another cleanup is running or was interrupted");
			if (error.code === "ENOENT" && !lstat(where.dir)) return null;
			throw error;
		}
		try {
			if (lstat(where.file)) {
				if (lstat(where.checkout) || registration(where)) {
					if (record.phase === "creating") return finding("checkout creation was interrupted before ownership could be verified");
					const device = verifyCheckout(where, record);
					const dirty = cleanReason(where.checkout, record, device);
					if (dirty) return finding(dirty);
					verifyCheckout(where, record);
					const processPid = checkoutProcess(where.checkout);
					if (processPid) return finding(`PID ${processPid} is using the checkout`);
					const stillActive = activeReason(record, abandon);
					if (stillActive) return finding(stillActive);
					// No --force or prune. Git independently refuses tracked and untracked changes.
					git(where.common, "--git-dir=.", "worktree", "remove", "--", where.checkout);
				}
				// If the path and registration are gone, only retire our record. Do
				// not search for a moved checkout.
				fs.unlinkSync(where.file);
			}
		} finally {
			fs.rmdirSync(lock);
		}
		try { fs.rmdirSync(where.dir); } catch (error) {
			if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
		}
		return null;
	} catch (error) {
		return finding(error.message);
	}
}

function callerPaths(repo, selected) {
	return [repo, process.cwd(), ...(selected == null ? [] : [selected])].map((dir) => fs.realpathSync(dir));
}

function ownedRecord(repo, owned) {
	const where = locate(commonDir(repo), owned.id);
	if (owned.path !== where.checkout) throw new Error("owned checkout path does not match its record");
	return where;
}

export function createAcceptanceWorktree(repo, revision) {
	const head = git(repo, "rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`).trim();
	if (!OID.test(head)) throw new Error("acceptance revision did not resolve to a commit");
	const common = commonDir(repo);
	const creator = processIdentity(process.pid);
	if (!creator) throw new Error("could not identify the acceptance worktree creator");
	const where = locate(common, randomUUID());
	const base = path.dirname(where.dir);
	try { fs.mkdirSync(base, { mode: 0o700 }); } catch (error) {
		if (error.code !== "EEXIST") throw error;
	}
	requirePrivateDir(base, lstat(base));
	fs.mkdirSync(where.dir, { mode: 0o700 });
	fs.mkdirSync(where.checkout, { mode: 0o700 });
	const record = { version: 1, id: where.id, path: where.checkout, head, host: os.hostname(), creator,
		checkoutIdentity: fingerprint(lstat(where.checkout)), phase: "creating", generated: false };
	save(where, record);
	try {
		git(common, "--git-dir=.", "worktree", "add", "--detach", "--", where.checkout, head);
		record.admin = git(where.checkout, "rev-parse", "--absolute-git-dir").slice(0, -1);
		record.adminIdentity = fingerprint(lstat(record.admin));
		const link = lstat(path.join(where.checkout, ".git"));
		record.linkIdentity = `${fingerprint(link)}:${link?.mtimeNs}`;
		verifyCheckout(where, record);
		record.phase = "ready";
		save(where, record);
	} catch (error) {
		throw new Error(`acceptance checkout creation failed at ${where.checkout}: ${error.message}`);
	}
	return { path: where.checkout, id: where.id, head };
}

// A persisted pre-spawn marker covers SIGKILL between spawning and recording
// the detached launcher. With no recorded identity, recovery cannot assume it
// is idle. Only the creator can confirm a failed spawn and abandon this phase.
export function beginAcceptanceLaunch(repo, owned) {
	const where = ownedRecord(repo, owned);
	const record = load(where);
	if (!sameProcess(record.creator, processIdentity(process.pid)) || !["ready", "starting"].includes(record.phase)) {
		throw new Error("only the creator can reserve an unarmed checkout for launch");
	}
	if (record.phase === "ready") {
			verifyCheckout(where, record);
			for (const name of GENERATED) {
				if (lstat(path.join(where.checkout, name))) throw new Error(`generated path already exists: ${name}`);
			}
			save(where, { ...record, phase: "starting", generated: true });
	}
}

export function armAcceptanceCleanup(repo, owned, launcherPid) {
	const where = ownedRecord(repo, owned);
	const record = load(where);
	if (!sameProcess(record.creator, processIdentity(process.pid)) || !["ready", "starting"].includes(record.phase)) {
		throw new Error("only the creator can arm cleanup for an unarmed checkout");
	}
	const current = processIdentity(launcherPid);
	if (current && current.group !== launcherPid) throw new Error(`cannot verify detached launcher PID ${launcherPid}`);
	// This PID came from a successful detached spawn, so its process group
	// may outlive the leader. A confirmed exit is not an inspection failure.
	const launcher = current ?? { pid: launcherPid, group: launcherPid, started: null };
	save(where, { ...record, phase: "armed", launcher });
	const supervisor = spawn(process.execPath, [MODULE, "--supervise", where.common, where.id], {
		cwd: where.common, detached: true, stdio: "ignore",
	});
	supervisor.on("error", () => {
		// Arming was persisted first; the next normal launch can still reap it.
	});
	supervisor.unref();
	if (!supervisor.pid) throw new Error("could not start cleanup supervisor; recovery record preserved");
}

export function abandonAcceptanceWorktree(repo, owned) {
	return remove(ownedRecord(repo, owned), callerPaths(repo), true);
}

export function finishAcceptanceCleanup(repo, owned) {
	return remove(ownedRecord(repo, owned), callerPaths(repo));
}

export function sweepAcceptanceWorktrees(repo, selected) {
	const common = commonDir(repo);
	const base = path.join(common, "vecway-acceptance");
	const stat = lstat(base);
	if (!stat) return [];
	try { requirePrivateDir(base, stat); } catch (error) { return [{ path: base, reason: error.message }]; }
	const protectedPaths = callerPaths(repo, selected);
	const findings = [];
	for (const id of fs.readdirSync(base)) {
		if (!ID.test(id)) continue;
		const finding = remove(locate(common, id), protectedPaths);
		if (finding) findings.push(finding);
	}
	return findings;
}

async function supervise(common, id) {
	const where = locate(common, id);
	for (;;) {
		if (!lstat(where.file)) return;
		const record = load(where);
		if (record.phase !== "armed") return;
		if (!activeReason(record, false)) break;
		await delay(1_000);
	}
	// A later normal launch reports any retained checkout using fresh checks.
	remove(where, []);
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE && process.argv[2] === "--supervise") {
	try { await supervise(process.argv[3], process.argv[4]); } catch (error) {
		console.error(`acceptance cleanup supervisor: ${error.message}`);
		process.exitCode = 1;
	}
}
