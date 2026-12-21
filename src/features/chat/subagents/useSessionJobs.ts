import { useEffect, useRef, useState } from "react";
import { rpcSessionJobs, type SessionJob } from "../../../lib/ipc";
import { visibleInterval } from "../../../lib/visibleClock";
import { useLive } from "../../../stores/live";
import { useUi } from "../../../stores/ui";
import { useSettings } from "../../settings/store";

export type { SessionJob };
export interface SessionJobs {
	jobs: readonly SessionJob[];
	stop: (id: string) => Promise<void>;
}

const EMPTY: readonly SessionJob[] = [];
const POLL_MS = 1200;

// Only settled rows survive a detach. The extension rehydrates active jobs
// from OMP, never from a transcript, a previous process or an old selection.
const history = new Map<string, readonly SessionJob[]>();
function remember(sessionId: string, jobs: readonly SessionJob[]) {
	const settled = jobs.filter((job) => job.status !== "running");
	if (!settled.length) return;
	history.delete(sessionId);
	history.set(sessionId, settled);
	if (history.size > 12) history.delete(history.keys().next().value!);
}

export function useSessionJobs(): SessionJobs {
	const enabled = useSettings((state) => state.settings?.capsuleVisible !== false);
	const sessionId = useUi((state) => enabled ? state.selectedSessionId : null);
	const alive = useLive((state) => !!sessionId && !!state.sessions[sessionId]?.alive);
	const [snapshot, setSnapshot] = useState<{ sessionId: string; jobs: readonly SessionJob[] }>();
	const active = useRef<((job: SessionJob) => Promise<void>) | undefined>(undefined);

	useEffect(() => {
		setSnapshot(undefined);
		if (!sessionId || !alive) return;
		let request = 0;
		let pending = false;
		let revision: string | undefined;
		let rows = EMPTY;
		const refresh = async (stop?: { id: string; startedAt: number }) => {
			const token = ++request;
			pending = true;
			try {
				const reply = await rpcSessionJobs(sessionId, revision, stop);
				if (token !== request || reply === null) return;
				if (reply === false) {
					unsubscribe();
					active.current = undefined;
					setSnapshot(undefined);
					return;
				}
				revision = reply.revision;
				rows = reply.jobs;
				remember(sessionId, rows);
				setSnapshot({ sessionId, jobs: rows });
			} catch (error) {
				if (token !== request) return;
				if (stop) throw error;
				revision = undefined;
				rows = EMPTY;
				setSnapshot(undefined);
			} finally {
				if (token === request) pending = false;
			}
		};
		active.current = async (job) => {
			if (job.startedAt === undefined || !rows.includes(job) || !useLive.getState().sessions[sessionId]?.alive) {
				throw new Error("Job no longer available");
			}
			await refresh({ id: job.id, startedAt: job.startedAt });
		};
		const unsubscribe = visibleInterval(() => {
			if (!pending) void refresh();
		}, POLL_MS);
		return () => {
			request++;
			active.current = undefined;
			unsubscribe();
		};
	}, [sessionId, alive]);

	const jobs = alive && snapshot && snapshot.sessionId === sessionId
		? snapshot.jobs : (sessionId && history.get(sessionId)) || EMPTY;
	return {
		jobs,
		stop: async (id) => {
			const job = jobs.find((row) => row.id === id && row.status === "running");
			if (!job || !active.current || useUi.getState().selectedSessionId !== sessionId) {
				throw new Error("Job no longer available");
			}
			await active.current(job);
		},
	};
}
