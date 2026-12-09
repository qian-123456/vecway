import { useEffect } from "react";
import { BookmarkPlus, X } from "lucide-react";
import { Modal } from "../../components/Modal";
import { toast } from "../../lib/toast";
import { useT } from "../../stores/language";
import { useBacklog } from "./backlogStore";
import { IdeaCaptureBox } from "./IdeaCaptureBox";

export interface QuickCaptureModalProps {
	initialText: string;
	targetSessionId?: string;
	onClose: () => void;
}

/**
 * Lazy-loaded QuickCapture modal body. Loaded only when the user opens
 * quick-capture via shortcut or selection action, keeping `IdeaCaptureBox`
 * and backlog editor dependencies out of the cold-start main bundle.
 */
export function QuickCaptureModal({ initialText, targetSessionId, onClose }: QuickCaptureModalProps) {
	const { t } = useT();

	// An explicit prefill (selection bar) wins; otherwise the persisted unsaved draft is restored.
	useEffect(() => {
		if (initialText) useBacklog.getState().setDraft({ text: initialText });
	}, [initialText]);

	return (
		<Modal
			onClose={onClose}
			size="none"
			backdropClassName="bg-transparent"
			className="w-[510px] max-w-[calc(100vw-32px)] p-3 text-[var(--text)] shadow-2xl"
			ariaLabel={t("backlog.quickCaptureAriaLabel")}
		>
			<div className="mb-1 flex shrink-0 items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold tracking-[-0.018em] text-[var(--text)]">
					<BookmarkPlus className="h-4 w-4 text-[var(--accent)]" />
					<span>{t("backlog.quickCaptureTitle")}</span>
				</div>
				<button
					type="button"
					onClick={onClose}
					title={t("components.closeEsc")}
					aria-label={t("common.close")}
					className="rounded-md p-1 text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
				>
					<X className="h-3.5 w-3.5" />
				</button>
			</div>
			<IdeaCaptureBox
				variant="quick"
				autoFocus
				sessionId={targetSessionId}
				onSubmitted={() => {
					toast.success(t("backlog.quickCaptureSuccess"));
					onClose();
				}}
			/>
		</Modal>
	);
}
