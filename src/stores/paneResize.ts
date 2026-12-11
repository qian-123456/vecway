type PaneResizePhase = "start" | "preview" | "end";
type PaneResizeListener = (phase: PaneResizePhase) => void;

const listeners = new Set<PaneResizeListener>();

// Each preview runs after the shell changes its widths, before the browser paints.
export function notifyPaneResize(phase: PaneResizePhase): void {
	for (const listener of listeners) listener(phase);
}

export function subscribePaneResize(listener: PaneResizeListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
