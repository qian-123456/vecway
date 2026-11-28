/** OMP's text-addressed queue mutations must resolve their FIFO target only
 * after the previous mutation has reconciled its response and local echo. */
const pending = new Map<string, Promise<void>>();

export function serializeOmpQueueMutation<T>(
	sessionId: string, action: () => Promise<T>, release?: Promise<void>,
): Promise<T> {
	const previous = pending.get(sessionId);
	const result = previous ? previous.then(action, action) : action();
	const finished = result.then(() => {}, () => {});
	// A timed-out Stop must release its reservation so the user can retry even
	// if that RPC never answers. Ordinary text-addressed removals remain serial.
	const settled = release ? Promise.race([finished, release]) : finished;
	pending.set(sessionId, settled);
	void settled.then(() => { if (pending.get(sessionId) === settled) pending.delete(sessionId); });
	return result;
}
