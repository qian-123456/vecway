import { useSyncExternalStore } from "react";
import { visibleInterval } from "../../lib/visibleClock";

/**
 * Shared minute tick timer: single module-level interval driving all session rows
 * (R3). Avoids hundreds of individual intervals while ensuring "刚刚" / "3分钟"
 * increments accurately as time passes.
 */
let currentMinute = Math.floor(Date.now() / 60_000);
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

function syncMinute() {
	const nextMinute = Math.floor(Date.now() / 60_000);
	if (nextMinute !== currentMinute) {
		currentMinute = nextMinute;
		listeners.forEach((listener) => listener());
	}
}

function onFocus() {
	if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
	syncMinute();
}

function subscribe(callback: () => void): () => void {
	listeners.add(callback);
	if (listeners.size === 1 && typeof window !== "undefined") {
		// Check every 10 seconds to catch minute boundaries promptly
		stop = visibleInterval(syncMinute, 10_000);
		window.addEventListener("focus", onFocus);
	}
	return () => {
		listeners.delete(callback);
		if (listeners.size === 0) {
			stop?.();
			stop = undefined;
			if (typeof window !== "undefined") window.removeEventListener("focus", onFocus);
		}
	};
}

function getSnapshot(): number {
	return currentMinute;
}

export function useMinuteTick(): number {
	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
