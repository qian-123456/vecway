import { useCallback, useEffect, useRef } from "react";

/** Poll while visible and return a requester for initial and manual loads.
 * Explicit requests coalesce into one trailing load; automatic ones join active work. */
export function useAutoRefresh(refresh: (visible: boolean) => Promise<unknown>, ms: number) {
	const latest = useRef(refresh);
	latest.current = refresh;
	const active = useRef<Promise<void> | null>(null);
	const pending = useRef<boolean | null>(null);
	const mounted = useRef(false);

	const request = useCallback((visible = true, trailing = true): Promise<void> => {
		if (!mounted.current) return Promise.resolve();
		if (!active.current || trailing) pending.current = visible || pending.current === true;
		if (active.current) return active.current;

		// Publish the promise before calling the loader, even if it throws synchronously.
		active.current = Promise.resolve().then(async () => {
			try {
				while (pending.current !== null) {
					const showLoading = pending.current;
					pending.current = null;
					try {
						await latest.current(showLoading);
					} catch (error) {
						// Loaders own user-facing errors; keep draining and report unexpected failures.
						console.error(error);
					}
				}
			} finally {
				active.current = null;
			}
		});
		return active.current;
	}, []);

	useEffect(() => {
		mounted.current = true;
		let timer: number | undefined;
		let cancelled = false;

		const scheduleNext = () => {
			window.clearTimeout(timer);
			if (cancelled || document.visibilityState === "hidden") return;
			timer = window.setTimeout(() => { void run(); }, ms);
		};

		const run = async () => {
			window.clearTimeout(timer);
			if (document.visibilityState === "hidden") return;
			await request(false, false);
			scheduleNext();
		};

		const onWake = () => { void run(); };
		document.addEventListener("visibilitychange", onWake);
		window.addEventListener("focus", onWake);
		scheduleNext();

		return () => {
			cancelled = true;
			mounted.current = false;
			pending.current = null;
			window.clearTimeout(timer);
			document.removeEventListener("visibilitychange", onWake);
			window.removeEventListener("focus", onWake);
		};
	}, [ms, request]);

	return request;
}

/** Returns `prev` when `next` is structurally identical, so setState bails out of a re-render. */
export function keepIfEqual<T>(prev: T, next: T): T {
	return prev === next || JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
}
