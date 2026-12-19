/** Write only the edited draft, synchronously, so native exit does not need a WebView event. */
export function draftTextStorage(namespace: string) {
	const prefix = `${namespace}:`;
	return {
		load(): ReadonlyMap<string, unknown> {
			const entries = new Map<string, unknown>();
			try {
				const storage = globalThis.localStorage;
				if (!storage) return entries;
				const raw = storage.getItem(namespace);
				if (raw) {
					try {
						const legacy: unknown = JSON.parse(raw);
						if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
							for (const [id, value] of Object.entries(legacy)) entries.set(id, value);
						}
					} catch { /* Preserve newer entries even if the old map is corrupted. */ }
				}
				const migrated = new Set<string>();
				for (let i = 0; i < storage.length; i++) {
					const key = storage.key(i);
					if (!key?.startsWith(prefix)) continue;
					const id = key.slice(prefix.length);
					try {
						entries.set(id, JSON.parse(storage.getItem(key) ?? "null"));
						migrated.add(id);
					} catch { /* A bad record must not block the rest. */ }
				}
				if (raw) {
					// Keep the old map until the new keys are complete, including when quota is hit.
					for (const [id, value] of entries) {
						if (!migrated.has(id)) storage.setItem(prefix + id, JSON.stringify(value));
					}
					storage.removeItem(namespace);
					for (const id of migrated) if (entries.get(id) === null) storage.removeItem(prefix + id);
				}
			} catch { /* Storage unavailable; leave the draft editable in memory. */ }
			return entries;
		},
		write(id: string, value: unknown): void {
			try {
				const storage = globalThis.localStorage;
				// A deletion must shadow any old value if migration could not yet finish.
				if (value === null && !storage.getItem(namespace)) storage.removeItem(prefix + id);
				else storage.setItem(prefix + id, JSON.stringify(value));
			} catch { /* Storage unavailable; leave the draft editable in memory. */ }
			},
	};
}
