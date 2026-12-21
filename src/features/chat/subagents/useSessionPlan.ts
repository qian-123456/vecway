import { useMemo } from "react";
import { useLive } from "../../../stores/live";
import { useTree } from "../../../stores/tree";
import { useUi } from "../../../stores/ui";
import { filterToLeafPath } from "../treePath";
import { asTodoPhases, transcriptTodoPhases } from "./sessionPlan";

export interface PlanPhase {
	name: string;
	items: readonly { text: string; status: "pending" | "in_progress" | "completed" | "cancelled" }[];
}

const EMPTY: readonly PlanPhase[] = [];

/** The selected parent only. Subagent progress and inbox todos are unrelated. */
export function useSessionPlan(): readonly PlanPhase[] {
	const sessionId = useUi((s) => s.selectedSessionId);
	const current = useLive((s) => sessionId ? s.sessions[sessionId]?.state?.todoPhases : undefined);
	const items = useLive((s) => sessionId ? s.sessions[sessionId]?.items : undefined);
	const stats = useLive((s) => sessionId ? s.sessions[sessionId]?.historyWindow?.statsItems : undefined);
	const leaf = useTree((s) => sessionId ? s.leaf[sessionId] ?? null : null);
	const phases = useMemo(() => {
		const live = asTodoPhases(current);
		if (live) return live;
		// A partial window's index covers both the older and newer trimmed pages.
		// Branching journals instead use the complete, leaf-filtered transcript.
		if (stats?.length) {
			for (let i = stats.length - 1; i >= 0; i--) {
				const snapshot = asTodoPhases(stats[i].todoPhases);
				if (snapshot) return snapshot;
			}
		}
		if (!items?.length) return undefined;
		const branch = filterToLeafPath(items, leaf);
		for (let i = branch.length - 1; i >= 0; i--) {
			const snapshot = transcriptTodoPhases(branch[i]);
			if (snapshot) return snapshot;
		}
		return undefined;
	}, [current, stats, items, leaf]);
	return useMemo((): readonly PlanPhase[] => phases?.length ? phases.map(({ name, tasks }) => ({
		name,
		items: tasks.map(({ content, status }) => ({
			text: content,
			status: status === "abandoned" ? "cancelled" : status === "blocked" ? "pending" : status,
		})),
	})) : EMPTY, [phases]);
}
