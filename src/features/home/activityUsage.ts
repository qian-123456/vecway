import type { ActivityUsage } from "../../lib/contracts";
import { activityUsage } from "../../lib/ipc";

// The strip and settings heatmap can mount together or remount in StrictMode.
// Share the request, not errors or a second copy of the backend's result cache.
let pending: Promise<ActivityUsage> | undefined;

export function readActivityUsage(): Promise<ActivityUsage> {
	return pending ??= activityUsage().finally(() => {
		pending = undefined;
	});
}
