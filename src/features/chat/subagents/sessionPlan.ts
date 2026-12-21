import type { TranscriptItem } from "../../../lib/contracts";

interface TodoTask {
	content: string;
	status: "pending" | "in_progress" | "completed" | "abandoned" | "blocked" | "cancelled";
}

export type TodoPhases = readonly { name: string; tasks: readonly TodoTask[] }[];

/** OMP snapshots replace the entire list. A valid [] is an explicit clear. */
export function asTodoPhases(value: unknown): TodoPhases | undefined {
	if (!Array.isArray(value)) return undefined;
	for (const phase of value) {
		if (typeof phase?.name !== "string" || !Array.isArray(phase.tasks)) return undefined;
		for (const task of phase.tasks) {
			if (typeof task?.content !== "string") return undefined;
			switch (task.status) {
				case "pending":
				case "in_progress":
				case "completed":
				case "abandoned":
				case "blocked": // Older journals; OMP now reads these as pending.
				case "cancelled":
					break;
				default:
					return undefined;
			}
		}
	}
	return value;
}

export function todoResultPhases(details: unknown): TodoPhases | undefined {
	if (!details || typeof details !== "object" || !("phases" in details)) return undefined;
	if (("op" in details && details.op === "view") || ("uncommitted" in details && details.uncommitted)) return undefined;
	return asTodoPhases(details.phases);
}

export function transcriptTodoPhases(item: TranscriptItem): TodoPhases | undefined {
	if (item.kind === "custom") return asTodoPhases(item.todoPhases);
	const tool = item.toolResult;
	return tool?.toolName === "todo" && !tool.isError ? todoResultPhases(tool.details) : undefined;
}
