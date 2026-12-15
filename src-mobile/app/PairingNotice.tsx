import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../core/api";
import {
	getNativeBridge,
	nativeConnectionHint,
	notifyNativeConnectionStatus,
	type NativeChannel,
	type NativeEndpointStatus,
} from "../core/nativeBridge";
import { reconnectEvents } from "../core/sse";
import { isUnauthorized, useConnection } from "../core/stores/connection";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";

const CHANNEL: Record<NativeChannel, string> = {
	lan_tls: "局域网直连", ipv6_tls: "IPv6 直连", tunnel: "公网域名",
};

/** A successful pairing is usable immediately; naming is optional. */
export function PairingNotice({ nativeStatus }: { nativeStatus?: NativeEndpointStatus | null }) {
	const unauthorized = useConnection((state) => state.phase === "unauthorized");
	const [visible, setVisible] = useState(true);
	const [name, setName] = useState<string | null>(null);
	const [draft, setDraft] = useState("");
	const [editing, setEditing] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [checking, setChecking] = useState(false);
	const [result, setResult] = useState("");
	const probe = useRef<AbortController | null>(null);

	useEffect(() => {
		if (nativeStatus || !visible || unauthorized) return;
		const controller = new AbortController();
		void api<{ name: string }>("GET", "/device", undefined, { signal: controller.signal }).then((device) => {
			setName(device.name);
			setDraft(device.name);
		}).catch((e: unknown) => {
			if (!controller.signal.aborted) setError(errorMessage(e, "无法读取设备名称"));
		});
		return () => controller.abort();
	}, [nativeStatus, visible, unauthorized]);

	useEffect(() => () => probe.current?.abort(), [visible, unauthorized]);

	// Only test the current network, on request. Never change a channel
	// preference or send the browser's credentials to another origin.
	const check = async () => {
		if (checking || isUnauthorized()) return;
		const controller = new AbortController();
		probe.current = controller;
		setChecking(true);
		setResult("");
		try {
			if (nativeStatus) {
				const bridge = getNativeBridge();
				if (!bridge) throw new Error("原生连接不可用");
				const next = await bridge.reprobeConnection();
				if (controller.signal.aborted || isUnauthorized()) return;
				notifyNativeConnectionStatus(next);
				if (!next.paired || next.pinMismatch) return;
				if (!next.activeChannel) {
					setResult("本次检查未能连上电脑，请检查网络和电脑上的 Vecway。");
					return;
				}
				reconnectEvents();
				setResult(`本次检查：${CHANNEL[next.activeChannel]}可用，仅代表检查时的网络。`);
			} else {
				const device = await api<{ name: string }>("GET", "/device", undefined, { signal: controller.signal, timeoutMs: 8000 });
				if (controller.signal.aborted || isUnauthorized()) return;
				if (typeof device?.name !== "string") throw new Error("无法确认设备");
				setResult("本次检查：当前网络可以访问这个网页地址。");
			}
		} catch {
			if (!controller.signal.aborted && !isUnauthorized()) {
				setResult("未能确认连接，请检查网络和电脑上的 Vecway。");
			}
		} finally {
			if (!controller.signal.aborted) setChecking(false);
		}
	};

	const save = async () => {
		if (saving) return;
		setSaving(true);
		setError(null);
		try {
			await api("POST", "/device/name", { name: draft.trim() });
			const device = await api<{ name: string }>("GET", "/device");
			setName(device.name);
			setDraft(device.name);
			setEditing(false);
		} catch (e) {
			setError(errorMessage(e, "保存失败"));
		} finally {
			setSaving(false);
		}
	};
	if (!visible || unauthorized) return null;
	return (
		<section
			aria-label="配对成功"
			className="m-top-banner max-h-[45dvh] shrink-0 overflow-y-auto overscroll-contain border-b border-m-border bg-m-surface text-m-sm text-m-text"
			style={{
				paddingTop: "var(--m-safe-top)",
				paddingLeft: "max(16px, var(--m-safe-left))",
				paddingRight: "max(16px, var(--m-safe-right))",
			}}
		>
			<div className="mx-auto max-w-2xl pb-2.5">
				<div className="-mr-2 flex flex-wrap items-center justify-end">
					<strong role="status" className="mr-auto whitespace-nowrap">
						{nativeStatus ? `已配对 · ${nativeStatus.activeChannel ? CHANNEL[nativeStatus.activeChannel] : "暂未连接"}` : "配对成功"}
					</strong>
					{!editing && (
						<>
							<Button variant="ghost" size="sm" className="px-2!" busy={checking} onClick={() => void check()}>检查连接</Button>
							{!nativeStatus && <Button variant="ghost" size="sm" className="px-2!" onClick={() => setEditing(true)}>修改名称</Button>}
						</>
					)}
					<IconButton icon={<X size={18} />} label="关闭" onClick={() => setVisible(false)} />
				</div>
				{!nativeStatus && <p className="break-words text-m-text-2">{name === null ? (error ? "设备名称暂不可用" : "正在读取设备名称…") : `设备名称：${name}`}</p>}
				<p className="text-m-text-2 text-pretty">
					{nativeStatus ? nativeConnectionHint(nativeStatus) : "网页版只连接当前地址。可切到移动数据后再检查。"}
				</p>
				<p aria-live="polite" className="mt-1 text-pretty empty:hidden">{result}</p>
				{editing && (
					<form onSubmit={(event) => { event.preventDefault(); void save(); }} className="flex flex-wrap items-end gap-2">
						<label className="min-w-32 flex-1">设备名称（可选）<input value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={120} className="mt-1 w-full rounded-m-md bg-m-bg px-3 py-2 text-m-text" /></label>
						<Button type="submit" busy={saving}>保存</Button>
						<Button onClick={() => setEditing(false)}>取消</Button>
					</form>
				)}
				{error && <p role="alert" className="mt-2 break-words text-m-danger">{error}</p>}
			</div>
		</section>
	);
}
