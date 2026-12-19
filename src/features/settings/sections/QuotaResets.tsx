import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { confirmDialog } from "../../../lib/dialogs";
import { ompResetList, ompResetRedeem } from "../../../lib/ipc";
import {
	isEmptyResetStock, resetCredit, resetIdentityContradicts, resetInventoryStock,
	type ResetAccount, type ResetCredit, type ResetIdentity, type ResetOutcome, type ResetStock,
} from "../../../lib/quotaResets";
import { toast } from "../../../lib/toast";
import { useT } from "../../../stores/language";
import { Button, IconButton } from "../ui";

function windows(ids?: string[]) {
	return ids?.map((id) => id.trim().replace(/^(anthropic|stencil|openai-codex):/, "").replaceAll(":", " ").trim())
		.filter(Boolean).join(", ");
}

interface ResetInventoryState {
	open?: string;
	inventory?: { accounts: Map<number, ResetAccount | null>; generatedAt: number };
	failed: boolean;
	pending?: "list" | "redeem";
	notices: ReadonlyMap<number, { account: ResetAccount; result: ResetOutcome }>;
	load: () => Promise<void>;
	toggle: (row: string) => void;
	redeem: (account: ResetAccount, token: string, message: string, signal: AbortSignal) => Promise<void>;
}

function useResetInventory(providerId: string, reportSnapshot: object | undefined, onRefresh: () => Promise<void> | void): ResetInventoryState {
	const { t } = useT();
	const [open, setOpen] = useState<string>();
	// null marks a duplicate, not a zero balance or a missing credential.
	const [inventory, setInventory] = useState<ResetInventoryState["inventory"]>();
	const [failed, setFailed] = useState(false);
	const [pending, setPending] = useState<"list" | "redeem">();
	const [notices, setNotices] = useState<ResetInventoryState["notices"]>(() => new Map());
	const lastReportSnapshot = useRef(reportSnapshot);
	const busy = useRef(false);
	const mounted = useRef(false);
	useLayoutEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);

	const load = useCallback(async () => {
		if (busy.current) return;
		busy.current = true;
		setPending("list");
		setFailed(false);
		try {
			const list = await ompResetList(providerId);
			if (!mounted.current) return;
			const accounts = new Map<number, ResetAccount | null>();
			for (const account of list.accounts) {
				const id = account.credentialId;
				if (account.provider !== providerId || !Number.isSafeInteger(id) || id <= 0) continue;
				accounts.set(id, accounts.has(id) ? null : account);
			}
			setInventory({ accounts, generatedAt: list.generatedAt });
		} catch {
			if (mounted.current) setFailed(true);
		} finally {
			busy.current = false;
			if (mounted.current) setPending(undefined);
		}
	}, [providerId]);
	useEffect(() => {
		if (pending || lastReportSnapshot.current === reportSnapshot) return;
		lastReportSnapshot.current = reportSnapshot;
		if (inventory || failed || open) void load();
	}, [reportSnapshot, inventory, failed, open, pending, load]);
	const toggle = (row: string) => {
		if (busy.current) return;
		if (open === row) {
			setOpen(undefined);
		} else {
			setOpen(row);
			void load();
		}
	};
	const redeem = async (account: ResetAccount, token: string, message: string, signal: AbortSignal) => {
		if (busy.current) return;
		busy.current = true;
		setPending("redeem");
		let applied = false;
		try {
			const confirmed = await confirmDialog(message, {
				title: t("quotaResets.confirmTitle"), okLabel: t("quotaResets.confirmUse"), danger: true,
				signal,
			});
			if (!confirmed || !mounted.current || signal.aborted) return;
			const result = await ompResetRedeem({ token, confirmed: true })
				.catch((): ResetOutcome => ({ status: "unknown" }));
			applied = result.status === "applied";
			if (mounted.current) {
				setInventory(undefined); // Never reuse a confirmation, even on transport failure.
				setNotices((current) => new Map(current).set(account.credentialId, { account, result }));
			}
			if (result.status !== "unknown" && (!mounted.current || signal.aborted)) {
				const text = t(`quotaResets.${result.status}`);
				if (applied) toast.success(text);
				else toast.error(text);
			}
		} finally {
			busy.current = false;
			if (mounted.current) setPending(undefined);
		}
		if (applied) {
			if (mounted.current) void load();
			await onRefresh();
		}
	};
	return { open, inventory, failed, pending, notices, load, toggle, redeem };
}

const ResetInventory = createContext<ResetInventoryState | null>(null);

export function QuotaResetInventory({ providerId, reportSnapshot, onRefresh, children }: {
	providerId: string;
	reportSnapshot?: object;
	onRefresh: () => Promise<void> | void;
	children: ReactNode;
}) {
	const inventory = useResetInventory(providerId, reportSnapshot, onRefresh);
	if (!["openai-codex", "anthropic", "stencil"].includes(providerId)) return children;
	return <ResetInventory.Provider value={inventory}>{children}</ResetInventory.Provider>;
}

export function QuotaResets({
	rowKey, credentialId, identity, label, reportStock, reportFetchedAt, resetOutcomeUnknown,
	renderSummary = (controls) => controls,
}: {
	rowKey: string;
	credentialId?: number;
	identity?: ResetIdentity;
	label: string;
	reportStock?: ResetStock;
	reportFetchedAt?: number;
	resetOutcomeUnknown?: boolean;
	/** Place the optional entry without including notices or expanded details. */
	renderSummary?: (entry: ReactElement | null) => ReactNode;
}) {
	const { t, locale } = useT();
	const state = useContext(ResetInventory);
	const panelId = useId();
	const inventory = state?.inventory;
	const currentInventory = inventory && !(reportStock?.availableCount != null
		&& reportFetchedAt !== undefined && inventory.generatedAt < reportFetchedAt) ? inventory : undefined;
	const candidate = credentialId === undefined ? undefined : currentInventory?.accounts.get(credentialId);
	const email = identity?.email?.trim().toLowerCase();
	const accountId = identity?.accountId?.trim();
	const orgId = identity?.orgId?.trim();
	const candidateEmail = candidate?.email?.trim().toLowerCase();
	const candidateAccountId = candidate?.accountId?.trim();
	// The credential ID is the only lookup key. Contradictory identity hints
	// invalidate the match instead of displaying another account's inventory.
	const conflict = candidate && ((email && candidateEmail && email !== candidateEmail)
		|| (accountId && candidateAccountId && accountId !== candidateAccountId)
		|| (orgId && orgId !== candidate.orgId?.trim()));
	const matched = conflict ? undefined : candidate;
	// Invalidate the confirmation if this row disappears or changes identity while it is open.
	const confirmation = useRef<AbortController | null>(null);
	useLayoutEffect(() => () => {
		confirmation.current?.abort();
		confirmation.current = null;
	}, [rowKey, credentialId, label, email, accountId, orgId, matched]);
	if (!state) return renderSummary(null);
	const { failed, pending, toggle, load, redeem } = state;
	const open = state.open === rowKey;
	const attempt = credentialId === undefined ? undefined : state.notices.get(credentialId);
	const notice = attempt && !conflict
		&& !resetIdentityContradicts(attempt.account, matched ?? identity ?? {}) ? attempt.result : undefined;
	const unmatched = credentialId === undefined || (currentInventory && !matched);
	const queryFailed = failed || matched?.error != null;
	const reported = credentialId === undefined ? undefined : reportStock;
	const stock = currentInventory && (candidate !== undefined || !isEmptyResetStock(reported))
		? resetInventoryStock(matched)
		: !failed || isEmptyResetStock(reported) ? reported : undefined;
	const unknownOutcome = (credentialId !== undefined && resetOutcomeUnknown) || notice?.status === "unknown" || matched?.blocked === "unknown";
	const empty = isEmptyResetStock(stock);
	const result = unknownOutcome ? "unknown" : open ? notice?.status : undefined;
	const outcome = result && <p role={result === "unknown" ? "alert" : "status"}
		className={`text-[11px] [overflow-wrap:anywhere] ${result === "applied" ? "text-[var(--text-muted)]" : "text-[var(--status-error)]"}`}>
		{t(result === "applied" && empty ? "quotaResets.appliedEmpty" : `quotaResets.${result}`)} {notice?.message}
	</p>;
	if (empty) return <>{renderSummary(null)}{outcome}</>;
	const account = open && !queryFailed ? matched : undefined;
	const selected = account ? resetCredit(account) : undefined;
	const token = account && !account.blocked && !unknownOutcome && account.token;
	const count = stock?.availableCount;
	const entryLabel = queryFailed ? t("quotaResets.accountFailed")
		: count == null ? t("quotaResets.show") : t("quotaResets.entryCount", { count });
	const counts = open && !queryFailed && stock ? [
		count != null && t("quotaResets.saved", { count }),
		stock.redeemableCount != null && t("quotaResets.usable", { count: stock.redeemableCount }),
	].filter(Boolean).join(" · ") : "";
	const date = (iso?: string) => {
		if (!iso || !Number.isFinite(Date.parse(iso))) return null;
		return new Date(iso).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
	};
	const soonest = date(account?.soonestExpiry);
	const coverage = (credit: ResetCredit) => {
		const scope = windows(credit.clears);
		return scope ? t("quotaResets.scope", { scope }) : null;
	};
	const describe = (credit: ResetCredit) => {
		const expires = date(credit.expiresAt);
		const blocking = windows(credit.blocking);
		return [
			credit.title?.trim() || credit.program?.trim(),
			credit.remainingCount != null && t("quotaResets.remaining", { count: credit.remainingCount }),
			coverage(credit),
			expires && t("quotaResets.expiry", { date: expires }),
			credit.requiresLimit && t("quotaResets.requiresLimit"),
			blocking && t("quotaResets.blocking", { scope: blocking }),
			credit.usable === false && t("quotaResets.unavailable"),
		].filter(Boolean).join(" · ");
	};
	const selectedDetails = selected && describe(selected);
	const others = account?.credits.flatMap((credit) => {
		if (credit === selected || credit.status === "redeemed" || credit.status === "expired") return [];
		const details = describe(credit);
		return details ? [details] : [];
	});

	const useOne = (credit: ResetCredit) => {
		if (!account || !token) return;
		const { signal } = (confirmation.current ??= new AbortController());
		const target = [
			`${account.provider}/${account.credentialId}`,
			account.email?.trim(),
			account.accountId?.trim(),
			account.orgId && account.orgName?.trim(),
			account.orgId?.trim(),
		].filter(Boolean).join(" · ");
		void redeem(
			account, token,
			t("quotaResets.confirm", {
				account: t("quotaResets.confirmAccount", { label, target }),
				counts,
				scope: coverage(credit) ?? t("quotaResets.scopeUnknown"),
			}),
			signal,
		);
	};

	return (
		<>
			{renderSummary(
				<Button
					size="sm" variant="ghost" className="max-w-full text-start tabular-nums"
					aria-expanded={open} aria-controls={open ? panelId : undefined} disabled={!!pending}
					onClick={() => toggle(rowKey)}
				>
					<span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{entryLabel}</span>
					{open ? <ChevronDown aria-hidden="true" className="size-3 shrink-0" /> : <ChevronRight aria-hidden="true" className="size-3 shrink-0" />}
				</Button>,
			)}
			{outcome}
			{open && <div id={panelId} className="space-y-1 ps-2 text-[11px] tabular-nums text-[var(--text-muted)] [overflow-wrap:anywhere]" aria-live="polite">
				{pending === "list" && <p>{t("quotaResets.checking")}</p>}
				{failed && <p role="alert">{t("quotaResets.listFailed")}</p>}
				{unmatched && <p>{t("quotaResets.noAccountMatch")}</p>}
				{matched?.error && <p role="alert">{matched.error}</p>}
				{counts ? <p>{counts}</p> : !pending && !queryFailed && !unmatched && !matched?.blocked && <p>{t("quotaResets.accountUnknown")}</p>}
				{account && <>
					{soonest && account.soonestExpiry !== selected?.expiresAt && <p>{t("quotaResets.soonest", { date: soonest })}</p>}
					{selectedDetails && <p>{selectedDetails}</p>}
					{others?.length === 1 && <p>{others[0]}</p>}
					{others && others.length > 1 && <details>
						<summary className="cursor-pointer">{t("quotaResets.other", { count: others.length })}</summary>
						{others.map((details, index) => <p key={index}>{details}</p>)}
					</details>}
				</>}
				{matched?.unavailableReason && <p>{matched.unavailableReason}</p>}
				{matched?.blocked && matched.blocked !== "unknown" && <p>{t(`quotaResets.${matched.blocked}`)}</p>}
				<div className="flex flex-wrap items-center gap-2">
					{token && selected && (
						<Button size="sm" variant="ghost" disabled={!!pending} loading={pending === "redeem"}
							onClick={() => useOne(selected)}>{t("quotaResets.use")}</Button>
					)}
					<IconButton size="sm" icon={RefreshCw} label={t("quotaResets.refresh")} disabled={!!pending} onClick={() => void load()} />
				</div>
			</div>}
		</>
	);
}
