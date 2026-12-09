/**
 * On-demand loader for full OMP settings metadata (`ompConfigMeta` + `ompPlacement`)
 * used by Settings search and in-page search highlighting.
 *
 * Keeping this behind dynamic `import()` keeps ~257 KB of curated OMP titles,
 * Chinese descriptions, and option tables out of the initial SettingsOverlay chunk
 * until the user opens an OMP section or searches inside Settings.
 */

import type { Locale } from "../../lib/i18n";

export interface OmpSearchMeta {
	ompConfigTitle(key: string, locale?: Locale): string;
	ompConfigDescription(key: string, fallback?: string, locale?: Locale): string;
	ompSearchTerms(key: string, locale?: Locale): string[];
}

let cachedMeta: OmpSearchMeta | null = null;
let inflight: Promise<OmpSearchMeta> | null = null;

export function getLoadedOmpSearchMeta(): OmpSearchMeta | null {
	return cachedMeta;
}

export function loadOmpSearchMeta(): Promise<OmpSearchMeta> {
	if (cachedMeta) return Promise.resolve(cachedMeta);
	if (inflight) return inflight;
	const request = Promise.all([import("./ompConfigMeta"), import("./ompPlacement")])
		.then(([metaMod, placementMod]) => {
			const loaded: OmpSearchMeta = {
				ompConfigTitle: metaMod.ompConfigTitle,
				ompConfigDescription: metaMod.ompConfigDescription,
				ompSearchTerms: placementMod.ompSearchTerms,
			};
			cachedMeta = loaded;
			inflight = null;
			return loaded;
		})
		.catch((err) => {
			inflight = null;
			throw err;
		});
	inflight = request;
	return request;
}

/** Release temporary Settings-only references when Settings closes. */
export function clearSettingsRuntimeCaches(): void {
	cachedMeta = null;
	inflight = null;
}
