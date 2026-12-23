import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { getImageThumbnail } from "../../lib/ipc";

// Share in-flight work, not resolved asset URLs: the backend can evict its cache,
// and the original can disappear or change between mounts.
const inFlight = new Map<string, Promise<string>>();

function requestThumbnail(key: string, path: string, maxDim: number): Promise<string> {
	const existing = inFlight.get(key);
	if (existing) return existing;
	const pending = Promise.resolve()
		.then(() => getImageThumbnail(path, maxDim))
		.then((value) => convertFileSrc(value))
		.finally(() => inFlight.delete(key));
	inFlight.set(key, pending);
	return pending;
}

/** Undefined while pending or disabled, an empty string on failure. */
export function useImageThumbnail(path: string | undefined, maxDim: number): string | undefined {
	const key = path ? `${maxDim}:${path}` : undefined;
	const [thumbnail, setThumbnail] = useState<{ key: string; src: string }>();
	useEffect(() => {
		setThumbnail(undefined);
		if (!path || key === undefined) return;
		let active = true;
		void requestThumbnail(key, path, maxDim).then(
			(src) => { if (active) setThumbnail({ key, src }); },
			() => { if (active) setThumbnail({ key, src: "" }); },
		);
		return () => { active = false; };
	}, [key, path, maxDim]);
	return thumbnail?.key === key ? thumbnail?.src : undefined;
}
