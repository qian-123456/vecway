import { Check, ChevronDown, Image } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ProviderRow } from "../../lib/contracts";
import { errMsg } from "../../lib/dialogs";
import { ompProviderTestImageInput } from "../../lib/ipc";
import { useT } from "../../stores/language";
import { confirmOmpUpdate, useOmpUpdate } from "../../stores/ompUpdate";
import { Button } from "../settings/ui";
import { imageCapabilityRoute, type ImageCapabilitySuggestion as Suggestion } from "./imageCapabilities";
import { useProviders } from "./store";
import { setImageCapabilityIgnored, saveImageCapabilityOverrides, useImageCapabilityGroups, useImageCapabilityState } from "./useImageCapabilities";

const providerLabel = (provider: ProviderRow) => provider.displayName && provider.displayName !== provider.id
	? `${provider.displayName} (${provider.id})`
	: provider.id;

type ProbeTarget = Pick<Suggestion, "provider" | "modelId">;
type ProbeState = "queued" | "running" | "supported" | "inconclusive" | "failed" | "skipped";
const probeKey = ({ provider, modelId }: ProbeTarget) => JSON.stringify([provider.id, modelId, ...imageCapabilityRoute(provider, modelId)]);
const canProbe = ({ enabled, testable }: ProviderRow) => enabled && testable;

function useReviewProbes() {
	const [results, setResults] = useState<ReadonlyMap<string, ProbeState>>(() => new Map());
	const [busy, setBusy] = useState(false);
	const running = useRef(false);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);
	async function run(targets: readonly Suggestion[], supported: (key: string) => void) {
		if (running.current || targets.length === 0) return;
		running.current = true;
		setBusy(true);
		const queue = targets.map(({ provider, modelId, fingerprint }) => ({ fingerprint, providerId: provider.id, modelId, key: probeKey({ provider, modelId }) }));
		setResults((current) => {
			const next = new Map(current);
			for (const { key } of queue) next.set(key, "queued");
			return next;
		});
		const publish = (key: string, status: ProbeState) => setResults((current) => new Map(current).set(key, status));
		try {
			for (const { providerId, modelId, key, fingerprint } of queue) {
				if (!mounted.current) break;
					// Consent is for the displayed route, not a replacement configured while queued.
				const latest = useProviders.getState().rows.find((row) => row.id === providerId);
				if (!latest || !canProbe(latest) || probeKey({ provider: latest, modelId }) !== key) {
					publish(key, "skipped");
					continue;
				}
				publish(key, "running");
				try {
					const result = await ompProviderTestImageInput(providerId, modelId);
					publish(key, result);
					if (result === "supported") supported(fingerprint);
				} catch {
					publish(key, "failed");
				}
			}
		} finally {
			running.current = false;
			setBusy(false);
		}
	}
	return { results, busy, run };
}
const probeStatusMessage: Record<ProbeState, string> = {
	queued: "providers.imageReviewProbeQueued",
	running: "providers.imageReviewProbeRunning",
	supported: "providers.imageReviewProbeSupported",
	inconclusive: "providers.imageReviewProbeInconclusive",
	failed: "providers.imageReviewProbeFailed",
	skipped: "providers.imageReviewProbeSkipped",
};

function ProbeStatus({ state, provider }: { state: ProbeState; provider: ProviderRow }) {
	const { t } = useT();
	return <span role="status" className="min-w-0 break-words text-[var(--text-60)]">{t(probeStatusMessage[state], { provider: providerLabel(provider) })}</span>;
}

type Receipt = { kind: "ignored"; keys: string[] } | { kind: "saved"; items: Suggestion[]; revision: string; verified: boolean };

export function ImageCapabilityReview() {
	const { t } = useT();
	const groups = useImageCapabilityGroups();
	const items = useMemo(() => [...groups.values()].flat(), [groups]);
	const saving = useImageCapabilityState((s) => s.saving);
	const [selected, setSelected] = useState<Set<string> | null>(null);
	const [expanded, setExpanded] = useState<Set<string>>(new Set());
	const [consent, setConsent] = useState<string | null>(null);
	const [receipt, setReceipt] = useState<Receipt | null>(null);
	const [error, setError] = useState<string | null>(null);
	const probes = useReviewProbes();
	const updating = useOmpUpdate(s => s.updating);
	const available = useOmpUpdate(s => Boolean(s.info?.found && !s.error && !s.checking && s.status?.updateAvailable && s.status.latest));
	const locked = saving || probes.busy || updating;
	const single = groups.size === 1;
	const suggestUpdate = available && selected === null && !expanded.size && !consent && !saving;
	const reviewing = !suggestUpdate && (single || selected !== null);
	const chosen = selected ? items.filter(item => selected.has(item.fingerprint)) : items;
	const testable = chosen.filter(item => canProbe(item.provider));
	const signature = JSON.stringify(testable.map(probeKey));
	const title = groups.size === 1 ? t("providers.imageReviewSingle", { model: items[0].modelId }) : t("providers.imageReviewSummary", { count: groups.size });
	const all = chosen.length === items.length;
	const total = new Set(items.map(item => item.provider.id)).size;
	const active = (item: Suggestion) => selected?.has(item.fingerprint) ?? true;
	useEffect(() => {
		if (!items.length && !locked) {
			setSelected(null);
			setConsent(null);
		}
	}, [items.length, locked]);
	useEffect(() => {
		if (!receipt || error || saving) return;
		const timer = window.setTimeout(() => setReceipt(null), 10000);
		return () => window.clearTimeout(timer);
	}, [receipt, error, saving]);

	function select(targets: Suggestion[], checked: boolean) {
		const next = new Set(selected ?? items.map(item => item.fingerprint));
		for (const item of targets) {
			if (checked) next.add(item.fingerprint);
			else next.delete(item.fingerprint);
		}
		setConsent(null);
		setSelected(next);
	}
	function close() {
		setError(null);
		setSelected(null);
		setExpanded(new Set());
		setConsent(null);
	}
	async function apply() {
		setError(null);
		try {
			const result = await saveImageCapabilityOverrides(chosen, null);
			setReceipt({ kind: "saved", items: chosen, ...result });
			close();
		} catch (e) { setError(errMsg(e)); }
	}
	async function undo() {
		if (!receipt) return;
		try {
			if (receipt.kind === "saved") await saveImageCapabilityOverrides(receipt.items, receipt.revision);
			else setImageCapabilityIgnored(receipt.keys, false);
			setReceipt(null);
			setError(null);
		} catch (e) { setError(errMsg(e)); }
	}
	function ignore() {
		try {
			const keys = chosen.map(item => item.fingerprint);
			setImageCapabilityIgnored(keys, true);
			setReceipt({ kind: "ignored", keys });
			close();
		} catch (e) { setError(errMsg(e)); }
	}
	const alert = error && <p role="alert" className="break-words text-xs text-rose-400">{error}</p>;
	return <>
		{receipt && <div role="status" className="flex flex-wrap items-center gap-2 text-xs">
			{(receipt.kind === "ignored" || receipt.verified) && <Check className="h-4 w-4 text-[var(--accent)]" />}
			<span className="min-w-0 flex-1">{receipt.kind === "ignored" ? t("providers.imageReviewIgnored") : receipt.verified ? t("providers.imageReviewSaved", { count: receipt.items.length }) : t("providers.imageReviewUnverified")}</span>
			<Button variant="ghost" disabled={locked} onClick={() => void undo()}>{t("common.undo")}</Button>
		</div>}
		{alert}
		{items.length > 0 && <section className="flex items-start gap-3 rounded-lg bg-amber-500/[0.065] px-3.5 py-3 text-xs" aria-label={title}>
			<Image aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
			<div className="min-w-0 flex-1">
			<h3 className="break-words text-[13px] font-semibold leading-5 text-[var(--text)]">{title}</h3>
			{(suggestUpdate || !single || updating) && <p className="mt-0.5 leading-5 text-[var(--text-muted)]">
				{updating ? t("providers.imageReviewUpdating") : t(suggestUpdate ? "providers.imageReviewUpdateHint" : "providers.imageReviewMismatch", { count: total })}
			</p>}
			{!updating && reviewing && [...groups].map(([model, group]) => {
					const count = group.filter(active).length;
					const open = expanded.has(model);
					return <div key={model} className={single ? "mt-0.5" : "mt-2"}>
						<div className="flex flex-wrap items-center gap-x-1 leading-5 text-[var(--text-muted)]">
							{single ? <span>{t("providers.imageReviewReason")}</span> : <label className="flex min-w-0 flex-1 basis-36 cursor-pointer items-center gap-2 text-[var(--text)]">
								<input type="checkbox" className="accent-[var(--accent)]" aria-label={model} checked={count === group.length} disabled={locked}
									ref={el => { if (el) el.indeterminate = count > 0 && count < group.length; }} onChange={e => select(group, e.target.checked)} />
								<span className="min-w-0 break-all font-medium">{model}</span>
							</label>}
							<button type="button" className="inline-flex items-center gap-0.5 whitespace-nowrap rounded font-medium text-[var(--text)] hover:underline" aria-expanded={open} onClick={() => {
								const next = new Set(expanded);
								if (open) next.delete(model); else next.add(model);
								setExpanded(next);
							}}>{count === group.length ? t("providers.imageReviewCount", { count }) : t("providers.imageReviewProviders", { selected: count, total: group.length })}<ChevronDown className={open ? "h-3 w-3 rotate-180" : "h-3 w-3"} /></button>
						</div>
						{open && <div className={single ? "mt-1" : "mt-1 pl-5"}>{group.map(item => {
							const result = probes.results.get(probeKey(item));
							return <div key={item.fingerprint} className="py-1.5">
								<label className="flex cursor-pointer items-center gap-2.5"><input type="checkbox" className="accent-[var(--accent)]" disabled={locked} checked={active(item)} onChange={e => select([item], e.target.checked)} />
									<span className="min-w-0 break-words">{providerLabel(item.provider)}</span></label>
								{result ? <ProbeStatus state={result} provider={item.provider} /> : !canProbe(item.provider) && <span className="text-[var(--text-muted)]">{t("providers.imageReviewUnavailable")}</span>}
							</div>;
						})}</div>}
					</div>;
				})}
			{updating ? null : consent === signature && testable.length > 0 ? <div className="mt-3 space-y-2 leading-relaxed">
				<p>{t("providers.imageReviewBulkProbeCost", { count: testable.length })}</p>
				<div className="flex flex-wrap items-center gap-2">
					<Button variant="ghost" onClick={() => setConsent(null)}>{t("common.cancel")}</Button>
					<Button variant="primary" onClick={() => {
						setConsent(null);
						setExpanded(new Set(testable.map(i => i.modelId)));
						setSelected(new Set());
						void probes.run(testable, key => setSelected(current => current && new Set(current).add(key)));
					}}>{t("providers.imageReviewRunBulkProbe")}</Button>
				</div>
			</div> : <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
				{suggestUpdate ? <>
					<Button variant="primary" onClick={() => void confirmOmpUpdate()}>{t("providers.imageReviewUpdate")}</Button>
					<Button onClick={() => select(items, true)}>{t("providers.imageReviewDirect")}</Button>
				</> : reviewing ? <>
					<Button variant="primary" loading={saving} disabled={locked || !chosen.length} onClick={() => void apply()}>
						{single && all ? t("providers.imageReviewEnable") : t(all ? "providers.imageReviewAll" : "providers.imageReviewEnableSelected", { count: chosen.length })}
					</Button>
					{testable.length > 0 && <Button disabled={locked} onClick={() => setConsent(signature)}>{t("providers.imageReviewTestSelected")}</Button>}
				</> : <Button variant="primary" disabled={locked} onClick={() => select(items, true)}>{t("providers.imageReviewCheck")}</Button>}
				{!single && reviewing ? <Button variant="ghost" disabled={locked} onClick={close}>{t("providers.imageReviewCollapse")}</Button>
					: <Button variant="ghost" disabled={locked || !chosen.length} onClick={ignore}>{t("providers.imageReviewIgnore")}</Button>}
			</div>}
			</div>
		</section>}
	</>;
}
