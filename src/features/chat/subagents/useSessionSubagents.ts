/**
 * Subagents of the selected session, merged from two sources:
 * - live RPC frames (`useLive`), only present for app-owned sessions;
 * - the parent session's on-disk subagent files (`subagent_list`), which is
 *   all there is for sessions driven by an external `omp` CLI process.
 * New activity can reopen a completed row. Poll while the parent or a
 * subagent is active, including after the parent finishes its turn.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { SubagentSummary } from "../../../lib/contracts";
import { type AgentMessage, type LiveTool, type SubagentInfo, useLive } from "../../../stores/live";
import { useSessions } from "../../../stores/sessions";
import { type DiskSubscription, DISK_POLL_MS, subscribeDiskSubagents } from "./diskPoller";
import {
	type AgentRow, asTaskDetails, cleanFailureText, isFailure, isTerminalStatus,
	mergeAgents, segmentsDurationMs, statusForRun,
} from "./merge";

export { DISK_POLL_MS };

function firstLine(t: string | null | undefined): string | undefined {
	return t
		?.replace(/^Complete assignment thoroughly:\s*/, "")
		.split("\n")
		.map((l) => l.trim())
		.find(Boolean);
}

/** Pure: union disk summaries with live subagents into popover infos + sheet rows. */
export function mergeDiskAndLive(
	disk: SubagentSummary[],
	live: Record<string, SubagentInfo>,
	tools?: Record<string, LiveTool>,
	streamingMessage?: AgentMessage | null,
): { subagents: Record<string, SubagentInfo>; rows: Record<string, AgentRow> } {
	const subagents: Record<string, SubagentInfo> = {};
	const rows: Record<string, AgentRow> = {};
	disk.forEach((s, index) => {
		const line = firstLine(s.prompt);
		subagents[s.id] = {
			status: s.status,
			agent: s.agent ?? undefined,
			label: line ?? s.id,
			index,
			task: s.prompt ?? undefined,
			sessionFile: s.filePath,
		};
		const segMs = segmentsDurationMs(s.runSegments);
		const spanMs =
			s.startedAt && s.endedAt
				? Date.parse(s.endedAt) - Date.parse(s.startedAt)
				: Number.NaN;
		const diskDurationMs =
			segMs !== undefined
				? segMs
				: Number.isFinite(spanMs) && spanMs > 0
					? spanMs
					: undefined;
		rows[s.id] = {
			id: s.id,
			index,
			status: s.status,
			line,
			task: s.prompt ?? undefined,
			agent: s.agent ?? undefined,
			model: s.model ?? undefined,
			thinkingLevel: s.thinkingLevel ?? undefined,
			toolCount: s.toolCallCount || undefined,
			requests: s.requestCount || undefined,
			tokens: s.tokens ?? undefined,
			cost: s.cost ?? undefined,
			durationMs: diskDurationMs,
			startedAt: s.startedAt ?? undefined,
			endedAt: s.endedAt ?? undefined,
			runSegments: s.runSegments?.length ? s.runSegments : undefined,
			outputPath: s.outputPath ?? undefined,
			filePath: s.filePath,
		};
	});
	Object.entries(live).forEach(([id, info]) => {
		const prevRow = rows[id];
		const nextStatus = statusForRun(prevRow, info);
		const useDiskTerminal = isTerminalStatus(prevRow?.status) && nextStatus === prevRow.status;
		subagents[id] = {
			...subagents[id],
			...info,
			status: nextStatus,
			agent: info.agent ?? subagents[id]?.agent,
		};
		const p = info.progress;
		rows[id] = {
			...(prevRow ?? { id, index: info.index ?? Object.keys(rows).length }),
			status: nextStatus,
			lastUpdate: nextStatus === info.status ? info.lastUpdate : undefined,
			error: isFailure(nextStatus) && info.status === nextStatus
				? cleanFailureText(p?.retryFailure?.errorMessage)
				: undefined,
			agent: info.agent ?? prevRow?.agent ?? p?.agent,
			agentSource: info.agentSource ?? prevRow?.agentSource ?? p?.agentSource,
			assignment: info.assignment ?? prevRow?.assignment ?? p?.assignment,
			task: info.task ?? prevRow?.task ?? p?.task,
			line: info.description ?? prevRow?.line ?? info.label,
			filePath: prevRow?.filePath ?? info.sessionFile,
			model: prevRow?.model ?? p?.resolvedModelIdentity ?? p?.resolvedModel,
			modelRole: prevRow?.modelRole ?? p?.modelRole,
			thinkingLevel: prevRow?.thinkingLevel ?? p?.resolvedThinkingLevel,
			toolCount: prevRow?.toolCount ?? (p?.toolCount ? p.toolCount : undefined),
			requests: prevRow?.requests ?? (p?.requests ? p.requests : undefined),
			tokens: prevRow?.tokens ?? (p?.tokens ? p.tokens : undefined),
			cost: prevRow?.cost ?? (p?.cost && p.cost > 0 ? p.cost : undefined),
			durationMs: (() => {
				const liveDur = p?.durationMs && p.durationMs > 0 ? p.durationMs : undefined;
				if (useDiskTerminal) return prevRow?.durationMs ?? liveDur;
				if (isTerminalStatus(nextStatus) && liveDur !== undefined) {
					if (prevRow?.runSegments && prevRow.runSegments.length > 1) {
						const prior = segmentsDurationMs(prevRow.runSegments.slice(0, -1)) ?? 0;
						return prior + liveDur;
					}
					return liveDur;
				}
				return prevRow?.durationMs ?? liveDur;
			})(),
			startedAt: prevRow?.startedAt,
			endedAt: prevRow?.endedAt,
			runSegments: prevRow?.runSegments,
			currentTool: nextStatus === "running" ? p?.currentTool : undefined,
			currentToolDetail: nextStatus === "running" ? (p?.currentToolIntent ?? p?.currentToolArgsKey) : undefined,
			recentTools: p?.recentTools,
		};
	});
	// Dispatch results can be the only evidence of a failed start. A rejected
	// call's unconfirmed arguments alone, on the other hand, are not children.
	const addDispatch = (toolCallId: string, args: unknown, tool?: LiveTool) => {
		const taskDetails = asTaskDetails(tool?.details);
		const merged = mergeAgents({
			args,
			details: taskDetails,
			fileList: disk,
			liveSubagents: live,
			toolCallId,
			callStatus: tool?.status,
			callEndedAt: tool?.endedAt,
			resultText: tool?.text,
		});
		for (const r of merged.rows) {
			const key = r.transcriptId ?? r.id;
			const existing = rows[key];
			const failedChild = isFailure(r.status) && (
				taskDetails?.results?.some((result) => result.id === r.id) ||
				taskDetails?.progress?.some((progress) => progress.id === r.id)
			);
			if (existing) {
				// Carry the parent task call's context / solutionSpace onto rows
				// tracked from disk or live frames.
				if (r.sharedContext && !existing.sharedContext) existing.sharedContext = r.sharedContext;
				if (r.solutionSpace && !existing.solutionSpace) existing.solutionSpace = r.solutionSpace;
				if (failedChild && (!live[key]?.parentToolCallId || live[key].parentToolCallId === toolCallId)) {
					existing.status = subagents[key].status = r.status;
					existing.error = r.error ?? existing.error;
					existing.abortReason = r.abortReason ?? existing.abortReason;
				}
				continue;
			}
			if (!failedChild && (r.status !== "pending" || (tool && tool.status !== "running"))) continue;
			subagents[key] = {
				status: r.status,
				agent: r.agent,
				label: r.line ?? r.id,
				index: r.index,
				task: r.task,
			};
			rows[key] = r;
		}
	};
	for (const tool of Object.values(tools ?? {})) {
		if (tool.toolName !== "task" && tool.toolName !== "agent") continue;
		addDispatch(tool.toolCallId, tool.args, tool);
	}
	// A task call still being streamed by the model has no tool entry yet
	// (its args can take minutes to arrive): its queued agents already count.
	if (Array.isArray(streamingMessage?.content)) {
		for (const part of streamingMessage.content as unknown[]) {
			const o = (typeof part === "object" && part !== null ? part : {}) as Record<string, unknown>;
			if (o.type !== "tool_use" && o.type !== "toolCall") continue;
			if (o.name !== "task" && o.name !== "agent") continue;
			const id = String(o.id ?? "");
			if (!id || tools?.[id]) continue;
			addDispatch(id, o.input ?? o.arguments);
		}
	}
	return { subagents, rows };
}

// Plain answer tokens must not rebuild every subagent row or wake the parent
// message list. A streamed dispatch is relevant before the tool starts.
function pendingDispatch(message: AgentMessage | null | undefined): AgentMessage | null {
	if (!Array.isArray(message?.content)) return null;
	for (const part of message.content) {
		if ((part?.type === "toolCall" || part?.type === "tool_use") &&
			(part.name === "task" || part.name === "agent") && String(part.id ?? "")) return message;
	}
	return null;
}

export function useSessionSubagents(sessionId: string | null): {
	parentFile: string | undefined;
	subagents: Record<string, SubagentInfo>;
	rows: Record<string, AgentRow>;
} {
	const meta = useSessions((s) => (sessionId ? s.sessions[sessionId] : undefined));
	const liveSubagents = useLive((s) => sessionId ? s.sessions[sessionId]?.subagents : undefined);
	const liveTools = useLive((s) => sessionId ? s.sessions[sessionId]?.tools : undefined);
	const streamingMessage = useLive((s) => pendingDispatch(sessionId ? s.sessions[sessionId]?.streamingMessage : null));
	const parentFile = meta?.historyPending ? undefined : meta?.file;
	const [disk, setDisk] = useState<SubagentSummary[]>([]);
	const sub = useRef<DiskSubscription | null>(null);
	const merged = useMemo(
		() => mergeDiskAndLive(disk, liveSubagents ?? {}, liveTools, streamingMessage),
		[disk, liveSubagents, liveTools, streamingMessage],
	);
	const poll = meta?.status === "external" || meta?.status === "working" ||
		Object.values(merged.subagents).some((agent) => agent.status === "running");
	// Latest turn-activity flag for the subscription effect (which only re-runs
	// per parent file) and for pushing changes into the shared poller.
	const pollRef = useRef(poll);
	pollRef.current = poll;

	// One shared poll per parent file, however many hooks watch it.
	useEffect(() => {
		setDisk([]);
		if (!parentFile) return;
		sub.current = subscribeDiskSubagents(parentFile, setDisk, pollRef.current);
		return () => {
			sub.current?.unsubscribe();
			sub.current = null;
		};
	}, [parentFile]);

	useEffect(() => {
		sub.current?.setParentActive(poll);
	}, [poll]);

	return { parentFile, ...merged };
}
