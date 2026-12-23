import clsx from "clsx";
import { CheckCircle2, ChevronRight, Circle, CircleDot, CircleSlash, LoaderCircle, XCircle } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "../../../lib/toast";
import { useVisibleSecond } from "../../../lib/visibleClock";
import { useT } from "../../../stores/language";
import { formatElapsed } from "./subagentTree";
import type { SessionJobRow, SessionJobs } from "./useSessionJobs";
import type { PlanPhase } from "./useSessionPlan";

type Plan = readonly PlanPhase[];

export function planProgress(phases: Plan) {
	let done = 0;
	let total = 0;
	for (const phase of phases) {
		for (const item of phase.items) {
			total++;
			if (item.status === "completed" || item.status === "cancelled") done++;
		}
	}
	return { done, total };
}

const planStates = {
	pending: [Circle, "subagents.planPending", "text-[var(--text-40)]"],
	in_progress: [CircleDot, "subagents.planActive", "text-[var(--accent)]"],
	completed: [CheckCircle2, "subagents.statusCompleted", "text-[var(--status-success)]"],
	cancelled: [CircleSlash, "subagents.planCancelled", "text-[var(--text-40)]"],
} as const;

export function PlanList({ phases }: { phases: Plan }) {
	const { t } = useT();
	const current = useRef<HTMLLIElement>(null);
	// Position only this local scroller on open; later updates must not steal the user's scroll.
	useLayoutEffect(() => {
		const row = current.current;
		const list = row?.closest<HTMLElement>("[data-subagent-scroll]");
		if (!list || !row) return;
		const offset = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
		if (offset + row.offsetHeight > list.clientHeight) list.scrollTop = offset - list.clientHeight / 2;
	}, []);
	return phases.map((phase, index) => (
		<section key={index}>
			{phase.name && <h4 className="px-2 py-1 text-[11px] font-medium text-[var(--text-60)] [overflow-wrap:anywhere]">{phase.name}</h4>}
			<ul>
				{phase.items.map(({ text, status }, itemIndex) => {
					const [Icon, label, tone] = planStates[status];
					const active = status === "in_progress";
					return (
						<li key={itemIndex} ref={active ? current : undefined} aria-current={active ? "step" : undefined}
							className={clsx("flex items-start gap-2 px-2 py-1.5 [overflow-wrap:anywhere]", active ? "font-medium" : "text-[var(--text-60)]")}>
							<Icon aria-label={t(label)} className={clsx("mt-0.5 size-3.5 shrink-0", tone)} />
							<span className={clsx(status === "cancelled" && "line-through")}>{text}</span>
						</li>
					);
				})}
			</ul>
		</section>
	));
}

const jobStates = {
	running: [LoaderCircle, "subagents.statusRunning", "motion-safe:animate-spin text-[var(--status-info)]"],
	done: [CheckCircle2, "subagents.statusCompleted", "text-[var(--status-success)]"],
	failed: [XCircle, "subagents.statusFailed", "text-[var(--status-error)]"],
	cancelled: [CircleSlash, "subagents.statusAborted", "text-[var(--text-40)]"],
} as const;

function JobRow({ job, stop, now }: { job: SessionJobRow; stop: SessionJobs["stop"]; now: number }) {
	const { t } = useT();
	const [open, setOpen] = useState(false);
	const [stopping, setStopping] = useState(false);
	const [error, setError] = useState("");
	const details = useRef<HTMLDivElement>(null);
	const [Icon, label, tone] = jobStates[job.status];
	const running = job.status === "running";
	const end = running ? now : job.endedAt;
	async function requestStop() {
		setStopping(true);
		setError("");
		try {
			await stop(job);
		} catch (reason) {
			const message = String(reason);
			// A detach can remove the row before its explicit stop finishes.
			if (details.current) setError(message);
			else toast.error(message);
		} finally {
			setStopping(false);
		}
	}
	return (
		<li className="[overflow-wrap:anywhere]">
			<button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
				className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-[var(--ghost-hover)]">
				<Icon className={clsx("size-3.5 shrink-0", tone)} aria-label={t(label)} />
				<span className="min-w-0 flex-1">{job.title}</span>
				<span className="whitespace-nowrap text-[11px] tabular-nums text-[var(--text-60)]">
					{running && job.observeOnly ? t("subagents.observeOnly") : job.startedAt && end ? formatElapsed(end - job.startedAt) : t(label)}
				</span>
				<ChevronRight className={clsx("size-3 shrink-0 text-[var(--text-40)]", open && "rotate-90")} />
			</button>
			{open && <div ref={details} className="px-2 pb-2 text-[11px]">
				{job.owner && <div className="text-[var(--text-60)]">{t("subagents.dispatchedByParent", { parent: job.owner })}</div>}
				{job.command && <code className="block whitespace-pre-wrap py-1">{job.command}</code>}
				<pre className="select-text whitespace-pre-wrap text-[var(--text-60)]">{job.output || t(running ? "subagents.noOutputYet" : "subagents.noOutput")}</pre>
				{error && <div role="alert" className="whitespace-pre-wrap text-[var(--status-error)]">{error}</div>}
				{running && <button type="button" disabled={stopping} onClick={requestStop}
					className="mt-1 whitespace-nowrap py-1 text-[var(--status-error)] hover:underline disabled:opacity-50">
					{t(stopping ? "subagents.stoppingJob" : "subagents.stopJob")}
				</button>}
			</div>}
		</li>
	);
}

export function JobList({ jobs, stop }: SessionJobs) {
	const now = useVisibleSecond(jobs.some((job) => job.status === "running" && !job.observeOnly && !!job.startedAt));
	return <ul>{jobs.map((job) => <JobRow key={job.rowKey} job={job} stop={stop} now={now} />)}</ul>;
}
