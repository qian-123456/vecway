import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, link, lstat, mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import { constants as osConstants, homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const USAGE = "Usage: node scripts/record-acceptance.mjs --window-id w-... --pid <pid> --output <absolute-new-path.mp4> -- <scenario command> [args...]";
const SAMPLE_MS = 200;
const SCENARIO_MS = 5 * 60_000;
const FINAL_HOLD_MS = 500;
const MAX_SOURCE_BYTES = 512 * 1024 ** 2;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const exec = promisify(execFile);

function parseArgs(args) {
	const separator = args.indexOf("--");
	if (separator !== 6 || !args[separator + 1]) throw new Error(USAGE);
	const options = new Map();
	for (let i = 0; i < separator; i += 2) options.set(args[i], args[i + 1]);
	const windowId = options.get("--window-id");
	const pidText = options.get("--pid") ?? "";
	const pid = Number(pidText);
	const output = options.get("--output");
	if (!/^w-[A-Za-z0-9_-]+$/.test(windowId ?? "") || !/^[1-9]\d*$/.test(pidText) || pid > 0x7fffffff ||
		!output || !path.isAbsolute(output) || path.extname(output).toLowerCase() !== ".mp4") {
		throw new Error(USAGE);
	}
	return { windowId, pid, output, scenario: args.slice(separator + 1) };
}

async function executable(name, fallback) {
	const candidates = (process.env.PATH ?? "").split(path.delimiter).map((dir) => path.resolve(dir, name));
	if (fallback) candidates.push(fallback);
	for (const candidate of candidates) {
		try {
			if (!(await stat(candidate)).isFile()) continue;
			await access(candidate, constants.X_OK);
			return candidate;
		} catch (error) {
			if (!["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes(error.code)) throw error;
		}
	}
	throw new Error(`${name} is not available`);
}

async function desktopCommand(executablePath, ...args) {
	let result;
	let detail;
	try {
		result = JSON.parse((await exec(executablePath, args, { timeout: 10_000, killSignal: "SIGKILL" })).stdout);
	} catch (error) {
		try { result = JSON.parse(error.stdout); } catch { /* No structured error. */ }
		detail = error.killed ? "command timed out or exceeded its output limit" :
			error.stderr?.trim() || (error.code == null ? "invalid JSON response" : `exit ${error.code}`);
	}
	if (detail || !result || typeof result !== "object" || result.ok === false) {
		const reported = result?.error;
		throw new Error(`agent-desktop ${args[0]}: ${[reported?.code, reported?.message].filter(Boolean).join(": ") || detail || "invalid response"}`);
	}
	return result.data;
}

async function requireWindow(desktop, windowId, pid, owner) {
	const filter = owner ? ["--app", owner.app_name] : [];
	const windows = await desktopCommand(desktop, "list-windows", ...filter);
	if (!Array.isArray(windows)) throw new Error("agent-desktop list-windows returned no window inventory");
	const [match, duplicate] = windows.filter((window) => window?.id === windowId);
	if (!match || duplicate || match.pid !== pid || !match.app_name ||
		(owner && (match.app_name !== owner.app_name || match.process_instance !== owner.process_instance))) {
		throw new Error(`cannot verify window ${windowId} for PID ${pid} (closed, unavailable, or owner changed)`);
	}
	return match;
}

async function pngInfo(file) {
	const info = await lstat(file);
	if (!info.isFile() || info.size < 33) throw new Error("agent-desktop did not produce a PNG frame");
	if (info.size > 32 * 1024 ** 2) throw new Error("PNG frame exceeded the 32 MiB limit");
	const fileHandle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	const header = Buffer.alloc(24);
	try {
		await fileHandle.read(header, 0, header.length, 0);
	} finally {
		await fileHandle.close();
	}
	const width = header.readUInt32BE(16);
	const height = header.readUInt32BE(20);
	if (!header.subarray(0, 16).equals(PNG_HEADER) || width < 2 || height < 2 ||
		width > 8192 || height > 8192 || width * height > 40_000_000) {
		throw new Error("agent-desktop produced an invalid or oversized PNG frame");
	}
	return { width, height, bytes: info.size };
}

function startScenario([command, ...args], interruption) {
	const child = spawn(command, args, { stdio: "inherit" });
	const finished = new AbortController();
	let failure;
	let stopReason;
	let killTimer;
	const stop = (reason) => {
		if (stopReason || child.exitCode !== null || child.signalCode !== null) return;
		stopReason = reason;
		if (child.kill("SIGTERM")) killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
	};
	const interrupt = () => stop(interruption.reason);
	const deadline = setTimeout(() => stop({ code: 124, message: "scenario exceeded the 5-minute limit" }), SCENARIO_MS);
	interruption.addEventListener("abort", interrupt, { once: true });
	const result = new Promise((resolve) => {
		child.on("error", (error) => { failure = error; });
		child.once("close", (code, signal) => {
			clearTimeout(deadline);
			clearTimeout(killTimer);
			interruption.removeEventListener("abort", interrupt);
			const reason = stopReason ?? (failure ? {
				code: failure.code === "ENOENT" ? 127 : failure.code === "EACCES" ? 126 : 1,
				message: `scenario command: ${failure.message}`,
			} : code === 0 ? { code } : {
				code: code ?? 128 + osConstants.signals[signal],
				message: signal ? `scenario stopped by ${signal}` : `scenario exited with status ${code}`,
			});
			resolve({ ...reason, at: performance.now() });
			finished.abort();
		});
	});
	return { result, finished: finished.signal };
}

async function encode(ffmpeg, dir, frames, holdMs) {
	const manifest = ["ffconcat version 1.0"];
	const entry = (name) => manifest.push(`file ${name}`, "option framerate 100");
	for (const [i, frame] of frames.entries()) {
		entry(frame.name);
		const next = frames[i + 1];
		manifest.push(`duration ${(Math.max(10, next ? next.at - frame.at : holdMs) / 1_000).toFixed(3)}`);
	}
	// The concat demuxer needs the last image again to honor its duration.
	entry(frames.at(-1).name);
	await writeFile(path.join(dir, "frames.ffconcat"), manifest.join("\n") + "\n", { mode: 0o600 });
	const first = frames[0];
	const ratio = Math.min(1, 1920 / first.width, 1080 / first.height);
	const width = Math.ceil(first.width * ratio / 2) * 2;
	const height = Math.ceil(first.height * ratio / 2) * 2;
	const scale = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
	const filter = `${scale},pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
	try {
		await exec(ffmpeg, [
			"-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-xerror",
			"-f", "concat", "-safe", "0", "-i", "frames.ffconcat",
			"-map", "0:v:0", "-an", "-vf", filter, "-c:v", "libx264", "-pix_fmt", "yuv420p",
			"-preset", "fast", "-fps_mode", "vfr", "-enc_time_base", "1:100", "-movflags", "+faststart", "video.mp4",
		], { cwd: dir, timeout: 180_000, killSignal: "SIGKILL" });
	} catch (error) {
		throw new Error(`ffmpeg encoding failed: ${error.stderr?.trim() || (error.killed ? "timed out or exceeded its output limit" : error.message)}`);
	}
	return path.join(dir, "video.mp4");
}

async function record({ windowId, pid, output, scenario }, interruption) {
	// Put scratch on the destination filesystem so a hard link can publish the
	// finished video atomically, without overwriting even a racing creator.
	const parent = await realpath(path.dirname(output));
	const destination = path.join(parent, path.basename(output));
	try {
		await lstat(destination);
		throw new Error(`output already exists: ${output}`);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const desktop = await executable("agent-desktop", path.join(homedir(), ".npm-global/bin/agent-desktop"));
	const ffmpeg = await executable("ffmpeg");
	const permissions = await desktopCommand(desktop, "permissions");
	if (permissions?.screen_recording?.state !== "granted") {
		throw new Error("agent-desktop Screen Recording permission is not granted");
	}
	const owner = await requireWindow(desktop, windowId, pid);
	const dir = await mkdtemp(path.join(parent, ".record-acceptance-"));
	try {
		const frames = [];
		let bytes = 0;
		const capture = async () => {
			await requireWindow(desktop, windowId, pid, owner);
			const name = `frame-${frames.length}.png`;
			const file = path.join(dir, name);
			await desktopCommand(desktop, "screenshot", "--window-id", windowId, file);
			const at = performance.now();
			// Discard this frame if the window disappeared or was reassigned while
			// the CLI was capturing it. There is no fallback to an app or display.
			await requireWindow(desktop, windowId, pid, owner);
			const info = await pngInfo(file);
			if (bytes + info.bytes > MAX_SOURCE_BYTES) throw new Error("recording reached the 512 MiB source-frame limit");
			bytes += info.bytes;
			frames.push({ name, at, ...info });
		};

		await capture();
		interruption.throwIfAborted();
		const running = startScenario(scenario, interruption);
		let captureError;
		try {
			let nextAt = performance.now() + SAMPLE_MS;
			while (!running.finished.aborted) {
				await delay(Math.max(0, nextAt - performance.now()), undefined, { signal: running.finished });
				if (running.finished.aborted || interruption.aborted) break;
				nextAt = performance.now() + SAMPLE_MS;
				await capture();
			}
		} catch (error) {
			if (error.name !== "AbortError") {
				captureError = error;
				console.error(`Partial recording: ${error.message}`);
			}
		}
		const result = await running.result;
		if (result.message) console.error(result.message);
		if (result.code === 0 && !captureError && !interruption.aborted) {
			try {
				await capture();
			} catch (error) {
				captureError = error;
				console.error(`Partial recording (final frame unavailable): ${error.message}`);
			}
		}

		try {
			const holdMs = captureError ? FINAL_HOLD_MS : Math.max(FINAL_HOLD_MS, result.at - frames.at(-1).at);
			const video = await encode(ffmpeg, dir, frames, holdMs);
			await chmod(video, 0o600);
			try {
				await link(video, destination);
			} catch (error) {
				if (error.code === "EEXIST") throw new Error(`output already exists: ${output}`);
				throw error;
			}
			const partial = captureError || result.code || interruption.aborted;
			console.log(`${partial ? "Partial recording" : "Recording"} (${frames.length} sampled frames; not continuous video): ${output}`);
		} catch (error) {
			console.error(`No recording published: ${error.message}`);
			return result.code || interruption.reason?.code || 1;
		}
		return result.code || interruption.reason?.code || (captureError ? 1 : 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

if (process.argv.length === 3 && process.argv[2] === "--help") {
	console.log(USAGE);
} else {
	const interruption = new AbortController();
	const interrupt = (signal) => interruption.abort({ code: 128 + osConstants.signals[signal], message: `interrupted by ${signal}` });
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	try {
		process.exitCode = await record(parseArgs(process.argv.slice(2)), interruption.signal);
	} catch (error) {
		console.error(`record-acceptance: ${error.message}`);
		process.exitCode = interruption.signal.reason?.code || 1;
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
	}
}
