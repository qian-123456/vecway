import { create } from "zustand";
import type { BacklogItem } from "../lib/contracts";

/** The mounted desktop automation editor owns this route; it is not a chat draft. */
interface SchedulePromptTarget {
	cwd: string;
	fill: ((items: readonly BacklogItem[]) => void) | null;
}

export const useSchedulePromptFill = create<{ target: SchedulePromptTarget | null }>(() => ({
	target: null,
}));
