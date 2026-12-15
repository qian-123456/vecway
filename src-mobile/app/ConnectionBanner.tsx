import { CloudOff, KeyRound } from "lucide-react";
import { useRef, useState, type ReactNode, type Ref } from "react";
import { errorMessage } from "../core/api";
import { getNativeBridge, isNativeApp, nativeHaptic, notifyNativeConnectionStatus } from "../core/nativeBridge";
import { reconnectEvents } from "../core/sse";
import { useConnection } from "../core/stores/connection";
import { useSessions } from "../core/stores/sessions";
import { AnchoredPopover } from "../ui/AnchoredPopover";
import { Spinner } from "../ui/Spinner";
import { toast } from "../ui/Toast";

/** Sleek in-flow status strip above route content; collapses to 0px when connected so it never overlaps text. */
function Strip({
	role,
	tone,
	icon,
	text,
	detail,
	action,
	onAction,
	actionRef,
}: {
	role: "alert" | "status";
	tone: "warn" | "danger";
	icon: ReactNode;
	text: string;
	detail?: string | null;
	action: string;
	onAction: () => void;
	actionRef?: Ref<HTMLButtonElement>;
}) {
	const [detailOpen, setDetailOpen] = useState(false);
	return (
		<div
			className={`m-top-banner pointer-events-none shrink-0 border-b ${
				tone === "danger"
					? "border-m-danger/20 bg-m-danger-bg text-m-danger"
					: "border-m-warn-border bg-m-warn-bg text-m-warn"
			}`}
			style={{
				paddingTop: "var(--m-safe-top)",
				paddingLeft: "max(12px, var(--m-safe-left))",
				paddingRight: "max(12px, var(--m-safe-right))",
			}}
		>
			<div role={role} className="mx-auto max-w-2xl py-0.5 pl-1">
				<div className="flex min-h-11 items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-2 text-m-sm font-medium">
						<span className="shrink-0">{icon}</span>
						<span className="min-w-0">{text}</span>
					</div>
					<div className="flex shrink-0 items-center gap-1">
						{detail && (
							<button
								type="button"
								aria-expanded={detailOpen}
								onClick={() => setDetailOpen((v) => !v)}
								className="pointer-events-auto min-h-11 shrink-0 rounded-m-pill px-2.5 text-m-xs font-medium whitespace-nowrap opacity-85 active:bg-m-surface-hover"
							>
								{detailOpen ? "收起详情" : "详情"}
							</button>
						)}
						<button ref={actionRef} type="button" onClick={onAction} className="pointer-events-auto min-h-11 min-w-11 shrink-0 rounded-m-pill px-3 text-m-sm font-semibold whitespace-nowrap active:bg-m-surface-hover">
							{action}
						</button>
					</div>
				</div>
				{detail && detailOpen && (
					<div className="m-selectable pointer-events-auto max-h-[min(12rem,calc(var(--m-vh,100dvh)*0.3))] overflow-y-auto overscroll-contain pb-2.5 pl-6 text-m-xs whitespace-pre-wrap [overflow-wrap:anywhere] opacity-90">
						{detail}
					</div>
				)}
			</div>
		</div>
	);
}

/** Offline / reconnecting / unpaired (401) indicator with a re-pair guide or native scanner trigger. */
export function ConnectionBanner({ onPaired }: { onPaired?: () => void }) {
	const phase = useConnection((s) => s.phase);
	const error = useConnection((s) => s.error);
	const [guide, setGuide] = useState(false);
	const [pairing, setPairing] = useState(false);
	const repairBtnRef = useRef<HTMLButtonElement>(null);
	const sawClosed = useRef(false);
	if (phase === "closed") sawClosed.current = true;
	if (phase === "open") sawClosed.current = false;

	const handleNativeRepair = async () => {
		const bridge = getNativeBridge();
		if (!bridge || pairing) return;
		setPairing(true);
		try {
			const res = await bridge.openPairScanner();
			if (res.ok) {
				const next = res.status ?? (await bridge.getConnectionStatus());
				useConnection.getState().reset();
				notifyNativeConnectionStatus(next);
				if (!next.paired || next.pinMismatch) return;
				reconnectEvents();
				void useSessions.getState().refresh().catch(() => {});
				nativeHaptic("success");
				onPaired?.();
			} else if (res.error) {
				toast(res.error, { kind: "error" });
			}
		} catch (e) {
			toast(errorMessage(e, "扫码配对失败"), { kind: "error" });
		} finally {
			setPairing(false);
		}
	};

	if (phase === "unauthorized") {
		if (isNativeApp()) {
			return (
				<Strip
					role="alert"
					tone="danger"
					icon={<KeyRound size={16} />}
					text="配对已失效"
					action={pairing ? "配对中" : "重新配对"}
					onAction={() => void handleNativeRepair()}
				/>
			);
		}
		return (
			<>
				<Strip role="alert" tone="danger" icon={<KeyRound size={16} />} text="配对已失效" action="重新配对" onAction={() => setGuide(true)} actionRef={repairBtnRef} />
				<AnchoredPopover
					open={guide}
					onClose={() => setGuide(false)}
					anchorEl={repairBtnRef.current}
					placement="bottom-center"
					title="重新配对"
					maxWidth={320}
					minWidth={240}
				>
					<ol className="m-selectable list-decimal space-y-2.5 px-4 py-3 pl-9 text-m-sm text-m-text-2">
						<li>在电脑上打开 Vecway，进入「设置 → 手机访问」。</li>
						<li>点击「生成二维码」。</li>
						<li>用手机相机扫描二维码，或直接打开配对链接。</li>
						<li>配对成功后这里会自动恢复。</li>
					</ol>
				</AnchoredPopover>
			</>
		);
	}

	const offline = phase === "closed" || (phase === "connecting" && sawClosed.current);
	if (!offline) return null;
	const connecting = phase === "connecting";
	return (
		<Strip
			role="status"
			tone="warn"
			icon={connecting ? <Spinner size={14} /> : <CloudOff size={16} />}
			text={connecting ? "正在重新连接" : "连接已断开"}
			detail={connecting ? null : error}
			action="重试"
			onAction={reconnectEvents}
		/>
	);
}
