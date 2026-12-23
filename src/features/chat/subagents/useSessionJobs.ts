import { useEffect, useRef, useState } from "react";
import { rpcSessionJobs, type SessionJob } from "../../../lib/ipc";
import { visibleInterval } from "../../../lib/visibleClock";
import { useLive } from "../../../stores/live";
import { useUi } from "../../../stores/ui";
import { useSettings } from "../../settings/store";

export type { SessionJob };
export interface SessionJobRow extends SessionJob {
	rowKey: string;
}
export interface SessionJobs {
	jobs: readonly SessionJobRow[];
	stop: (job: SessionJobRow) => Promise<void>;
}

const EMPTY: readonly SessionJobRow[] = [];
const POLL_MS = 1200;
const HISTORY_LIMIT = 32;
const SESSION_LIMIT = 12;

// A snapshot is authoritative for running jobs, but it may omit older settlements.
const history = new Map<string, readonly SessionJobRow[]>();
function mergeSnapshot(sessionId: string, revision: string, jobs: readonly SessionJob[]): readonly SessionJobRow[] {
	// JobView revisions are <instance UUID>:<counter>. The counter changes on
	// updates, whereas a new view can reuse a job ID (or even its start time).
	const instance = revision.slice(0, revision.lastIndexOf(":"));
	const current = new Map<string, SessionJobRow>();
	const prior = history.get(sessionId) ?? EMPTY;
	for (const job of jobs) {
		const rowKey = JSON.stringify([sessionId, instance, job.id, job.startedAt]);
		current.set(rowKey, { ...job, rowKey });
	}
	if (!current.size) return prior;
	const rows: SessionJobRow[] = [];
	const settled: SessionJobRow[] = [];
	for (const job of current.values()) {
		if (job.status !== "running") {
			if (settled.length >= HISTORY_LIMIT) continue;
			settled.push(job);
		}
		rows.push(job);
	}
	for (const job of prior) {
		if (settled.length >= HISTORY_LIMIT) break;
		if (current.has(job.rowKey)) continue;
		settled.push(job);
		rows.push(job);
	}
	history.delete(sessionId);
	if (settled.length) {
		history.set(sessionId, settled);
		if (history.size > SESSION_LIMIT) history.delete(history.keys().next().value!);
	}
	return rows;
}

export function useSessionJobs(): SessionJobs {
	const enabled = useSettings((state) => state.settings?.capsuleVisible !== false);
	const sessionId = useUi((state) => enabled ? state.selectedSessionId : null);
	const generation = useLive((state) => {
		const live = sessionId ? state.sessions[sessionId] : undefined;
		return live?.alive ? live.processGeneration ?? 0 : null;
	});
	const [snapshot, setSnapshot] = useState<{ sessionId: string; generation: number; jobs: readonly SessionJobRow[] }>();
	const active = useRef<SessionJobs["stop"] | undefined>(undefined);

	useEffect(() => {
		setSnapshot(undefined);
		if (!sessionId || generation === null) return;
		const isCurrent = () => {
			const live = useLive.getState().sessions[sessionId];
			return live?.alive && (live.processGeneration ?? 0) === generation
				&& useUi.getState().selectedSessionId === sessionId
				&& useSettings.getState().settings?.capsuleVisible !== false;
		};
		let request = 0;
		let pending = false;
		let revision: string | undefined;
		let rows = EMPTY;
		const refresh = async (stop?: { id: string; startedAt: number }) => {
			const token = ++request;
			pending = true;
			try {
				const reply = await rpcSessionJobs(sessionId, revision, stop);
				if (stop && reply === false) throw new Error("Job no longer available");
				if (token !== request || !isCurrent() || reply === null) return;
				if (reply === false) {
					unsubscribe();
					active.current = undefined;
					setSnapshot(undefined);
					return;
				}
				revision = reply.revision;
				rows = mergeSnapshot(sessionId, revision, reply.jobs);
				setSnapshot({ sessionId, generation, jobs: rows });
			} catch (error) {
				if (stop) throw error;
				if (token !== request || !isCurrent()) return;
				revision = undefined;
				rows = EMPTY;
				setSnapshot(undefined);
			} finally {
				if (token === request) pending = false;
			}
		};
		active.current = async (job) => {
			if (job.startedAt === undefined || !isCurrent()
				|| !rows.some((row) => row.rowKey === job.rowKey && row.status === "running")) {
				throw new Error("Job no longer available");
			}
			await refresh({ id: job.id, startedAt: job.startedAt });
		};
		const unsubscribe = visibleInterval(() => {
			if (!pending && isCurrent()) void refresh();
		}, POLL_MS);
		return () => {
			request++;
			active.current = undefined;
			unsubscribe();
		};
	}, [sessionId, generation]);

	const jobs = generation !== null && snapshot && snapshot.sessionId === sessionId && snapshot.generation === generation
		? snapshot.jobs : (sessionId && history.get(sessionId)) || EMPTY;
	return {
		jobs,
		stop: async (job) => {
			if (!active.current || job.status !== "running" || !jobs.includes(job)) {
				throw new Error("Job no longer available");
			}
			await active.current(job);
		},
	};
}
