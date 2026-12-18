import { useEffect, useState } from "react";

/** A display-only clock. Don't use this for timeouts, persistence or job scheduling. */
export function visibleInterval(tick: () => void, periodMs: number): () => void {
	let timer: number | undefined;
	const sync = () => {
		if (document.visibilityState === "hidden") {
			window.clearInterval(timer);
			timer = undefined;
		} else if (timer === undefined) {
			timer = window.setInterval(tick, periodMs);
			tick();
		}
	};
	document.addEventListener("visibilitychange", sync);
	sync();
	return () => {
		document.removeEventListener("visibilitychange", sync);
		window.clearInterval(timer);
	};
}

const listeners = new Set<(now: number) => void>();
let stop: (() => void) | undefined;

function update() {
	const now = Date.now();
	for (const listener of listeners) listener(now);
}

/** Running chat labels share one timer and catch up once when the window returns. */
export function useVisibleSecond(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		listeners.add(setNow);
		if (!stop) stop = visibleInterval(update, 1000);
		else setNow(Date.now());
		return () => {
			listeners.delete(setNow);
			if (!listeners.size) {
				stop?.();
				stop = undefined;
			}
		};
	}, [active]);
	return now;
}
