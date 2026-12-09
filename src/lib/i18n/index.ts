import { PRELOADED_DICTS } from "virtual:i18n-test-preload";
import { DEFAULT_LOCALE, type Locale } from "./types";

export * from "./types";
export { defineMessages } from "./define";

const EMPTY_DICT: ReadonlyMap<string, string> = new Map();
const loadedDicts: Partial<Record<Locale, Map<string, string>>> = {};
const inflight: Partial<Record<Locale, Promise<ReadonlyMap<string, string>>>> = {};
const localeListeners = new Set<(locale: Locale) => void>();

if (PRELOADED_DICTS) {
	loadedDicts["zh-CN"] = new Map<string, string>(Object.entries(PRELOADED_DICTS["zh-CN"]));
	loadedDicts["en-US"] = new Map<string, string>(Object.entries(PRELOADED_DICTS["en-US"]));
}

function notifyLocaleLoaded(locale: Locale): void {
	for (const listener of localeListeners) {
		try {
			listener(locale);
		} catch {
			// Ignore listener errors so other subscribers still receive notifications.
		}
	}
}

/** True when `locale`'s flattened dictionary is already resident in memory. */
export function isLocaleLoaded(locale: Locale): boolean {
	return loadedDicts[locale] !== undefined;
}

/**
 * Dynamically load a single locale's build-time-split dictionary chunk.
 * Deduplicates concurrent calls; resolves immediately if already loaded.
 */
export function loadLocale(locale: Locale): Promise<ReadonlyMap<string, string>> {
	const existing = loadedDicts[locale];
	if (existing) return Promise.resolve(existing);
	const pending = inflight[locale];
	if (pending) return pending;
	const request = (
		locale === "en-US"
			? import("virtual:i18n-locale/en-US")
			: import("virtual:i18n-locale/zh-CN")
	)
		.then((mod) => {
			const map = new Map<string, string>(Object.entries(mod.default));
			loadedDicts[locale] = map;
			delete inflight[locale];
			notifyLocaleLoaded(locale);
			return map;
		})
		.catch((err) => {
			delete inflight[locale];
			throw err;
		});
	inflight[locale] = request;
	return request;
}

/** Subscribe to notifications when an async locale chunk finishes loading. */
export function onLocaleLoaded(listener: (locale: Locale) => void): () => void {
	localeListeners.add(listener);
	return () => {
		localeListeners.delete(listener);
	};
}

/**
 * Drop the non-active locale's dictionary map (e.g. when Settings closes after
 * bilingual search) so the unused locale does not stay resident in JS heap.
 * No-op in Vitest where both locales are preloaded for synchronous test assertions.
 */
export function unloadSecondaryLocale(activeLocale: Locale): void {
	if (PRELOADED_DICTS) return;
	const secondary: Locale = activeLocale === "zh-CN" ? "en-US" : "zh-CN";
	delete loadedDicts[secondary];
}

/**
 * Flattened dot-path → template, per locale.
 * In Vitest both locales are preloaded eagerly for parity/coverage tests;
 * in production each getter returns the loaded dictionary (or empty until loaded).
 */
export const FLAT_DICTS: Record<Locale, ReadonlyMap<string, string>> = {
	get "zh-CN"(): ReadonlyMap<string, string> {
		return loadedDicts["zh-CN"] ?? EMPTY_DICT;
	},
	get "en-US"(): ReadonlyMap<string, string> {
		return loadedDicts["en-US"] ?? EMPTY_DICT;
	},
};

/**
 * Replace placeholders like `{name}` or `{count}` with values.
 */
export function interpolate(template: string, params?: Record<string, string | number>): string {
	if (!params) return template;
	return template.replace(/\{([a-zA-Z0-9_-]+)\}/g, (match, key: string) => {
		const val = params[key];
		return val != null ? String(val) : match;
	});
}

/**
 * Translate a key into the target locale string, falling back to DEFAULT_LOCALE,
 * any other loaded locale, and finally the raw key name. Synchronous by design:
 * `main.tsx` awaits `loadLocale(activeLocale)` before mounting React.
 *
 * @param key Dot-notated key path, e.g. "common.confirm" or "settings.appearance.title"
 * @param params Optional replacement variables for `{param}` tokens
 * @param locale Explicit locale override; defaults to DEFAULT_LOCALE ("zh-CN")
 */
export function t(
	key: string,
	params?: Record<string, string | number>,
	locale: Locale = DEFAULT_LOCALE,
): string {
	const pattern =
		loadedDicts[locale]?.get(key) ??
		loadedDicts[DEFAULT_LOCALE]?.get(key) ??
		(locale !== "en-US" ? loadedDicts["en-US"]?.get(key) : loadedDicts["zh-CN"]?.get(key));
	return pattern === undefined ? key : interpolate(pattern, params);
}
