import { compareSemver, formatChangelogEntries, parseChangelog, selectChangelogRange, type ChangelogEntry } from "./changelog";

const CHANGELOG_URL = "https://raw.githubusercontent.com/can1357/oh-my-pi/main/packages/coding-agent/CHANGELOG.md";
const RELEASE_URL = "https://api.github.com/repos/can1357/oh-my-pi/releases/tags/v";
const TTL_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 6000;
interface Cached<T> { value: T; expires: number }
let entriesCache: Cached<ChangelogEntry[]> | null = null;
let entriesFlight: Promise<ChangelogEntry[]> | null = null;
let cacheGeneration = 0;
const releases = new Map<string, Cached<string>>();
const releaseFlights = new Map<string, Promise<string>>();

async function request<T>(url: string, read: (response: Response) => Promise<T>): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
	try {
		const response = await fetch(url, { signal: controller.signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return await read(response);
	} finally {
		clearTimeout(timer);
	}
}

export function fetchOmpChangelogEntries(options?: { force?: boolean }): Promise<ChangelogEntry[]> {
	if (entriesFlight) return entriesFlight;
	if (!options?.force && entriesCache && entriesCache.expires > Date.now()) return Promise.resolve(entriesCache.value);
	const generation = cacheGeneration;
	const flight = request(CHANGELOG_URL, async (response) => {
		const entries = parseChangelog(await response.text()).sort((a, b) => compareSemver(b.version, a.version));
		if (!entries.length) throw new Error("No changelog entries");
		return entries;
	}).then((value) => {
		if (generation === cacheGeneration) entriesCache = { value, expires: Date.now() + TTL_MS };
		return value;
	}).finally(() => {
		if (entriesFlight === flight) entriesFlight = null;
	});
	entriesFlight = flight;
	return flight;
}

function fetchRelease(version: string, force?: boolean): Promise<string> {
	const pending = releaseFlights.get(version);
	if (pending) return pending;
	const cached = releases.get(version);
	if (!force && cached && cached.expires > Date.now()) return Promise.resolve(cached.value);
	const generation = cacheGeneration;
	const flight = request(`${RELEASE_URL}${encodeURIComponent(version)}`, async (response) => {
		const release: { body?: unknown } = await response.json();
		if (typeof release.body !== "string" || !release.body.trim()) throw new Error("Empty release notes");
		return release.body.trim();
	}).then((value) => {
		if (generation === cacheGeneration) releases.set(version, { value, expires: Date.now() + TTL_MS });
		return value;
	}).finally(() => {
		if (releaseFlights.get(version) === flight) releaseFlights.delete(version);
	});
	releaseFlights.set(version, flight);
	return flight;
}

export async function fetchOmpChangelogRange(
	fromVersion: string | null | undefined,
	toVersion: string | null | undefined,
	options?: { force?: boolean },
): Promise<{ entries: ChangelogEntry[]; markdown: string } | null> {
	const target = toVersion?.trim().replace(/^v/i, "");
	if (!target || (fromVersion && compareSemver(target, fromVersion) <= 0)) return null;
	try {
		const entries = await fetchOmpChangelogEntries(options);
		const range = selectChangelogRange(entries, fromVersion, target);
		if (range.length && entries.some((entry) => compareSemver(entry.version, target) === 0)) {
			return { entries: range, markdown: formatChangelogEntries(range) };
		}
	} catch {
		// A release tag can still be reachable when the raw changelog is unavailable.
	}
	try {
		const body = await fetchRelease(target, options?.force);
		return { entries: [{ version: target, body }], markdown: `## v${target}\n\n${body}` };
	} catch {
		return null;
	}
}

export function resetOmpChangelogCache(): void {
	++cacheGeneration;
	entriesCache = null;
	entriesFlight = null;
	releases.clear();
	releaseFlights.clear();
}
