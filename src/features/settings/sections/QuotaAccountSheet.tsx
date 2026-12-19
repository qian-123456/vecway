/**
 * Dialog listing every bound account of a multi-account quota provider.
 */
import { CheckCircle2, Clock, LogIn, LogOut, Plus, RefreshCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../../stores/language";
import { createPortal } from "react-dom";
import type {
	OmpUsageAccountWithoutUsage,
	OmpUsageLimit,
	OmpUsageProviderReport,
} from "../../../lib/contracts";
import { useEscapeKey } from "../../../lib/hooks";
import { oauthLoginProviders, oauthLogout } from "../../../lib/ipc";
import { confirmDialog, errMsg } from "../../../lib/dialogs";
import { toast } from "../../../lib/toast";
import { OauthLoginDialog } from "../../providers/OauthLoginDialog";
import { Button, IconButton } from "../ui";
import { ProviderBrandLogo } from "./ProviderBrandLogo";
import {
	type ProviderBrandConfig,
	dedupeLimits,
	formatRelativeTime,
	limitIsExhausted,
	localizeQuotaLabel,
	quotaAccountDetails,
	quotaAccountIdentity,
	quotaAmounts,
	quotaBalance,
	quotaLimitKey,
	quotaResetText,
	quotaWindowDuration,
} from "./quotaHelpers";
import { QuotaResetInventory, QuotaResets } from "./QuotaResets";

export interface AccountSheetProvider {
	providerId: string;
	brand: ProviderBrandConfig;
	reports: OmpUsageProviderReport[];
	unmetered: OmpUsageAccountWithoutUsage[];
}

export interface QuotaAccountSheetProps {
	isOpen: boolean;
	onClose: () => void;
	provider: AccountSheetProvider | null;
	now: number;
	refreshing: boolean;
	/** Last quota fetch failure; shown so a failed 刷新用量 is not silent. */
	error?: string | null;
	/** Re-fetches the usage report (same call as the dashboard header 刷新). */
	onRefresh: () => Promise<void> | void;
}

const STATUS_TEXT_CLASS = {
	rose: "text-[var(--status-error)] font-semibold",
	amber: "text-[var(--status-warning)] font-semibold",
	neutral: "text-[var(--text-muted)]",
} as const;

/** Label + status row with a 4px capsule track. */
export function QuotaBar({
	label,
	usedPct,
	statusText,
	caption,
	tone,
	brandColor,
	title,
}: {
	label: string;
	usedPct: number | null;
	/** Short right-aligned value, e.g. "已用 49.0%". */
	statusText: string;
	/** Muted line under the bar (reset countdown, pool remainder). */
	caption?: string | null;
	tone: "rose" | "amber" | "neutral";
	brandColor: string;
	title?: string;
}) {
	const fill =
		tone === "rose" ? "var(--status-error)" : tone === "amber" ? "var(--status-warning)" : brandColor;
	const fillWidthPct = usedPct !== null && usedPct > 0 ? Math.min(100, Math.max(1.5, usedPct)) : 0;
	return (
		<div className="space-y-1.5" title={title}>
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
				<span className="min-w-0 break-words font-medium text-[var(--text)]">{label}</span>
				{statusText && (
					<span className={`max-w-full text-right tabular-nums text-[11px] [overflow-wrap:anywhere] ${STATUS_TEXT_CLASS[tone]}`}>
						{statusText}
					</span>
				)}
			</div>
			{usedPct !== null && (
				<div aria-hidden="true" className="h-1 w-full overflow-hidden rounded-full bg-[var(--track-bg)]">
					{fillWidthPct > 0 && (
						<div
							className="h-full rounded-full transition-colors duration-200"
							style={{ width: `${fillWidthPct}%`, backgroundColor: fill }}
						/>
					)}
				</div>
			)}
			{caption ? (
				<div className="text-right text-[11px] text-[var(--text-dim)] [overflow-wrap:anywhere]">{caption}</div>
			) : null}
		</div>
	);
}

function AccountLimitRow({ lim, now }: { lim: OmpUsageLimit; now: number }) {
	const { t } = useT();
	const { usedPct, statusText, remainingText } = quotaAmounts(lim);
	const exhausted = limitIsExhausted(lim, usedPct);
	const showExhaustion = exhausted && lim.window?.id !== "retry-after";
	const color = exhausted
		? "var(--status-error)"
		: (usedPct !== null && usedPct >= 80) || lim.status === "warning"
			? "var(--status-warning)"
			: "var(--status-success)";
	const resetText = quotaResetText(lim.window, now, exhausted, true);
	const fillWidthPct = usedPct !== null && usedPct > 0 ? Math.min(100, Math.max(1.5, usedPct)) : 0;
	const usedText = statusText || (!remainingText && !exhausted ? t("quota.sheet.noUsageData") : null);
	return (
		<li
			className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] [overflow-wrap:anywhere]"
			title={[usedText, remainingText, resetText].filter(Boolean).join(" · ")}
		>
			<span className="max-w-full text-xs font-medium text-[var(--text)]">
				{localizeQuotaLabel(lim.label)}
			</span>
			{(usedPct !== null || usedText) && (
				<span className="inline-flex max-w-full items-center gap-1.5">
					{usedPct !== null && (
						<span aria-hidden="true" className="h-1 w-10 shrink-0 overflow-hidden rounded-full bg-[var(--track-bg)]">
							{fillWidthPct > 0 && (
								<span className="block h-full rounded-full" style={{ width: `${fillWidthPct}%`, backgroundColor: color }} />
							)}
						</span>
					)}
					{usedText && <span className="min-w-0 tabular-nums text-[var(--text-muted)]" style={exhausted && !showExhaustion ? { color } : undefined}>{usedText}</span>}
				</span>
			)}
			{showExhaustion && (
				<span className="max-w-full font-medium" style={{ color }}>{t("quota.helpers.exhaustedBadge")}</span>
			)}
			{remainingText && <span className="max-w-full tabular-nums text-[var(--text-dim)]">{remainingText}</span>}
			{resetText && (
				<span className="max-w-full tabular-nums text-[var(--text-dim)]">{resetText}</span>
			)}
		</li>
	);
}

export function QuotaAccountSheet({
	isOpen,
	onClose,
	provider,
	now,
	refreshing,
	error,
	onRefresh,
}: QuotaAccountSheetProps) {
	const { t } = useT();
	const [loginOpen, setLoginOpen] = useState(false);
	const [oauthIds, setOauthIds] = useState<Set<string>>(new Set());
	const [loggingOutKey, setLoggingOutKey] = useState<string | null>(null);
	const backdropPressedRef = useRef(false);

	const childOpen = loginOpen;
	useEscapeKey(onClose, isOpen && !childOpen);

	useEffect(() => {
		if (!isOpen) return;
		let cancelled = false;
		oauthLoginProviders()
			.then((list) => {
				if (!cancelled) setOauthIds(new Set(list.filter((p) => p.available).map((p) => p.id)));
			})
			.catch(() => {
				if (!cancelled) setOauthIds(new Set());
			});
		return () => {
			cancelled = true;
		};
	}, [isOpen]);

	if (!isOpen || !provider) return null;

	const providerId = provider.providerId;
	const { brand } = provider;
	const totalAccounts = provider.reports.length + provider.unmetered.length;
	const latestFetchedAt = provider.reports.reduce<number | null>(
		(acc, r) => (acc == null || r.fetchedAt > acc ? r.fetchedAt : acc),
		null,
	);
	const canRelogin = oauthIds.has(provider.providerId);
	const selectors = [...provider.reports.map((r) => r.metadata), ...provider.unmetered];
	const reportIdentities = provider.reports.map(quotaAccountIdentity);
	const identities = [...reportIdentities, ...provider.unmetered];
	// A credential mentioned by an aggregate is not unique to any displayed row
	// that also references it. Never fall back to a descriptive identity.
	const credentialRefs = new Map<number, number>();
	for (const identity of selectors) {
		const id = identity?.credentialId;
		const members = Array.isArray(identity?.credentialIds) ? identity.credentialIds : undefined;
		if (id !== undefined && !members?.includes(id)) credentialRefs.set(id, (credentialRefs.get(id) ?? 0) + 1);
		if (members) {
			for (const member of new Set(members)) credentialRefs.set(member, (credentialRefs.get(member) ?? 0) + 1);
		}
	}
	function uniqueCredentialId(identity?: { credentialId?: number; credentialIds?: number[] }) {
		const id = identity?.credentialId;
		const members = identity?.credentialIds;
		if (members !== undefined && (!Array.isArray(members) || members.length !== 1 || members[0] !== id)) return undefined;
		return id !== undefined && Number.isSafeInteger(id) && id > 0 && credentialRefs.get(id) === 1 ? id : undefined;
	}
	function logoutSelector(identity: { email?: string; accountId?: string } | undefined): { email?: string; accountId?: string } | null {
		// Do not offer per-account sign-out for ambiguous displayed identities.
		// The native command also checks the entire credential store for uniqueness.
		const email = identity?.email?.trim();
		const emailKey = email?.toLowerCase();
		const accountId = identity?.accountId?.trim();
		if (!email && !accountId) return null;
		let emailMatches = 0;
		let accountMatches = 0;
		let pairMatches = 0;
		for (const selector of selectors) {
			const sameEmail = emailKey !== undefined && selector?.email?.trim().toLowerCase() === emailKey;
			const sameAccount = accountId !== undefined && selector?.accountId?.trim() === accountId;
			if (sameEmail) emailMatches++;
			if (sameAccount) accountMatches++;
			if (sameEmail && sameAccount) pairMatches++;
		}
		// OMP stores email first for org-scoped providers, account ID first otherwise.
		const emailFirst = ["anthropic", "openai-codex", "devin", "factory-droid"].includes(providerId);
		if (emailFirst && emailMatches === 1) return { email };
		if (accountMatches === 1) return { accountId };
		if (emailMatches === 1) return { email };
		return pairMatches === 1 ? { email, accountId } : null;
	}
	const handleLogout = async (
		accountKey: string,
		label: string,
		email?: string | null,
		accountId?: string | null,
	) => {
		if (loggingOutKey) return;
		const ok = await confirmDialog(
			t("quota.sheet.logoutConfirm", { label }),
			{ title: t("quota.sheet.logout"), danger: true, okLabel: t("quota.sheet.logout") },
		);
		if (!ok) return;
		setLoggingOutKey(accountKey);
		try {
			await oauthLogout(provider.providerId, email, accountId);
			toast.success(t("quota.sheet.logoutSuccess", { label }));
			if (totalAccounts <= 1) onClose();
			await onRefresh();
		} catch (err) {
			toast.error(errMsg(err));
		} finally {
			setLoggingOutKey(null);
		}
	};
	const handleLogoutAll = async () => {
		if (loggingOutKey) return;
		const ok = await confirmDialog(
			t("quota.sheet.logoutAllConfirm", { brand: brand.name }),
			{ title: t("quota.sheet.logoutAll"), danger: true, okLabel: t("quota.sheet.logoutAll") },
		);
		if (!ok) return;
		setLoggingOutKey("all");
		try {
			await oauthLogout(provider.providerId, null, null, true);
			toast.success(t("quota.sheet.logoutAllSuccess", { brand: brand.name }));
			onClose();
			await onRefresh();
		} catch (err) {
			toast.error(errMsg(err));
		} finally {
			setLoggingOutKey(null);
		}
	};

	if (loginOpen) {
		return (
			<OauthLoginDialog
				initialProviderId={provider.providerId}
				onClose={() => {
					setLoginOpen(false);
					void onRefresh();
				}}
			/>
		);
	}

	return createPortal(
		<div
			className="apple-modal-backdrop fixed inset-0 z-(--z-modal) flex items-center justify-center bg-[var(--overlay)] p-3 sm:p-6"
			onMouseDown={(e) => {
				backdropPressedRef.current = e.target === e.currentTarget;
			}}
			onClick={(e) => {
				const pressed = backdropPressedRef.current;
				backdropPressedRef.current = false;
				if (pressed && e.target === e.currentTarget) onClose();
			}}
			role="presentation"
		>
			<div
				role="dialog"
				aria-modal="true"
				aria-label={t("quota.sheet.dialogAria", { brand: brand.name })}
				className="apple-modal-panel apple-modal-surface flex max-h-[85vh] w-full max-w-[42.5rem] flex-col overflow-hidden rounded-2xl hairline shadow-apple-modal"
				onClick={(e) => e.stopPropagation()}
			>
				<div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-divider)] px-4 py-3 sm:px-5">
					<div className="flex min-w-0 items-center gap-3">
						<div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-divider)] bg-[var(--well-bg)]">
							<ProviderBrandLogo
								providerId={provider.providerId}
								iconType={brand.iconType}
								color={brand.color}
								className="h-4.5 w-4.5"
							/>
						</div>
						<div className="min-w-0">
							<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
								<span className="min-w-0 text-sm font-semibold text-[var(--text)] [overflow-wrap:anywhere]">
									{brand.name}
								</span>
								<span className="min-w-0 text-[11px] font-medium text-[var(--text-muted)] [overflow-wrap:anywhere]">
									{brand.badge}
								</span>
							</div>
							<div className="mt-0.5 text-xs text-[var(--text-muted)]">
								{t("quota.sheet.boundAccountsCount", { count: totalAccounts })}
							</div>
						</div>
					</div>
					<IconButton icon={X} label={t("quota.sheet.closeAria")} onClick={onClose} />
				</div>

				<div className="@container min-h-0 flex-1 overflow-y-auto px-4 sm:px-5">
				<QuotaResetInventory key={providerId} providerId={providerId} reportSnapshot={provider} onRefresh={onRefresh}>
				<ul role="list" className="divide-y divide-[var(--border-divider)]">
					{provider.reports.map((report, idx) => {
						const meta = report.metadata;
						const limits = dedupeLimits(report.limits ?? []).sort((a, b) =>
							(quotaWindowDuration(a) ?? Number.MAX_VALUE) - (quotaWindowDuration(b) ?? Number.MAX_VALUE));
						const identity = reportIdentities[idx];
						const account = quotaAccountDetails(providerId, identity, meta, { identities, index: idx });
						const id = meta?.credentialId;
						const credentialId = report.provider === providerId ? uniqueCredentialId(meta) : undefined;
						const accountKey = id !== undefined && credentialRefs.get(id) === 1 ? `credential-${id}`
							: JSON.stringify(["report", identity.email, identity.accountId, identity.orgId, identity.projectId, idx]);
						const label = account.label || t("quota.sheet.connectedAccount", { brand: brand.name });
						const actionLabel = account.qualifier ? `${label} · ${account.qualifier}` : label;
						const selector = (meta?.credentialIds?.length ?? 0) > 1 ? null : logoutSelector(meta);
						const balance = quotaBalance(meta?.overageBalanceUsd);
						return (
							<li key={accountKey} className="space-y-1.5 py-2.5">
								<div className="flex items-start gap-3">
									<div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 pt-1 text-[11px] text-[var(--text-dim)] [overflow-wrap:anywhere]">
										<span className="max-w-full text-xs font-semibold text-[var(--text)]">
											{label}
										</span>
										{account.plan && (
											<span className="max-w-full font-medium text-[var(--text-muted)]">
												{t(account.planAtLogin ? "quota.sheet.planAtLogin" : "quota.sheet.planName", { name: account.plan })}
											</span>
										)}
										{account.qualifier && <span className="max-w-full select-text">{account.qualifier}</span>}
										{report.fetchedAt !== latestFetchedAt && (
											<span className="inline-flex max-w-full items-center gap-1 tabular-nums">
												<Clock aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />
												<span className="min-w-0">{formatRelativeTime(report.fetchedAt, now)}</span>
											</span>
										)}
										{balance && (
											<span className="max-w-full tabular-nums text-[var(--text-muted)]">
												{balance}
											</span>
										)}
										{!selector && <span>{t("quota.sheet.accountLogoutUnknown")}</span>}
									</div>
									{selector && (
										<Button
											variant="ghost"
											size="sm"
											icon={LogOut}
											className="shrink-0"
											loading={loggingOutKey === accountKey}
											disabled={loggingOutKey !== null}
											onClick={() => void handleLogout(accountKey, actionLabel, selector.email, selector.accountId)}
										>
											{t("quota.sheet.logout")}
										</Button>
									)}
								</div>
								<QuotaResets rowKey={accountKey} credentialId={credentialId} identity={identity} label={actionLabel}
									reportStock={report.resetCredits} reportFetchedAt={report.fetchedAt}
									resetOutcomeUnknown={report.resetOutcomeUnknown}
									renderSummary={(entry) => {
										if (limits.length === 0) return <>
											<div className="text-xs text-[var(--text-dim)]">{t("quota.sheet.connectedNoQuota")}</div>
											{entry}
										</>;
										const hasOpenSlot = limits.length % 2 === 1;
										return <>
											<ul role="list" className="grid grid-cols-1 items-start gap-x-5 gap-y-1 @min-[29.25rem]:grid-cols-2">
												{limits.map((lim) => (
													<AccountLimitRow key={quotaLimitKey(lim)} lim={lim} now={now} />
												))}
												{hasOpenSlot && entry && <li className="min-w-0">{entry}</li>}
											</ul>
											{!hasOpenSlot && entry}
										</>;
									}}
								/>
							</li>
						);
					})}

					{provider.unmetered.map((u, idx) => {
						const account = quotaAccountDetails(providerId, u, undefined, { identities, index: provider.reports.length + idx });
						const credentialId = u.provider === providerId ? uniqueCredentialId(u) : undefined;
						const accountKey = credentialId !== undefined ? `unreported-credential-${credentialId}`
							: JSON.stringify(["unreported", u.email, u.accountId, u.orgId, u.projectId, u.enterpriseUrl, idx]);
						const label = account.label || t("quota.sheet.connectedAccount", { brand: brand.name });
						const actionLabel = account.qualifier ? `${label} · ${account.qualifier}` : label;
						const selector = u.type === "api_key" ? null : logoutSelector(u);
						return (
							<li key={accountKey} className="space-y-1.5 py-2.5">
								<div className="flex items-start gap-3">
									<div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 pt-1 [overflow-wrap:anywhere]">
										<span className="max-w-full text-xs font-semibold text-[var(--text)]">
											{label}
										</span>
										{account.plan && (
											<span className="max-w-full text-[11px] text-[var(--text-muted)]">{t(account.planAtLogin ? "quota.sheet.planAtLogin" : "quota.sheet.planName", { name: account.plan })}</span>
										)}
										{account.qualifier && <span className="max-w-full select-text text-[11px] text-[var(--text-dim)]">{account.qualifier}</span>}
										<span className="inline-flex max-w-full items-center gap-1 text-[11px] text-[var(--text-dim)]">
											{u.usageAuthRejected === undefined && <CheckCircle2 aria-hidden="true" className="h-3 w-3 shrink-0" />}
											<span className="min-w-0">{t(u.usageAuthRejected === undefined ? "quota.sheet.connectedNoQuota" : "quota.sheet.usageAuthRejected")}</span>
										</span>
										{!selector && u.type !== "api_key" && (
											<span className="text-[11px] text-[var(--text-dim)]">{t("quota.sheet.accountLogoutUnknown")}</span>
										)}
									</div>
									{selector && (
										<Button
											variant="ghost"
											size="sm"
											icon={LogOut}
											className="shrink-0"
											loading={loggingOutKey === accountKey}
											disabled={loggingOutKey !== null}
											onClick={() => void handleLogout(accountKey, actionLabel, selector.email, selector.accountId)}
										>
											{t("quota.sheet.logout")}
										</Button>
									)}
								</div>
								{u.type !== "api_key" && u.usageAuthRejected === undefined && <QuotaResets rowKey={accountKey} credentialId={credentialId} identity={u} label={actionLabel}
									resetOutcomeUnknown={u.resetOutcomeUnknown} />}
							</li>
						);
					})}
				</ul>
				</QuotaResetInventory>
				</div>

				<div className="shrink-0 space-y-2 border-t border-[var(--border-divider)] px-4 py-3 sm:px-5">
					{error ? (
						<pre role="alert" tabIndex={0} className="max-h-[25vh] select-text overflow-y-auto whitespace-pre-wrap text-xs text-[var(--status-error)] [overflow-wrap:anywhere]">
							{t("quota.sheet.refreshFailed", { error })}
						</pre>
					) : null}
					<div className="flex flex-wrap items-center gap-2">
						<Button
							variant="primary"
							size="sm"
							icon={RefreshCw}
							className="whitespace-nowrap"
							loading={refreshing}
							disabled={refreshing}
							onClick={() => void onRefresh()}
						>
							{refreshing ? t("quota.sheet.refreshing") : t("quota.sheet.refreshUsage")}
						</Button>
						{canRelogin && (
							<Button
								size="sm"
								icon={totalAccounts > 0 ? Plus : LogIn}
								className="whitespace-nowrap"
								onClick={() => setLoginOpen(true)}
							>
								{totalAccounts > 0 ? t("quota.sheet.addAccount") : t("quota.sheet.loginAccount")}
							</Button>
						)}
						<span className="inline-flex max-w-full items-center gap-1 text-[11px] text-[var(--text-dim)]">
							<Clock aria-hidden="true" className="h-3 w-3 shrink-0" />
							<span className="min-w-0 tabular-nums [overflow-wrap:anywhere]">
								{latestFetchedAt != null
									? t("quota.sheet.updatedAt", { time: formatRelativeTime(latestFetchedAt, now) })
									: t("quota.sheet.noUsageData")}
							</span>
						</span>
						<Button
							variant="danger"
							size="sm"
							className="ms-auto"
							loading={loggingOutKey === "all"}
							disabled={loggingOutKey !== null}
							onClick={() => void handleLogoutAll()}
						>
							{t("quota.sheet.logoutAll")}
						</Button>
					</div>
				</div>
			</div>
		</div>,
		document.body,
	);
}
