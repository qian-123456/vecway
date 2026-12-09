import { Suspense, lazy, useEffect } from "react";
import { onQuickCapture } from "../../lib/events";
import { useUi } from "../../stores/ui";

const QuickCaptureModal = lazy(() =>
	import("./QuickCaptureModal").then((m) => ({ default: m.QuickCaptureModal })),
);

/**
 * Global quick-capture trigger. Always mounted with minimal footprint (~1 KB);
 * listens to the global shortcut `quick-capture` and lazily loads the modal body
 * only when `ui.modal?.name === "quick-capture"`.
 */
export function QuickCapture() {
	const modal = useUi((s) => s.modal);
	const openModal = useUi((s) => s.openModal);
	const closeModal = useUi((s) => s.closeModal);

	const isVisible = modal?.name === "quick-capture";
	const initialText = typeof modal?.props?.text === "string" ? modal.props.text : "";
	const targetSessionId = typeof modal?.props?.sessionId === "string" ? modal.props.sessionId : undefined;

	useEffect(() => {
		const unlisten = onQuickCapture(() => {
			openModal("quick-capture");
		});
		return () => {
			void unlisten.then((fn) => fn());
		};
	}, [openModal]);

	if (!isVisible) return null;

	return (
		<Suspense fallback={null}>
			<QuickCaptureModal
				initialText={initialText}
				targetSessionId={targetSessionId}
				onClose={closeModal}
			/>
		</Suspense>
	);
}
