/**
 * Parser and semver-range selector for Vecway's `CHANGELOG.md` and GitHub Release notes.
 */

export interface ChangelogEntry {
	version: string;
	date?: string;
	body: string;
}

const HEADING_RE =
	/^##\s+\[?v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s+-\s+(.+?))?\s*$/;

interface ParsedSemver {
	major: number;
	minor: number;
	patch: number;
	pre: string[];
}

function parseSemver(raw: string): ParsedSemver | null {
	const cleaned = raw.trim().replace(/^v/i, "");
	const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(cleaned);
	if (!match) return null;
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		pre: match[4] ? match[4].split(".") : [],
	};
}

/** Compare two semantic versions (`> 0` if `a > b`, `< 0` if `a < b`, `0` if equal). */
export function compareSemver(a: string, b: string): number {
	const pa = parseSemver(a);
	const pb = parseSemver(b);
	if (!pa || !pb) return a.localeCompare(b);
	if (pa.major !== pb.major) return pa.major - pb.major;
	if (pa.minor !== pb.minor) return pa.minor - pb.minor;
	if (pa.patch !== pb.patch) return pa.patch - pb.patch;
	if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
	if (pa.pre.length === 0) return 1;
	if (pb.pre.length === 0) return -1;
	const len = Math.max(pa.pre.length, pb.pre.length);
	for (let i = 0; i < len; i++) {
		const xa = pa.pre[i];
		const xb = pb.pre[i];
		if (xa === undefined) return -1;
		if (xb === undefined) return 1;
		const na = /^[0-9]+$/.test(xa) ? Number(xa) : null;
		const nb = /^[0-9]+$/.test(xb) ? Number(xb) : null;
		if (na !== null && nb !== null) {
			if (na !== nb) return na - nb;
		} else if (na !== null) {
			return -1;
		} else if (nb !== null) {
			return 1;
		} else if (xa !== xb) {
			return xa < xb ? -1 : 1;
		}
	}
	return 0;
}

/** Parse `CHANGELOG.md` into version entries (newest-first order preserved or sortable). */
export function parseChangelog(markdown: string): ChangelogEntry[] {
	const lines = markdown.replace(/\r\n/g, "\n").split("\n");
	const entries: ChangelogEntry[] = [];
	let current: { version: string; date?: string; lines: string[] } | null = null;

	const flush = () => {
		if (!current) return;
		const body = current.lines.join("\n").trim();
		if (body) {
			entries.push({
				version: current.version,
				...(current.date ? { date: current.date } : {}),
				body,
			});
		}
		current = null;
	};

	for (const line of lines) {
		const m = HEADING_RE.exec(line);
		if (m) {
			flush();
			current = {
				version: m[1],
				date: m[2]?.trim() || undefined,
				lines: [],
			};
			continue;
		}
		if (/^##\s+/.test(line)) {
			// Non-version level-2 heading such as `## [Unreleased]` ends the previous entry.
			flush();
			continue;
		}
		if (current) current.lines.push(line);
	}
	flush();

	return entries;
}

/**
 * Select all changelog entries in `(fromVersion, toVersion]` (newest first).
 * If `fromVersion` is omitted, selects all entries up to `toVersion`.
 */
export function selectChangelogRange(
	entries: readonly ChangelogEntry[],
	fromVersion: string | null | undefined,
	toVersion: string | null | undefined,
): ChangelogEntry[] {
	if (!toVersion?.trim()) return [];
	const toNorm = toVersion.trim().replace(/^v/i, "");
	const fromNorm = fromVersion?.trim().replace(/^v/i, "") || null;
	return entries
		.filter((entry) => {
			if (compareSemver(entry.version, toNorm) > 0) return false;
			if (fromNorm && compareSemver(entry.version, fromNorm) <= 0) return false;
			return true;
		})
		.sort((a, b) => compareSemver(b.version, a.version));
}

/** Render one or more changelog entries as Markdown for `<Markdown remote />`. */
export function formatChangelogEntries(entries: readonly ChangelogEntry[]): string {
	return entries
		.map((entry) => {
			const header = entry.date ? `## v${entry.version} (${entry.date})` : `## v${entry.version}`;
			return `${header}\n\n${entry.body}`;
		})
		.join("\n\n---\n\n");
}

/**
 * Extract the "What's New" section from a GitHub Release body (stripping DMG download tables
 * and support footer boilerplate when present).
 */
export function extractReleaseNotesBody(rawNotes: string): string {
	const normalized = rawNotes.replace(/\r\n/g, "\n").trim();
	if (!normalized) return "";
	const marker = /^###\s+.*(?:本次更新|What's New).*$/m.exec(normalized);
	if (!marker) return normalized;
	let rest = normalized.slice(marker.index + marker[0].length).trim();
	const supportIdx = rest.search(/\n---\s*\n+###\s+.*(?:帮助与反馈|Support)/m);
	if (supportIdx >= 0) {
		rest = rest.slice(0, supportIdx).trim();
	}
	return rest || normalized;
}
