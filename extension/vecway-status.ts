/**
 * OMP status-report extension for Vecway (docs/ARCHITECTURE.md §8).
 * Installed at startup to `<data_dir>/extension/vecway-status.ts`
 * (`OMPWS_DATA_DIR`, falling back to `~/.vecway`).
 *
 * Writes `<data_dir>/status/<sessionId>.json` atomically (tmp + rename):
 *   { sessionId, sessionFile, pid, state, updatedAt }
 * state: "working" | "idle" | "awaiting_approval" | "exited".
 *
 * Every handler is wrapped so the extension never throws into the host.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

type StatusState = "working" | "idle" | "awaiting_approval" | "exited";

interface SessionManagerLike {
	getSessionId?(): string | undefined;
	getSessionFile?(): string | undefined;
	getHeader?(): { id?: string } | undefined;
}

interface ContextLike {
	sessionManager?: SessionManagerLike;
	mode?: string;
	agent?: { kind: string; id: string };
	getAsyncJobSnapshot?(): { running: OmpJob[]; recent: OmpJob[] } | null;
	cancelAsyncJob?(id: string): boolean;
}

interface ExtensionApiLike {
	on(event: string, handler: (event: unknown, ctx: ContextLike) => unknown): void;
}

interface OmpJob {
	id: string;
	type: string;
	status: "running" | "completed" | "failed" | "cancelled";
	label: string;
	intent?: string;
	caption?: string;
	command?: string;
	startTime: number;
	endTime?: number;
	agentId?: string;
	ownerId?: string;
}

type JobRow = {
	id: string;
	title: string;
	status: "running" | "done" | "failed" | "cancelled";
	startedAt: number;
	endedAt?: number;
	command?: string;
	owner?: string;
	output?: string;
	observeOnly?: boolean;
};

type JobRequest = {
	key: string;
	sessionId: string;
	revision?: string;
	stop?: { id: string; startedAt: number };
};

type JobEvent = {
	toolName?: string;
	partialResult?: JobResult;
	result?: JobResult;
	message?: JobResult & { role?: string; customType?: string };
};

type JobResult = {
	content?: string | { type: string; text?: string }[];
	details?: {
		async?: { jobId: string; type: string; state?: string };
		backgroundJobs?: { id: string; observeOnly?: boolean }[];
		jobs?: { id?: string; jobId?: string; type: string; status?: string; durationMs?: number; resultText?: string; errorText?: string }[];
		reports?: { id: string; type: string; lines: string[] }[];
	};
};

const HISTORY_LIMIT = 32;
const OUTPUT_LIMIT = 8192;

function outputText(result: JobResult): string {
	if (typeof result.content === "string") return result.content;
	return result.content?.filter((part) => part.type === "text").map((part) => part.text).join("\n") ?? "";
}

// The session snapshot is authoritative. In particular, a tool result or an
// async delivery may enrich a row, but can never create a stoppable job.
function owned(job: OmpJob, ctx: ContextLike): boolean {
	return (job.type === "bash" || job.type === "eval" || job.type === "extension") &&
		!job.agentId && (!job.ownerId || job.ownerId === ctx.agent?.id);
}

class JobView {
	readonly instance = randomUUID();
	readonly rows = new Map<string, JobRow>();
	private revision = 0;

	refresh(ctx: ContextLike) {
		const snapshot = ctx.getAsyncJobSnapshot?.();
		if (!this.rows.size && !snapshot?.running.length && !snapshot?.recent.length) return;
		const active = new Set<string>();
		const update = (job: OmpJob) => {
			if (!owned(job, ctx)) return;
			if (job.status === "running") active.add(job.id);
			const old = this.rows.get(job.id);
			const same = old?.startedAt === job.startTime ? old : undefined;
			const title = job.intent || job.caption || job.label || job.id;
			const status = job.status === "completed" ? "done" : job.status;
			if (same && same.title === title && same.status === status && same.endedAt === job.endTime &&
				same.command === job.command && same.owner === job.ownerId) return;
			this.revision++;
			this.rows.set(job.id, {
				id: job.id, title, status,
				startedAt: job.startTime, endedAt: job.endTime,
				command: job.command, owner: job.ownerId,
				output: same?.output, observeOnly: same?.observeOnly,
			});
		};
		snapshot?.recent.forEach(update);
		snapshot?.running.forEach(update);
		for (const [id, row] of this.rows) {
			if (row.status === "running" && !active.has(id)) {
				this.rows.delete(id);
				this.revision++;
			}
		}
		if (this.rows.size > HISTORY_LIMIT + active.size) {
			const history = [...this.rows.values()].filter((row) => row.status !== "running");
			history.sort((a, b) => b.startedAt - a.startedAt);
			for (const row of history.slice(HISTORY_LIMIT)) this.rows.delete(row.id);
		}
	}

	// OMP returns only the five newest settled jobs by start time. A long
	// job may already have fallen out of that window when its result arrives.
	private settle(id: string, status?: string, durationMs?: number) {
		if (status !== "completed" && status !== "failed" && status !== "cancelled") return;
		const row = this.rows.get(id);
		if (row?.status !== "running") return;
		row.status = status === "completed" ? "done" : status;
		if (durationMs !== undefined) row.endedAt = row.startedAt + durationMs;
		this.revision++;
	}

	// Snapshots omit output. The native bash/eval cards keep sending updates
	// after promotion; shell children also report via wait and async delivery.
	capture(ctx: ContextLike, event: JobEvent) {
		const message = event.message;
		if (message && (message.role !== "custom" || !["async-result", "async-notify"].includes(message.customType ?? ""))) return;
		if (!message && !["bash", "eval", "wait"].includes(event.toolName ?? "")) return;
		const result = message ?? event.partialResult ?? event.result;
		const details = result?.details;
		if (!result || !details || !(details.async || details.backgroundJobs || details.jobs || details.reports)) return;
		const save = (id: string, text?: string) => {
			const row = this.rows.get(id);
			if (!row || !text) return;
			const tail = text.slice(-OUTPUT_LIMIT);
			if (tail === row.output) return;
			row.output = tail;
			this.revision++;
		};
		if (details.async?.type === "task") return;
		if (details.async) this.settle(details.async.jobId, details.async.state);
		for (const job of details.jobs ?? []) {
			const id = job.id || job.jobId;
			if (id && job.type !== "task") this.settle(id, job.status, job.durationMs);
		}
		if (event.partialResult && details.async && this.rows.has(details.async.jobId)) {
			save(details.async.jobId, outputText(result));
			return;
		}
		this.refresh(ctx);
		if (details.async) save(details.async.jobId, outputText(result));
		for (const job of details.backgroundJobs ?? []) {
			const row = this.rows.get(job.id);
			if (row && row.observeOnly !== job.observeOnly) {
				row.observeOnly = job.observeOnly;
				this.revision++;
			}
		}
		for (const report of details.reports ?? []) {
			if (report.type !== "service") save(report.id, report.lines.join("\n"));
		}
		const jobs = details.jobs ?? [];
		const text = message ? outputText(message) : "";
		for (const job of jobs) {
			if (job.type === "task") continue;
			if (job.id) save(job.id, job.resultText || job.errorText);
			if (!job.jobId || !text || this.rows.get(job.jobId)?.output) continue;
			// Split OMP's batched async-result notice at job boundaries. Never
			// display another job's output when a delivery cannot be attributed.
			const body = jobs.length === 1 ? text.split("Resume your work using the result below.\n")[1]
				: text.split(`── Job ${job.jobId} `)[1]?.split("\n── Job ")[0]?.split(" ──\n")[1];
			save(job.jobId, body?.replace(/\s*<\/system-notice>\s*$/, ""));
		}
	}

	reply(ctx: ContextLike, request: JobRequest) {
		this.refresh(ctx);
		if (request.stop) {
			const { id, startedAt } = request.stop;
			const row = this.rows.get(id);
			if (!request.revision?.startsWith(`${this.instance}:`) || row?.status !== "running" ||
				row.startedAt !== startedAt || !ctx.cancelAsyncJob?.(id)) return false;
			this.settle(id, "cancelled");
			this.refresh(ctx);
		}
		const revision = `${this.instance}:${this.revision}`;
		if (!request.stop && request.revision === revision) return null;
		const jobs = [...this.rows.values()].sort((a, b) => b.startedAt - a.startedAt);
		return { revision, jobs };
	}
}

// No job payloads on stdout, in status files, or in the shared RPC event bus.
// Only the app-owned root session receives the private endpoint at spawn.
function jobBridge(pi: ExtensionApiLike) {
	const path = process.env.OMPWS_JOBS_SOCKET;
	const key = process.env.OMPWS_JOBS_KEY;
	if (!path || !key) return;
	delete process.env.OMPWS_JOBS_SOCKET;
	delete process.env.OMPWS_JOBS_KEY;
	let server: Server | undefined;
	let active: { ctx: ContextLike; id: string; view: JobView } | undefined;
	for (const event of ["tool_execution_update", "tool_execution_end", "message_end"]) {
		call(() => pi.on(event, (value, ctx) => {
			if (!active || ctx.agent?.kind !== "main" || sessionInfo(ctx).id !== active.id) return;
			call(() => active?.view.capture(ctx, value as JobEvent));
		}));
	}
	return {
		open(ctx?: ContextLike) {
			const id = sessionInfo(ctx).id;
			if (!id || ctx?.mode !== "rpc" || ctx.agent?.kind !== "main" || !ctx.getAsyncJobSnapshot) return;
			active = { ctx, id, view: new JobView() };
			if (server) return;
			server = createServer((socket) => {
				let line = "";
				socket.setTimeout(2000, () => socket.destroy());
				socket.on("error", () => socket.destroy());
				socket.setEncoding("utf8");
				socket.on("data", function read(chunk) {
					line += chunk;
					if (line.length > 4096) return socket.destroy();
					if (!line.includes("\n")) return;
					socket.off("data", read);
					const reply = call(() => {
						const request: JobRequest = JSON.parse(line);
						if (!active || request.key !== key || request.sessionId !== active.id ||
							sessionInfo(active.ctx).id !== active.id) return false;
						return active.view.reply(active.ctx, request);
					});
					socket.end(JSON.stringify(reply === undefined ? false : reply));
				});
			});
			server.on("error", () => { server = undefined; });
			server.listen(path).unref();
		},
		close() {
			active = undefined;
			server?.close();
			server = undefined;
		},
	};
}

// The kernel birth token disambiguates an old status file from a reused PID.
const PROCESS_STARTED_AT = call(() => execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "lstart="], {
	encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 1_000,
}).trim());
function statusDir(): string {
	const override = process.env.OMPWS_DATA_DIR?.trim();
	return join(override ? override : join(homedir(), ".vecway"), "status");
}

function call<T>(fn: (() => T) | undefined): T | undefined {
	try {
		return fn ? fn() : undefined;
	} catch {
		return undefined;
	}
}

function sessionInfo(ctx: ContextLike | undefined): { id?: string; file?: string } {
	const sm = ctx?.sessionManager;
	if (!sm) return {};
	const id = call(sm.getSessionId?.bind(sm)) ?? call(sm.getHeader?.bind(sm))?.id;
	const file = call(sm.getSessionFile?.bind(sm));
	return {
		id: typeof id === "string" && id ? id : undefined,
		file: typeof file === "string" && file ? file : undefined,
	};
}

function writeStatus(id: string, file: string | undefined, state: StatusState): void {
	try {
		// Session ids are uuid-like; refuse anything that could escape the dir.
		if (!/^[A-Za-z0-9._-]+$/.test(id)) return;
		const dir = statusDir();
		mkdirSync(dir, { recursive: true });
		const target = join(dir, `${id}.json`);
		const tmp = `${target}.${process.pid}.tmp`;
		const body = {
			sessionId: id,
			sessionFile: file ?? null,
			pid: process.pid,
			state,
			processStartedAt: PROCESS_STARTED_AT ?? null,
			updatedAt: new Date().toISOString(),
		};
		writeFileSync(tmp, JSON.stringify(body));
		renameSync(tmp, target);
	} catch {
		// Never throw into the host.
	}
}

export default function ompWorkspaceStatus(pi: ExtensionApiLike): void {
	let lastId: string | undefined;
	let lastFile: string | undefined;
	let running = false;
	let approvals = 0;
	const jobs = jobBridge(pi);

	const report = (ctx: ContextLike | undefined, state: StatusState) => {
		const { id, file } = sessionInfo(ctx);
		const sid = id ?? lastId;
		if (!sid) return;
		// Session switched inside the same process: close out the old file.
		if (lastId && id && id !== lastId) writeStatus(lastId, lastFile, "exited");
		lastFile = file ?? (id && id !== lastId ? undefined : lastFile);
		lastId = sid;
		writeStatus(sid, lastFile, state);
	};

	const on = (event: string, handler: (ctx: ContextLike | undefined) => void) => {
		try {
			pi.on(event, (_event, ctx) => {
				try {
					handler(ctx);
				} catch {
					// ignore
				}
			});
		} catch {
			// Unknown event name on an older host — ignore.
		}
	};

	on("session_start", (ctx) => {
		running = false;
		approvals = 0;
		report(ctx, "idle");
		jobs?.open(ctx);
	});
	on("session_switch", (ctx) => {
		running = false;
		approvals = 0;
		report(ctx, "idle");
		jobs?.open(ctx);
	});
	on("agent_start", (ctx) => {
		running = true;
		report(ctx, approvals > 0 ? "awaiting_approval" : "working");
	});
	on("agent_end", (ctx) => {
		running = false;
		approvals = 0;
		report(ctx, "idle");
	});
	on("tool_approval_requested", (ctx) => {
		approvals += 1;
		report(ctx, "awaiting_approval");
	});
	on("tool_approval_resolved", (ctx) => {
		approvals = Math.max(0, approvals - 1);
		report(ctx, approvals > 0 ? "awaiting_approval" : running ? "working" : "idle");
	});
	on("session_shutdown", (ctx) => {
		running = false;
		report(ctx, "exited");
		jobs?.close();
	});
}
