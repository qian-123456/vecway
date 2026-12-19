// Session-local navigation metadata only. Never persist DOM nodes or quoted text.
export interface ReadingPosition {
	atBottom: boolean;
	distanceFromBottom: number;
	anchorItemId?: string | null;
	savedAt?: number;
	point?: {
		rowKey: string | null;
		messageId: string | null;
		top: number;
		start?: number;
		end?: number;
		dy: number;
	};
}

const STORAGE_KEY = "vecway.readingPositions.v1";
const MAX_AGE = 2 * 24 * 60 * 60_000;
const MAX_POSITIONS = 64;

function fresh(value: ReadingPosition, now: number): boolean {
	return typeof value.savedAt === "number" && value.savedAt <= now && now - value.savedAt < MAX_AGE;
}

function readPositions(now: number): Map<string, ReadingPosition> {
	const positions = new Map<string, ReadingPosition>();
	try {
		const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
		if (!raw) return positions;
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return positions;
		for (const pair of parsed) {
			if (!Array.isArray(pair)) continue;
			const [id, value] = pair;
			if (typeof id !== "string" || !value || !fresh(value, now) || value.atBottom !== false ||
				!Number.isFinite(value.distanceFromBottom) || value.distanceFromBottom < 0 ||
				(value.anchorItemId != null && typeof value.anchorItemId !== "string")) continue;
			const p = value.point;
			if (p && (!Number.isFinite(p.top) || !Number.isFinite(p.dy) ||
				(p.messageId !== null && typeof p.messageId !== "string") ||
				(p.rowKey !== null && typeof p.rowKey !== "string") ||
				(p.start !== undefined && (!Number.isSafeInteger(p.start) || !Number.isSafeInteger(p.end))))) continue;
			positions.set(id, value);
		}
	} catch { /* Storage may be disabled; the live session still retains its anchor. */ }
	return positions;
}

export function readingPosition(sessionId: string, resident?: ReadingPosition | null): ReadingPosition | undefined {
	const now = Date.now();
	if (resident) return !resident.atBottom && (resident.savedAt === undefined || fresh(resident, now)) ? resident : undefined;
	return readPositions(now).get(sessionId);
}

export function saveReadingPosition(sessionId: string, position: ReadingPosition | null): void {
	const positions = readPositions(Date.now());
	const removed = positions.delete(sessionId);
	if (position && !position.atBottom) positions.set(sessionId, position);
	else if (!removed) return;
	try {
		if (positions.size) globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify([...positions].slice(-MAX_POSITIONS)));
		else globalThis.localStorage?.removeItem(STORAGE_KEY);
	} catch { /* A storage quota must not interrupt navigation. */ }
}
