import { invoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import type {
	DiagnosticAck, DiagnosticCode, DiagnosticContext, FrontendDiagnosticInput,
	DiagnosticErrorKind, FrontendDiagnosticSource, ReadingChangeSource,
} from "./contracts";

export type ErrorSource = Extract<FrontendDiagnosticSource,
	"bootstrap" | "root_boundary" | "app_boundary" | "aside_boundary" |
	"window_error" | "unhandled_rejection" | "resource_error">;

const RPC_COMMANDS: Record<string, true> = {
	rpc_start: true, rpc_ensure_live: true, rpc_send: true, rpc_stop: true, rpc_restart: true,
};
const EVENTS: Record<string, true> = {
	"frontend.ipc_started": true, "frontend.ipc_finished": true, "frontend.error": true,
	"frontend.state_reconciled": true, "frontend.process_observed": true,
	"frontend.reading_changed": true,
	"frontend.reconnect_started": true, "frontend.reconnect_finished": true,
};
const READING_SOURCES: Record<ReadingChangeSource, true> = {
	restore: true, layout: true, history: true, follow: true, jump: true, stream: true, compaction: true,
};
const ERROR_KINDS: readonly DiagnosticErrorKind[] = [
	"TypeError", "ReferenceError", "RangeError", "SyntaxError", "URIError", "EvalError",
	"AggregateError", "DOMException", "AbortError", "ResizeObserverLoop", "ScriptError", "Error", "other",
];
const SOURCES: Record<string, true> = {
	...READING_SOURCES,
	bootstrap: true, root_boundary: true, app_boundary: true, aside_boundary: true, window_error: true,
	unhandled_rejection: true, resource_error: true, ipc: true, state_reconcile: true,
	process_observed: true, reconnect: true,
};
const CODES: Record<string, true> = {
	invalid_command: true, not_live: true, process_not_running: true, stdin_closed: true,
	command_timeout: true, response_channel_closed: true, upstream_rejected: true, spawn_failed: true,
	startup_timeout: true, protocol_invalid: true, io_permission_denied: true, io_not_found: true,
	io_other: true, cwd_missing: true, session_held: true, unexpected_error: true,
	git_stage_failed: true, git_commit_failed: true, image_decode_failed: true, image_encode_failed: true,
	js_error: true, promise_rejection: true, resource_load_error: true,
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMAND = /^[a-z][a-z0-9_]{0,63}$/;
const RUNTIME = Symbol.for("ompws.frontend-diagnostics.v1");
interface Runtime {
	enabled: boolean;
	generation: number;
	queue: FrontendDiagnosticInput[];
	dropped: number;
	inFlight: boolean;
	timer?: ReturnType<typeof setTimeout>;
	seen: WeakMap<object, number>;
	reading?: Map<ReadingChangeSource, { sessionId: string; following: boolean; up?: number; down?: number }>;
	dispose?: () => void;
	closed: boolean;
}
type RuntimeHost = { [RUNTIME]?: Runtime };

function runtime(): Runtime {
	// A Document owns its queue and listeners, including across module re-evaluation.
	const host = (typeof document === "undefined" ? globalThis : document) as RuntimeHost;
	return host[RUNTIME] ??= { enabled: false, generation: 0, queue: [], dropped: 0, inFlight: false, seen: new WeakMap(), closed: false };
}

function discardPending(state: Runtime): void {
	state.generation++;
	clearTimeout(state.timer);
	state.timer = undefined;
	state.queue.length = 0;
	state.dropped = 0;
	state.inFlight = false;
	state.seen = new WeakMap();
	state.reading = undefined;
}

/** The settings store supplies the persisted preference; unknown startup state stays quiet. */
export function setDiagnosticsEnabled(enabled: boolean): void {
	const state = runtime();
	state.enabled = enabled;
	if (!enabled) discardPending(state);
}

function positive(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

function sourceFile(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 256 || !/^[A-Za-z0-9_./@+-]+$/.test(value)) return;
	if (value.split("/").some((part) => !part || part === "." || part === "..")) return;
	if (value === "index.html" || /^src\/.+\.(?:[jt]sx?|[mc][jt]s)$/.test(value) || /^assets\/[\w.-]+\.m?js$/.test(value)) return value;
}

function modulePath(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 4096) return;
	// Match before URL normalization can hide traversal. Only local WebView/dev
	// origins and application-root paths are eligible.
	const path = value.split(/[?#]/, 1)[0];
	const origin = /^(?:(?:tauri|asset):\/\/localhost|https?:\/\/(?:tauri\.localhost|localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?)\//.exec(path);
	if (origin) return sourceFile(path.slice(origin[0].length) || "index.html");
	return sourceFile(path.startsWith("/") ? path.slice(1) : path);
}

function location(value: string): { sourceFile: string; sourceLine: number; sourceColumn: number } | undefined {
	const match = /^(.*):(\d+):(\d+)$/.exec(value);
	if (!match) return;
	const file = modulePath(match[1]);
	const line = Number(match[2]);
	const column = Number(match[3]);
	if (file && positive(line) && positive(column)) return { sourceFile: file, sourceLine: line, sourceColumn: column };
}

function safeFrames(stack: unknown, stackSyntax: boolean, message = "", name = "Error"): string | undefined {
	if (typeof stack !== "string") return;
	const frames: string[] = [];
	let bytes = 0;
	// Bound work as well as output, even for an adversarial Error.stack.
	for (const line of stack.slice(0, 32768).split("\n").slice(0, 128)) {
		let candidate = line;
		if (stackSyntax) {
			// A message can contain frame-shaped text, including complete multiline
			// Chromium/WebKit frames. Exclude it before interpreting stack syntax.
			const text = line.trim();
			if (!text || message.includes(text) || text === name || text.startsWith(`${name}:`)
				|| /^(?:[\w$.]*Error|Exception)(?::|$)/.test(text)) continue;
			const frame = /^\s*at (?:[^()]* \()?(.+?:\d+:\d+)\)?\s*$/.exec(line)
				?? /^(?:[^\s@:]+|global code|module code|eval code|async [^\s@:]+)?@(.+?:\d+:\d+)\s*$/.exec(line)
				?? /^((?:tauri:\/\/localhost|https?:\/\/tauri\.localhost)\/[^\s]+:\d+:\d+)\s*$/.exec(line);
			if (!frame) continue;
			candidate = frame[1];
		}
		const parsed = location(candidate);
		if (!parsed) continue;
		const frame = `${parsed.sourceFile}:${parsed.sourceLine}:${parsed.sourceColumn}`;
		if (bytes + frame.length + (frames.length ? 1 : 0) > 2048) break;
		frames.push(frame);
		bytes += frame.length + (frames.length > 1 ? 1 : 0);
		if (frames.length === 8) break;
	}
	return frames.length ? frames.join("\n") : undefined;
}

function safeContext(input: DiagnosticContext): DiagnosticContext {
	const result: DiagnosticContext = {};
	for (const key of ["operationId", "sessionId"] as const) {
		const value = input[key];
		if (typeof value === "string" && UUID.test(value)) result[key] = value;
	}
	if (typeof input.command === "string" && COMMAND.test(input.command)) result.command = input.command;
	if (input.code && CODES[input.code] === true) result.code = input.code;
	if (input.outcome && ["ok", "error", "reused", "resumed", "observed"].includes(input.outcome)) result.outcome = input.outcome;
	if (typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0 && input.durationMs <= 18446744073709551615) result.durationMs = input.durationMs;
	const file = sourceFile(input.sourceFile);
	if (file) {
		result.sourceFile = file;
		if (positive(input.sourceLine)) result.sourceLine = input.sourceLine;
		if (positive(input.sourceColumn)) result.sourceColumn = input.sourceColumn;
	}
	for (const key of ["alive", "streaming"] as const) {
		if (typeof input[key] === "boolean") result[key] = input[key];
	}
	if (typeof input.removedRows === "number" && Number.isInteger(input.removedRows) && input.removedRows >= 0 && input.removedRows <= 0xffffffff) result.removedRows = input.removedRows;
	if (typeof input.exitCode === "number" && Number.isInteger(input.exitCode) && input.exitCode >= -2147483648 && input.exitCode <= 2147483647) result.exitCode = input.exitCode;
	if (input.exitIntent && ["stop", "restart", "other"].includes(input.exitIntent)) result.exitIntent = input.exitIntent;
	return result;
}

function schedule(state: Runtime): void {
	if (!state.enabled || state.closed || state.inFlight || state.timer !== undefined || !state.queue.length) return;
	state.timer = setTimeout(() => {
		state.timer = undefined;
		flush(state);
	}, state.queue.length >= 20 ? 0 : 250);
}

function flush(state: Runtime): void {
	if (!state.enabled || state.closed || state.inFlight || !state.queue.length) return;
	clearTimeout(state.timer);
	state.timer = undefined;
	const events = state.queue.splice(0, 20);
	const reportedDrops = state.dropped;
	const generation = state.generation;
	state.inFlight = true;
	const finish = (acknowledged: boolean) => {
		if (!state.enabled || state.closed || state.generation !== generation) return;
		// Subtract only the snapshot: overflow may have added drops during this invoke.
		if (acknowledged) state.dropped = Math.max(0, state.dropped - reportedDrops);
		else state.dropped += events.length;
		state.inFlight = false;
		schedule(state);
	};
	try {
		void invoke<DiagnosticAck>("diagnostics_record", { events, droppedEvents: reportedDrops }).then(
			(ack) => finish(ack?.status === "accepted" || ack?.status === "disabled"),
			() => finish(false),
		).catch(() => { /* Reporting must never become an unhandled rejection. */ });
	} catch {
		finish(false);
	}
}

/** Copies only the approved scalar schema; arbitrary input properties never reach IPC. */
export function recordDiagnostic(input: FrontendDiagnosticInput): void {
	try {
		const state = runtime();
		if (!state.enabled || state.closed) return;
		if (EVENTS[input.event] !== true || SOURCES[input.source] !== true) return;
		if (typeof input.occurredAt !== "string" || input.occurredAt.length > 40 || !input.occurredAt.endsWith("Z") || !/^\d{4}-\d\d-\d\dT/.test(input.occurredAt) || !Number.isFinite(Date.parse(input.occurredAt))) return;
		const event: FrontendDiagnosticInput = {
			...safeContext(input), event: input.event, occurredAt: input.occurredAt, source: input.source,
		};
		if (input.event === "frontend.error" && input.errorKind && ERROR_KINDS.includes(input.errorKind)) {
			event.errorKind = input.errorKind;
		}
		if (input.event === "frontend.reading_changed") {
			if (READING_SOURCES[input.source as ReadingChangeSource] !== true || !event.sessionId
				|| !pixel(input.before) || !pixel(input.after) || typeof input.following !== "boolean") return;
			event.before = input.before;
			event.after = input.after;
			event.following = input.following;
			if (input.source === "history" && (input.windowChange === "prepend" ||
				input.windowChange === "top-trim" || input.windowChange === "full-read")) {
				event.windowChange = input.windowChange;
				if (typeof input.anchorKept === "boolean") event.anchorKept = input.anchorKept;
			}
		} else if (READING_SOURCES[input.source as ReadingChangeSource] === true) return;
		const frames = safeFrames(input.frames, false);
		if (frames) event.frames = frames;
		if (new TextEncoder().encode(JSON.stringify(event)).byteLength > 4096) { state.dropped++; return; }
		if (state.queue.length === 100) { state.queue.shift(); state.dropped++; }
		state.queue.push(event);
		if (state.queue.length >= 20) flush(state);
		else schedule(state);
	} catch { /* Diagnostics cannot alter a business operation. */ }
}

function pixel(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
}

/** Keep discrete reading corrections and reversals, not animation frames or sub-line drift. */
export function recordReadingChange(
	sessionId: string, source: ReadingChangeSource, before: number, after: number, following: boolean,
	shift?: Pick<FrontendDiagnosticInput, "windowChange" | "anchorKept" | "removedRows">,
): void {
	const state = runtime();
	if (!state.enabled || state.closed || !UUID.test(sessionId) || READING_SOURCES[source] !== true) return;
	const from = Math.round(before);
	const to = Math.round(after);
	if (!pixel(from) || !pixel(to) || (!shift && source !== "follow" && Math.abs(to - from) < 16)) return;
	const recent = state.reading ??= new Map();
	let last = recent.get(source);
	if (last?.sessionId !== sessionId || last.following !== following) {
		last = { sessionId, following };
		recent.set(source, last);
	}
	const at = performance.now();
	const direction = to < from ? "up" : "down";
	const previous = last[direction];
	if (!shift && previous !== undefined && at - previous < 1000) return;
	last[direction] = at;
	recordDiagnostic({ event: "frontend.reading_changed", occurredAt: new Date().toISOString(),
		sessionId, source, before: from, after: to, following,
		windowChange: shift?.windowChange, anchorKept: shift?.anchorKept, removedRows: shift?.removedRows });
}

function classify(command: string, error: unknown): DiagnosticCode {
	let message: unknown;
	try { message = typeof error === "string" ? error : error instanceof Error ? error.message : undefined; }
	catch { return "unexpected_error"; }
	if (typeof message !== "string") return "unexpected_error";
	if (message?.startsWith("CWD_MISSING:")) return "cwd_missing";
	if (message?.startsWith("SESSION_HELD:")) return "session_held";
	if (command === "git_commit") {
		if (message.startsWith("git add 失败: ")) return "git_stage_failed";
		if (message.startsWith("git commit 失败: ")) return "git_commit_failed";
		if (message === "提交信息不能为空") return "invalid_command";
	}
	if (command === "get_transcript" || command === "get_transcript_window" || command === "get_image_thumbnail") {
		if (message.startsWith("IO_NOT_FOUND:") || message.startsWith("session not found: ")) return "io_not_found";
		if (message.startsWith("IO_PERMISSION_DENIED:")) return "io_permission_denied";
		if (message.startsWith("IO_OTHER:")) return "io_other";
		if (message.startsWith("IMAGE_DECODE_FAILED:")) return "image_decode_failed";
		if (message.startsWith("IMAGE_ENCODE_FAILED:")) return "image_encode_failed";
	}
	switch (message) {
		case "command must be a JSON object": return "invalid_command";
		case "session is not live": case "session not live after restart": return "not_live";
		case "session process is not running": return "process_not_running";
		case "session stdin closed": return "stdin_closed";
		case "command timed out": return "command_timeout";
		case "response channel dropped": return "response_channel_closed";
		default: return "unexpected_error";
	}
}

function errorKind(name: unknown, message: unknown): DiagnosticErrorKind {
	if (message === "ResizeObserver loop limit exceeded" || message === "ResizeObserver loop completed with undelivered notifications.") return "ResizeObserverLoop";
	if (message === "Script error." || message === "Script error") return "ScriptError";
	if (typeof name === "string" && ERROR_KINDS.includes(name as DiagnosticErrorKind)) return name as DiagnosticErrorKind;
	// Some WebKit ErrorEvents carry only a message; never persist the match input.
	if (typeof message === "string") {
		const prefix = /^(?:Uncaught )?([A-Za-z]+Error):/.exec(message)?.[1];
		if (prefix && ERROR_KINDS.includes(prefix as DiagnosticErrorKind)) return prefix as DiagnosticErrorKind;
	}
	return "other";
}

function errorLocation(url: unknown, line: unknown, column: unknown): DiagnosticContext | undefined {
	const file = modulePath(url);
	if (!file) return;
	return { sourceFile: file, ...(positive(line) && { sourceLine: line }), ...(positive(column) && { sourceColumn: column }) };
}

export function captureDiagnosticError(source: ErrorSource, error: unknown, context: DiagnosticContext = {}): void {
	captureError(source, error, context);
}

function captureError(source: ErrorSource, error: unknown, context: DiagnosticContext, windowMessage?: string): void {
	try {
		const state = runtime();
		if (!state.enabled || state.closed) return;
		// Importing ensureLive here would pull the UI/store graph into the capture boundary.
		try {
			if (error instanceof Error && error.name === "ResumeCancelledError") return;
		} catch { /* A hostile name getter does not make an error unreportable. */ }
		if ((typeof error === "object" && error !== null) || typeof error === "function") {
			const last = state.seen.get(error);
			const now = performance.now();
			if (last !== undefined && now - last < 1000) return;
			state.seen.set(error, now);
		}
		const code = source === "resource_error" ? "resource_load_error"
			: source === "unhandled_rejection" ? "promise_rejection" : "js_error";
		let frames: string | undefined;
		let kind = errorKind(undefined, windowMessage);
		let fallback: DiagnosticContext | undefined;
		if (error instanceof Error || (source === "window_error" && typeof error === "object" && error !== null)) {
			// WebKit may supply a cross-realm error, sourceURL/line/column instead
			// of filename/lineno/colno, or an incomplete location with column 0.
			const detail = error as Error & { sourceURL?: unknown; line?: unknown; column?: unknown };
			try { kind = errorKind(detail.name, detail.message || windowMessage); } catch { /* hostile getter */ }
			try { frames = safeFrames(detail.stack, true, detail.message || windowMessage, detail.name); } catch { /* no usable stack */ }
			try { fallback = errorLocation(detail.sourceURL, detail.line, detail.column); } catch { /* no usable location */ }
		}
		const first = frames ? location(frames.split("\n", 1)[0]) : undefined;
		const safe = safeContext(context);
		const best = first ?? (fallback && (!safe.sourceFile || (fallback.sourceLine && !safe.sourceColumn)) ? fallback : undefined);
		if (best && best.sourceFile !== safe.sourceFile) {
			delete safe.sourceLine;
			delete safe.sourceColumn;
		}
		recordDiagnostic({ ...safe, ...best, event: "frontend.error", source, errorKind: kind,
			occurredAt: new Date().toISOString(), code, outcome: "error", ...(frames ? { frames } : {}) });
	} catch { /* Do not inspect/stringify arbitrary rejection objects. */ }
}

/** Preserves the original promise, arguments/options, fulfilled value and rejection identity. */
export const invokeWithDiagnostics: typeof invoke = <T>(command: string, args?: InvokeArgs, options?: InvokeOptions) => {
	const state = runtime();
	if (!state.enabled || state.closed) return invoke<T>(command, args, options);
	const generation = state.generation;
	let context: DiagnosticContext | undefined;
	let quietPoll = false;
	let correlated = false;
	let started = 0;
	let forwarded = args;
	try {
		// The diagnostic transport never diagnoses itself, even if called through this export.
		if (command !== "diagnostics_record") {
			const operationId = crypto.randomUUID();
			correlated = RPC_COMMANDS[command] === true;
			context = { operationId, command };
			started = performance.now();
			if (args && typeof args === "object" && !(args instanceof ArrayBuffer) && !ArrayBuffer.isView(args)) {
				const object = args as Record<string, unknown>;
				if (typeof object.sessionId === "string" && UUID.test(object.sessionId)) context.sessionId = object.sessionId;
				if (command === "rpc_send") {
					const type = (object.command as { type?: unknown } | null)?.type;
					quietPoll = type === "get_state" || type === "get_subagents";
				}
				if (correlated) forwarded = { ...object, diagnosticOperationId: operationId };
			} else if (correlated && args === undefined) forwarded = { diagnosticOperationId: operationId };
			if (correlated && !quietPoll) recordDiagnostic({ ...context, event: "frontend.ipc_started", source: "ipc", occurredAt: new Date().toISOString() });
		}
	} catch { /* Metadata failure must still invoke the original business command. */ }
	const finish = (failed: boolean, error?: unknown) => {
		try {
			if (!state.enabled || state.closed || state.generation !== generation) return;
			if (!context || (error instanceof Error && error.name === "ResumeCancelledError")) return;
			const durationMs = Math.max(0, performance.now() - started);
			if (failed || (correlated && !quietPoll) || durationMs >= 2000) {
				recordDiagnostic({ ...context, event: "frontend.ipc_finished", source: "ipc", occurredAt: new Date().toISOString(),
					durationMs, outcome: failed ? "error" : "ok", ...(failed ? { code: classify(command, error) } : {}) });
			}
		} catch { /* Preserve the original result, even for hostile Error getters. */ }
	};
	let result: Promise<T>;
	try {
		result = invoke<T>(command, forwarded, options);
	} catch (error) {
		finish(true, error);
		throw error;
	}
	try {
		void result.then(() => finish(false), (error: unknown) => finish(true, error)).catch(() => {});
	} catch { /* A failed observer must not replace the original promise. */ }
	return result;
};

export function installGlobalDiagnostics(): () => void {
	try {
		const state = runtime();
		if (state.dispose) return state.dispose;
		if (typeof window === "undefined") return () => {};
		state.closed = false;
		const target = window;
		const captureOptions = { capture: true };
		const onError = (event: Event) => {
			if (!state.enabled || state.closed) return;
			if (event.target && event.target !== target) {
				// Resource URLs/element attributes can contain credentials; inspect neither.
				captureDiagnosticError("resource_error", event);
				return;
			}
			const error = event as ErrorEvent;
			let context: DiagnosticContext = {};
			try {
				context = errorLocation(error.filename, error.lineno, error.colno) ?? {};
			} catch { /* Untrusted source location. */ }
			captureError("window_error", error.error ?? event, context, error.message);
		};
		const onRejection = (event: PromiseRejectionEvent) => {
			if (state.enabled && !state.closed) captureDiagnosticError("unhandled_rejection", event.reason);
		};
		target.addEventListener("error", onError, captureOptions);
		target.addEventListener("unhandledrejection", onRejection);
		const dispose = () => {
			if (state.dispose !== dispose) return;
			state.closed = true;
			target.removeEventListener("error", onError, captureOptions);
			target.removeEventListener("unhandledrejection", onRejection);
			discardPending(state);
			state.dispose = undefined;
		};
		state.dispose = dispose;
		return dispose;
	} catch { return () => {}; }
}

if (import.meta.hot) import.meta.hot.dispose(() => {
	const host = (typeof document === "undefined" ? globalThis : document) as RuntimeHost;
	host[RUNTIME]?.dispose?.();
});
