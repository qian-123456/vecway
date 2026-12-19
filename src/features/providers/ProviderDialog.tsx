import { homeDir } from "@tauri-apps/api/path";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { Activity, ChevronDown, CircleCheck, CircleX, Eye, EyeOff, FolderOpen, Loader2, RefreshCw, RotateCcw, Shield, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FloatingLayer } from "../../components/FloatingLayer";
import { InfoTip } from "../../components/InfoTip";
import { Modal } from "../../components/Modal";
import { NativeSelect } from "../../components/NativeSelect";
import { SearchInput } from "../../components/SearchInput";
import type { DiscoveredModel, ProviderProbeDraft, ProviderRow } from "../../lib/contracts";
import { confirmDialog, errMsg } from "../../lib/dialogs";
import { isComposing } from "../../lib/hooks";
import { ompModelsSetContextWindows, providerFetchModels, providerReadEnvFile, providerTestModel } from "../../lib/ipc";
import { toast } from "../../lib/toast";
import { useT } from "../../stores/language";
import { isProviderContextWindow, loadProviderWindows, MAX_PROVIDER_CONTEXT_WINDOW, setProviderWindow as saveProviderWindow } from "../settings/contextWindow/core";
import { useModelCatalog } from "../../stores/modelCatalog";
import { applyContextWindowsOnSave } from "./contextWindowOnSave";
import { planEnvImport } from "./envImport";
import { maskKey } from "./envparse";
import { defaultEnvVarForId, envSecretToSend, findEnvVarOwners, formatProviderOwnerNames, initialEnvName, initialKeyInputMode, type KeyInputMode as Mode, type KeyInputProblem, keyInputProblem, keyToSend, normalizeEnvNameInput, resolveUniqueEnvVar, toastKeySaved, uniqueDefaultEnvVarForId } from "./keyInput";
import { EnvVarConflictNotice } from "./KeyInputMode";
import { MODELS_YML_PATH } from "./keyState";
import { insecureHttpWarning } from "./httpWarning";
import { isProbeFailed } from "./modelClass";
import type { ModelCategory } from "./modelClass";
import { ModelPickerModal } from "./ModelPickerModal";
import { type ModelRow, modelEntriesToRows, rowsToModelEntries } from "./modelEntry";
import { KNOWN_APIS, PROVIDER_PRESETS, presetById, SERVICE_PURPOSES, SERVICE_API_LABELS, serviceApiSupportsKind, INVALID_PROVIDER_APIS } from "./presets";
import { type TestStatus, useProviders } from "./store";

export type ProviderDialogTarget =
	| { mode: "add" }
	| { mode: "edit"; row: ProviderRow }
	| { mode: "import" };

interface Props {
	target: ProviderDialogTarget;
	onClose: () => void;
	/** Which tab the "fetch models" picker opens on (the other-model panel opens on "other"). */
	pickerCategory?: ModelCategory;
}

const OTHER_API = "__other__";
const blankModelRow = (): ModelRow => ({ id: "", name: null, contextWindow: "", maxTokens: "" });

const inputCls =
	"w-full rounded-lg hairline bg-[var(--well-bg)] px-3 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-500 focus:ring-1 focus:ring-[color-mix(in_srgb,var(--accent)_50%,transparent)] focus:outline-none transition-all";
const cellCls =
	"w-full rounded-md border border-transparent bg-transparent px-1.5 py-1 font-mono text-xs text-neutral-200 placeholder:text-neutral-500 hover:border-[var(--border-divider)] focus:border-[color-mix(in_srgb,var(--accent)_50%,transparent)] focus:bg-[var(--well-bg)] focus:outline-none transition-all";
const batchCellCls =
	"w-full rounded-md hairline bg-[var(--well-bg)] px-2 py-1 font-mono text-[11px] text-neutral-200 placeholder:text-neutral-500 focus:ring-1 focus:ring-[color-mix(in_srgb,var(--accent)_50%,transparent)] focus:outline-none transition-all";
const labelCls = "block text-xs font-medium text-neutral-200";
const hintCls = "mt-1 text-[11px] text-neutral-400";
const MODEL_TABLE_GRID = "grid grid-cols-[minmax(0,1fr)_114px_114px_92px] items-center gap-2";
const PROBE_CONCURRENCY = 4;
const PROBE_SUPPORTED_APIS: Record<string, true> = {
	"openai-completions": true,
	openai_completions: true,
	"chat-completions": true,
	"openai-responses": true,
	openai_responses: true,
	responses: true,
	anthropic: true,
	"anthropic-messages": true,
	anthropic_messages: true,
	gemini: true,
	"google-generative-ai": true,
	google_generative_ai: true,
	ollama: true,
};
const isProbeSupportedApi = (value: string): boolean => PROBE_SUPPORTED_APIS[value.trim().toLowerCase()] === true;
const digitsOnly = (value: string): string => value.replace(/[^0-9]/g, "");
const compactApiLabel = (value: string): string => {
	const raw = SERVICE_API_LABELS[value] ?? KNOWN_APIS.find((a) => a.value === value)?.label ?? value;
	return raw.replace(/（[^）]*）|\([^)]*\)/g, "").trim() || value;
};

export function ProviderDialog({ target, onClose, pickerCategory = "chat" }: Props) {
	const { t } = useT();
	const dialogRef = useRef<HTMLDivElement>(null);
	const rows = useProviders((s) => s.rows);
	const upsert = useProviders((s) => s.upsert);
	const setKey = useProviders((s) => s.setKey);
	const saveBuiltin = useProviders((s) => s.saveBuiltin);
	const remove = useProviders((s) => s.remove);
	const runTest = useProviders((s) => s.runTest);
	const runModelTest = useProviders((s) => s.runModelTest);
	const test = useProviders((s) => (target.mode === "edit" ? s.tests[target.row.id] : undefined));
	const modelTests = useProviders((s) => s.modelTests) ?? {};

	const editing = target.mode === "edit" ? target.row : null;
	const isImport = target.mode === "import";
	/** Built-in or override rows: name/protocol are fixed, address is optional, models are additions. */
	const isBuiltin = editing !== null && editing.origin !== "custom";
	const isOverride = editing?.origin === "override";
	const defaultBaseUrl = editing?.defaultBaseUrl ?? null;
	const hasInitialDiscovery = Boolean(editing?.discoveryType);
	const initialModels = isBuiltin || hasInitialDiscovery ? (editing?.extraModels ?? []) : (editing?.models ?? []);
	const serviceMode = pickerCategory === "other";
	const [purpose, setPurpose] = useState(initialModels.map((m) => typeof m === "string" ? undefined : m.kind).find(Boolean) ?? "image");
	const purposeSpec = SERVICE_PURPOSES.find((p) => p.kind === purpose) ?? SERVICE_PURPOSES[0];
	const availableApis = KNOWN_APIS;
	const [autoDiscover, setAutoDiscover] = useState(hasInitialDiscovery);
	const [expandedModelRows, setExpandedModelRows] = useState<ReadonlySet<number>>(() => new Set());

	const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
	const [presetOpen, setPresetOpen] = useState(false);
	const presetBtnRef = useRef<HTMLButtonElement>(null);
	const [id, setId] = useState(editing?.id ?? "");
	const [committedId, setCommittedId] = useState<string | null>(null);
	const effectiveEditingId = editing?.id ?? committedId;
	const [baseUrl, setBaseUrl] = useState(
		isBuiltin && editing?.baseUrl === defaultBaseUrl ? "" : (editing?.baseUrl ?? ""),
	);
	const [authNone, setAuthNone] = useState(editing?.authNone ?? false);
	const [removing, setRemoving] = useState(false);
	const initialApi = editing?.api ?? (serviceMode ? "" : "openai-completions");
	const isKnownApi = (serviceMode && initialApi === "") || availableApis.some((a) => a.value === initialApi);
	const [apiChoice, setApiChoice] = useState(isKnownApi ? initialApi : OTHER_API);
	const [apiOther, setApiOther] = useState(isKnownApi ? "" : initialApi);
	const selectedPreset = selectedPresetId ? presetById(selectedPresetId) : undefined;
	const initialMode = initialKeyInputMode(editing);
	const initialEnv = initialEnvName(
		editing,
		editing
			? resolveUniqueEnvVar(presetById(editing.id)?.envVar ?? defaultEnvVarForId(editing.id), rows, editing.id).name
			: undefined,
	);
	const [keyMode, setKeyMode] = useState<Mode>(initialMode);
	const [envName, setEnvName] = useState(initialEnv);
	const [envNameCustomized, setEnvNameCustomized] = useState(() => Boolean(editing?.key.kind === "envVar" && editing.key.envVar));
	const [editingEnvName, setEditingEnvName] = useState(false);
	const envNameInputRef = useRef<HTMLInputElement>(null);
	const [keyAttempted, setKeyAttempted] = useState(false);
	const [apiKey, setApiKey] = useState("");
	const autoBaseEnv = useMemo(() => {
		const presetVar = selectedPreset?.envVar ?? (editing ? presetById(editing.id)?.envVar : undefined);
		const trimmed = id.trim();
		if (!trimmed) return presetVar ?? "";
		if (presetVar && (editing || (selectedPreset && trimmed === selectedPreset.id))) {
			return presetVar;
		}
		return defaultEnvVarForId(trimmed);
	}, [id, editing, selectedPreset]);
	const autoEnvResolution = useMemo(
		() => resolveUniqueEnvVar(autoBaseEnv, rows, effectiveEditingId),
		[autoBaseEnv, rows, effectiveEditingId],
	);
	const trimmedEnvName = envName.trim();
	const sharedEnvOwners = useMemo(
		() => (!authNone && keyMode === "env" ? findEnvVarOwners(rows, trimmedEnvName, effectiveEditingId) : []),
		[authNone, keyMode, rows, trimmedEnvName, effectiveEditingId],
	);
	const sharedEnvSet = sharedEnvOwners.some((r) => r.key.envSet === true);
	const envVarAlreadySet =
		(editing?.key.kind === "envVar" && editing.key.envSet === true) || sharedEnvSet;
	const requireEnvSecret = !envVarAlreadySet;
	const keyProblem = authNone || isImport
		? null
		: keyInputProblem({
			mode: keyMode,
			envName,
			plainKey: apiKey,
			requirePlainKey: editing !== null && initialMode === "env",
			requireEnvSecret,
		});
	const [modelRows, setModelRows] = useState<ModelRow[]>(() => modelEntriesToRows(initialModels));
	const [newModelInput, setNewModelInput] = useState("");
	const [modelSearch, setModelSearch] = useState("");
	const rowsContainerRef = useRef<HTMLDivElement>(null);
	const [providerWindow, setProviderWindow] = useState(() => {
		const saved = editing ? loadProviderWindows()[editing.id] : undefined;
		return saved == null ? "" : String(saved);
	});
	const [providerWindowChanged, setProviderWindowChanged] = useState(false);
	const [batchMaxTokens, setBatchMaxTokens] = useState("");
	const [filteredBatchContextWindow, setFilteredBatchContextWindow] = useState("");
	const [filteredBatchMaxTokens, setFilteredBatchMaxTokens] = useState("");
	const [probingAll, setProbingAll] = useState(false);
	const [draftModelTests, setDraftModelTests] = useState<Record<string, TestStatus>>({});
	const probeEpochRef = useRef(0);
	const [showKey, setShowKey] = useState(false);
	const [saving, setSaving] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [touchedFields, setTouchedFields] = useState<{ id?: boolean; url?: boolean; apiOther?: boolean; key?: boolean }>({});
	const [submitAttempted, setSubmitAttempted] = useState(false);
	const [presetUndo, setPresetUndo] = useState<{
		name: string;
		snapshot: {
			selectedPresetId: string | null;
			id: string;
			baseUrl: string;
			authNone: boolean;
			keyMode: Mode;
			envName: string;
			envNameCustomized: boolean;
			apiKey: string;
			apiChoice: string;
			apiOther: string;
			autoDiscover: boolean;
			modelRows: ModelRow[];
			newModelInput: string;
			providerWindow: string;
			providerWindowChanged: boolean;
			batchMaxTokens: string;
		};
	} | null>(null);

	// .env import state.
	const [pasteText, setPasteText] = useState("");
	const [importing, setImporting] = useState(false);
	const [envPath, setEnvPath] = useState("");
	const [readingFile, setReadingFile] = useState(false);
	const [fileError, setFileError] = useState<string | null>(null);
	const [dragOver, setDragOver] = useState(false);

	// Model discovery state.
	const [fetchingModels, setFetchingModels] = useState(false);
	const [discovery, setDiscovery] = useState<{ models: DiscoveredModel[]; endpoint: { baseUrl: string; api: string } } | null>(null);

	const trimmedSearch = modelSearch.trim().toLowerCase();
	const isFiltering = trimmedSearch.length > 0;
	const visibleModelEntries = useMemo(
		() =>
			modelRows
				.map((row, index) => ({ row, index }))
				.filter(({ row }) => !isFiltering || row.id.toLowerCase().includes(trimmedSearch)),
		[modelRows, isFiltering, trimmedSearch],
	);
	const visibleIndexSet = useMemo(
		() => new Set(visibleModelEntries.map((entry) => entry.index)),
		[visibleModelEntries],
	);
	const testableModels = useMemo(
		() => visibleModelEntries.map((entry) => entry.row.id.trim()).filter(Boolean),
		[visibleModelEntries],
	);
	const handleModelSearchChange = useCallback((value: string) => {
		setModelSearch(value);
		setFilteredBatchContextWindow("");
		setFilteredBatchMaxTokens("");
	}, []);
	const clearModelSearch = useCallback(() => {
		handleModelSearchChange("");
	}, [handleModelSearchChange]);

	useEffect(() => {
		clearModelSearch();
		setCommittedId(null);
	}, [target.mode, editing?.id, clearModelSearch]);
	const api = isBuiltin ? (editing?.api ?? "") : apiChoice === OTHER_API ? apiOther.trim() : apiChoice;
	const effectiveBaseUrl = baseUrl.trim() || (isBuiltin ? (defaultBaseUrl ?? "").trim() : "");
	const discoveredModels = discovery?.endpoint.baseUrl === effectiveBaseUrl && discovery.endpoint.api === api ? discovery : null;
	const probeableEntries = useMemo(
		() =>
			visibleModelEntries
				.map(({ row }) => ({ mid: row.id.trim(), rowApi: (row.api?.trim() || api).trim() }))
				.filter((entry) => Boolean(entry.mid) && isProbeSupportedApi(entry.rowApi)),
		[visibleModelEntries, api],
	);
	const hasUnsavedProbeConfig = useMemo(() => {
		if (!editing) return true;
		if (effectiveBaseUrl !== (editing.baseUrl ?? "").trim()) return true;
		if (api.trim() !== (editing.api ?? "").trim()) return true;
		if (authNone !== editing.authNone) return true;
		if (!authNone) {
			if (apiKey.trim().length > 0) return true;
			if (keyMode !== initialMode) return true;
			if (keyMode === "env" && envName.trim() !== initialEnv) return true;
		}
		return false;
	}, [editing, effectiveBaseUrl, api, authNone, apiKey, keyMode, initialMode, envName, initialEnv]);
	const probeConfigKey = `${effectiveEditingId ?? ""}\0${effectiveBaseUrl}\0${api}\0${authNone ? "1" : "0"}\0${keyMode}\0${envName.trim()}\0${apiKey.trim()}`;
	useEffect(() => {
		probeEpochRef.current += 1;
		setDraftModelTests({});
	}, [probeConfigKey]);
	useEffect(() => {
		if (editingEnvName) envNameInputRef.current?.focus();
	}, [editingEnvName]);

	const isDirty = useMemo(() => {
		if (isImport) return pasteText.trim().length > 0;
		const entries = rowsToModelEntries(modelRows, { baseUrl: effectiveBaseUrl, api });
		if (editing) {
			return (
				providerWindowChanged ||
				newModelInput.trim().length > 0 ||
				id !== editing.id ||
				baseUrl !== (isBuiltin && editing.baseUrl === defaultBaseUrl ? "" : (editing.baseUrl ?? "")) ||
				api !== (editing.api ?? "") ||
				authNone !== editing.authNone ||
				(!authNone && apiKey.length > 0) ||
				(!authNone && (keyMode !== initialMode || (keyMode === "env" && envName !== initialEnv))) ||
				(!isBuiltin && !serviceMode && autoDiscover !== hasInitialDiscovery) ||
				JSON.stringify(entries) !== JSON.stringify(initialModels)
			);
		}
		return (
			providerWindowChanged ||
			selectedPresetId !== null ||
			newModelInput.trim().length > 0 ||
			id.length > 0 ||
			baseUrl.length > 0 ||
			(!authNone && apiKey.length > 0) ||
			(!authNone && keyMode === "env" && envName.length > 0) ||
			api !== (serviceMode ? "" : "openai-completions") ||
			(!serviceMode && autoDiscover) ||
			entries.length > 0
		);
	}, [isImport, pasteText, editing, isBuiltin, defaultBaseUrl, initialModels, id, baseUrl, effectiveBaseUrl, api, authNone, apiKey, keyMode, envName, initialMode, initialEnv, modelRows, selectedPresetId, providerWindowChanged, newModelInput, serviceMode, autoDiscover, hasInitialDiscovery]);

	const isClosingRef = useRef(false);
	const handleDismiss = useCallback(async () => {
		if (isClosingRef.current) return;
		if (isDirty) {
			isClosingRef.current = true;
			try {
				const ok = await confirmDialog(t("providers.discardConfirmMessage"), {
					danger: true,
					okLabel: t("providers.discardConfirmOk"),
				});
				if (!ok) {
					isClosingRef.current = false;
					return;
				}
			} catch {
				isClosingRef.current = false;
				return;
			}
		}
		onClose();
	}, [isDirty, onClose]);

	useEffect(() => {
		(
			dialogRef.current?.querySelector<HTMLElement>("input, textarea") ??
			dialogRef.current?.querySelector<HTMLElement>("button")
		)?.focus();
	}, []);

	const uniqueId = (base: string): string => {
		let next = base;
		for (let i = 2; rows.some((r) => r.id === next); i++) next = `${base}-${i}`;
		return next;
	};

	const applyPreset = (presetId: string) => {
		const p = PROVIDER_PRESETS.find((x) => x.id === presetId);
		setPresetOpen(false);
		if (!p) return;
		if (presetId === selectedPresetId) return;
		if (isDirty) {
			setPresetUndo({
				name: p.name,
				snapshot: {
					selectedPresetId,
					id,
					baseUrl,
					authNone,
					keyMode,
					envName,
					envNameCustomized,
					apiKey,
					apiChoice,
					apiOther,
					autoDiscover,
					modelRows,
					newModelInput,
					providerWindow,
					providerWindowChanged,
					batchMaxTokens,
				},
			});
		} else {
			setPresetUndo(null);
		}
		const nextId = p.id === "custom" ? "" : uniqueId(p.id);
		setSelectedPresetId(presetId);
		const presetBaseEnv = p.envVar && nextId === p.id ? p.envVar : defaultEnvVarForId(nextId);
		setEnvName(resolveUniqueEnvVar(presetBaseEnv, rows, effectiveEditingId).name);
		setEnvNameCustomized(false);
		setEditingEnvName(false);
		setAuthNone(Boolean(p.noKey));
		setKeyMode("plain");
		setId(nextId);
		setBaseUrl(p.baseUrl);
		const nextApi = serviceMode ? "" : p.api;
		const known = serviceMode || availableApis.some((a) => a.value === nextApi);
		setApiChoice(known ? nextApi : OTHER_API);
		setApiOther(known ? "" : nextApi);
		const preset = serviceMode ? [] : modelEntriesToRows(p.models);
		setModelRows(
			preset.map((row) => ({
				...row,
				contextWindow: providerWindow || row.contextWindow,
				maxTokens: batchMaxTokens || row.maxTokens,
			})),
		);
		clearModelSearch();
	};

	const undoPresetSwitch = () => {
		if (!presetUndo) return;
		const snap = presetUndo.snapshot;
		setSelectedPresetId(snap.selectedPresetId);
		setId(snap.id);
		setBaseUrl(snap.baseUrl);
		setAuthNone(snap.authNone);
		setKeyMode(snap.keyMode);
		setEnvName(snap.envName);
		setEnvNameCustomized(snap.envNameCustomized);
		setEditingEnvName(false);
		setApiKey(snap.apiKey);
		setApiChoice(snap.apiChoice);
		setApiOther(snap.apiOther);
		setAutoDiscover(snap.autoDiscover);
		setModelRows(snap.modelRows);
		setNewModelInput(snap.newModelInput);
		setProviderWindow(snap.providerWindow);
		setProviderWindowChanged(snap.providerWindowChanged);
		setBatchMaxTokens(snap.batchMaxTokens);
		setPresetUndo(null);
		clearModelSearch();
	};

	const resetPreset = () => {
		setSelectedPresetId(null);
		setPresetUndo(null);
		setPresetOpen(false);
		setId("");
		setBaseUrl("");
		setAuthNone(false);
		setKeyMode("plain");
		setEnvName("");
		setEnvNameCustomized(false);
		setEditingEnvName(false);
		setApiKey("");
		const nextApi = serviceMode ? "" : "openai-completions";
		setApiChoice(nextApi);
		setApiOther("");
		setAutoDiscover(false);
		setExpandedModelRows(new Set());
		setModelRows([]);
		setNewModelInput("");
		clearModelSearch();
	};

	const buildAppendedRows = useCallback(
		(prev: ModelRow[], raw: string): ModelRow[] => {
			const rawIds = raw
				.split(/[\s,，\n]+/)
				.map((part) => part.trim())
				.filter(Boolean);
			const existing = new Set(prev.map((r) => r.id.trim()).filter(Boolean));
			const additions: ModelRow[] = [];
			for (const mid of rawIds) {
				if (!mid || existing.has(mid)) continue;
				existing.add(mid);
				additions.push({
					...blankModelRow(),
					id: mid,
					contextWindow: providerWindow,
					maxTokens: batchMaxTokens,
					...(serviceMode ? { kind: purpose, api: purposeSpec.apis[0] } : {}),
				});
			}
			return additions.length > 0 ? [...prev, ...additions] : prev;
		},
		[providerWindow, batchMaxTokens, serviceMode, purpose, purposeSpec],
	);

	const appendFromInput = (raw: string) => {
		if (!raw.trim()) return;
		const parsedIds = raw
			.split(/[\s,，\n]+/)
			.map((part) => part.trim())
			.filter(Boolean);
		setModelRows((prev) => buildAppendedRows(prev, raw));
		setNewModelInput("");
		if (isFiltering && parsedIds.some((mid) => !mid.toLowerCase().includes(trimmedSearch))) {
			clearModelSearch();
		}
		if (formError) setFormError(null);
		requestAnimationFrame(() => {
			if (rowsContainerRef.current) {
				rowsContainerRef.current.scrollTop = rowsContainerRef.current.scrollHeight;
			}
		});
	};

	const handleModelRowChange = (index: number, field: keyof ModelRow, value: string) => {
		setModelRows((prev) => prev.map((r, i) => (i === index ? { ...r, [field]: value } : r)));
	};

	const removeModelRow = (index: number) => {
		setModelRows((prev) => prev.filter((_, i) => i !== index));
		setExpandedModelRows((prev) => {
			if (prev.size === 0) return prev;
			const next = new Set<number>();
			for (const idx of prev) {
				if (idx < index) next.add(idx);
				else if (idx > index) next.add(idx - 1);
			}
			return next;
		});
	};

	const toggleModelRowExpanded = (index: number) => {
		setExpandedModelRows((prev) => {
			const next = new Set(prev);
			if (next.has(index)) next.delete(index);
			else next.add(index);
			return next;
		});
	};

	const handleFetchModels = async () => {
		if (!effectiveBaseUrl) {
			toast.error(t("providers.enterUrlToast"));
			return;
		}
		if (!api) {
			toast.error(t("providers.enterApiToast"));
			return;
		}
		setFetchingModels(true);
		try {
			const models = await providerFetchModels(
				effectiveBaseUrl,
				api,
				authNone ? null : apiKey.trim() || null,
				effectiveEditingId,
				!authNone && keyMode === "env" ? envName.trim() || null : null,
			);
			setDiscovery({ models, endpoint: { baseUrl: effectiveBaseUrl, api } });
		} catch (err) {
			toast.error(t("providers.fetchModelsFailedToast", { error: errMsg(err) }));
		} finally {
			setFetchingModels(false);
		}
	};

	const replaceModelRows = (selectedIds: string[], append: boolean) => {
		if (!discoveredModels) return;
		const discovered = new Map(discoveredModels.models.map((model) => [model.id, model.input]));
		setModelRows((prev) => {
			const existing = new Map(prev.map((r) => [r.id.trim(), r]));
			const fresh = selectedIds.filter((mid) => !append || !existing.has(mid)).map((mid): ModelRow => {
				const previous = existing.get(mid);
				const advertised = discovered.get(mid);
			const retained = previous?.input && previous.inputSource?.id === mid &&
				(!previous.inputSource.endpoint || !advertised)
				? previous : undefined;
				return {
					id: mid,
					name: null,
					contextWindow: providerWindow,
					maxTokens: batchMaxTokens,
					...(serviceMode ? { kind: purpose, api: purposeSpec.apis[0] } : {}),
				...(retained
					? { input: retained.input, inputSource: retained.inputSource }
					: advertised ? { input: advertised, inputSource: { id: mid, endpoint: discoveredModels.endpoint } } : {}),
				};
			});
			return append ? [...prev, ...fresh] : fresh;
		});
		if (!append || (isFiltering && selectedIds.some((mid) => !mid.toLowerCase().includes(trimmedSearch)))) {
			clearModelSearch();
		}
		setDiscovery(null);
		if (formError) setFormError(null);
	};

	const probeSingleModel = useCallback(
		async (mid: string, rowApiOverride?: string) => {
			const effectiveApi = (rowApiOverride?.trim() || api).trim();
			if (!mid || !effectiveBaseUrl || !isProbeSupportedApi(effectiveApi)) return;
			const useDraft =
				!editing ||
				hasUnsavedProbeConfig ||
				Boolean(rowApiOverride?.trim() && rowApiOverride.trim() !== (editing.api ?? "").trim()) ||
				!editing.testable;
			if (!useDraft && editing && runModelTest) {
				await runModelTest(editing.id, mid);
				return;
			}
			const epoch = probeEpochRef.current;
			const draftKey = `${mid}::${effectiveApi}`;
			setDraftModelTests((prev) => ({ ...prev, [draftKey]: { state: "testing" } }));
			const draft: ProviderProbeDraft = {
				baseUrl: effectiveBaseUrl,
				api: effectiveApi,
				apiKey: authNone ? null : apiKey.trim() || null,
				envVar: !authNone && keyMode === "env" ? envName.trim() || null : null,
				authNone,
			};
			try {
				const result = await providerTestModel(effectiveEditingId ?? "", mid, draft);
				if (probeEpochRef.current !== epoch) return;
				setDraftModelTests((prev) => ({ ...prev, [draftKey]: { state: "done", result } }));
			} catch (e) {
				if (probeEpochRef.current !== epoch) return;
				setDraftModelTests((prev) => ({
					...prev,
					[draftKey]: { state: "done", result: { ok: false, latencyMs: 0, detail: errMsg(e) } },
				}));
			}
		},
		[api, effectiveBaseUrl, editing, hasUnsavedProbeConfig, runModelTest, authNone, apiKey, keyMode, envName, effectiveEditingId],
	);

	const handleProbeAll = async () => {
		if (!effectiveBaseUrl || probingAll || probeableEntries.length === 0) return;
		setProbingAll(true);
		let cursor = 0;
		const worker = async () => {
			while (cursor < probeableEntries.length) {
				const entry = probeableEntries[cursor++];
				await probeSingleModel(entry.mid, entry.rowApi);
			}
		};
		try {
			await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, probeableEntries.length) }, worker));
		} finally {
			setProbingAll(false);
		}
	};

	const handleRemove = async () => {
		if (!editing) return;
		const title = editing.displayName ?? editing.id;
		const ok = await confirmDialog(
			isOverride
				? t("providers.resetOverrideConfirmMessage")
				: t("providers.deleteConfirmMessage", { title }),
			isOverride
				? { title: t("providers.resetOverrideConfirmTitle"), danger: true, okLabel: t("providers.resetOverrideConfirmOk") }
				: { title: t("providers.deleteConfirmTitle"), danger: true, okLabel: t("providers.deleteConfirmOk") },
		);
		if (!ok) return;
		setRemoving(true);
		try {
			await remove(editing.id);
			toast.success(isOverride ? t("providers.resetSuccessToast") : t("providers.deleteSuccessToast"));
			onClose();
		} catch (err) {
			setFormError(errMsg(err));
			setRemoving(false);
		}
	};

	const handleSave = async () => {
		if (saving) return;
		setSubmitAttempted(true);
		setFormError(null);
		const effectiveModelRows = newModelInput.trim() ? buildAppendedRows(modelRows, newModelInput) : modelRows;
		if (newModelInput.trim()) {
			setModelRows(effectiveModelRows);
			setNewModelInput("");
		}
		if (!serviceMode && providerWindow && !isProviderContextWindow(Number(providerWindow))) {
			setFormError(t("providers.providerContextWindowInvalid", { max: MAX_PROVIDER_CONTEXT_WINDOW.toLocaleString() }));
			return;
		}
		if (INVALID_PROVIDER_APIS[api] === true || effectiveModelRows.some((row) => row.id.trim() && ["web-search", "local-inference", "factory-droid-agent"].includes(row.api || api))) {
			setFormError(t("providers.unsupportedServiceProtocol"));
			return;
		}
		const enteredModels = rowsToModelEntries(effectiveModelRows, { baseUrl: effectiveBaseUrl, api });
		const nextDiscoveryType =
			!isBuiltin && !serviceMode && autoDiscover
				? (editing?.discoveryType || "openai-models-list")
				: null;
		if (!api && nextDiscoveryType !== "proxy" && (enteredModels.length === 0 || enteredModels.some((model) => typeof model === "string" || !model.api?.trim()))) {
			setFormError(t("providers.explicitModelApisRequired"));
			return;
		}
		const incompatible = effectiveModelRows.find((row) => {
			if (!row.id.trim() || !row.kind) return false;
			const effectiveApi = row.api || api;
			if (serviceApiSupportsKind(row.kind, effectiveApi) !== false) return false;
			return !initialModels.some((m) => typeof m !== "string" && m.id === row.id && m.kind === row.kind && (m.api || editing?.api) === effectiveApi);
		});
		if (incompatible) {
			setFormError(t("providers.incompatibleServiceApi", { id: incompatible.id }));
			return;
		}
		if (keyProblem) {
			setKeyAttempted(true);
			if (keyMode === "env" && (keyProblem === "envEmpty" || keyProblem === "envInvalid")) {
				setEditingEnvName(true);
			}
			return;
		}
		const key = authNone ? "" : (keyToSend({ mode: keyMode, envName, plainKey: apiKey }) ?? "");
		const envSecret = authNone ? null : envSecretToSend({ mode: keyMode, plainKey: apiKey });
		const url = baseUrl.trim();
		if (editing && isBuiltin) {
			if (enteredModels.length > 0 && !url && !defaultBaseUrl) {
				setFormError(t("providers.addModelNeedUrlError"));
				return;
			}
			setSaving(true);
			try {
				const { config, count } = await applyContextWindowsOnSave(
					{ models: editing.extraModels },
					{ models: enteredModels },
				);
				const builtinInput = { id: editing.id, baseUrl: url || null, authNone, extraModels: config.models };
				const savedRow = envSecret
					? await saveBuiltin(builtinInput, key || null, envSecret)
					: await saveBuiltin(builtinInput, key || null);
				if (!serviceMode && providerWindowChanged && providerWindow) {
					const overrides = new Map(config.models.map((model) => [
						typeof model === "string" ? model : model.id,
						typeof model === "string" ? undefined : model.contextWindow,
					]));
					const ids = new Set([...editing.models, ...config.models].map((model) => typeof model === "string" ? model : model.id));
					await ompModelsSetContextWindows([...ids].map((modelId) => ({
						providerId: editing.id, modelId,
						contextWindow: overrides.get(modelId) ?? Number(providerWindow),
					})));
				}
				if (!serviceMode && providerWindowChanged) {
					saveProviderWindow(editing.id, providerWindow ? Number(providerWindow) : null);
					void useModelCatalog.getState().refresh();
				}
				toastKeySaved(savedRow, keyMode, t("providers.savedToast"));
				if (count > 0) toast.success(t("providers.windowRuleCountToast", { count }));
				onClose();
			} catch (err) {
				setFormError(errMsg(err));
			} finally {
				setSaving(false);
			}
			return;
		}
		const newId = id.trim();
		const missing: string[] = [];
		if (!newId) missing.push(t("providers.fieldName"));
		if (!url) missing.push(t("providers.fieldUrl"));
		if (missing.length > 0) {
			setFormError(t("providers.missingFieldsError", { fields: missing.join(t("providers.fieldListSeparator")) }));
			return;
		}
		if (rows.some((r) => r.id === newId && r.id !== effectiveEditingId)) {
			setFormError(t("providers.duplicateIdError", { id: newId }));
			return;
		}
		if (enteredModels.length === 0 && !nextDiscoveryType) {
			setFormError(t("providers.atLeastOneModelError"));
			return;
		}
		setSaving(true);
		try {
			const { config, count } = await applyContextWindowsOnSave(
				editing ? { models: initialModels } : null,
				{ models: enteredModels },
			);
			const upsertInput = {
				originalId: effectiveEditingId,
				id: newId,
				displayName: editing?.displayName ?? null,
				baseUrl: url,
				api,
				models: config.models,
				authNone,
				discoveryType: nextDiscoveryType,
			};
			const savedRow = envSecret
				? await upsert(upsertInput, key || null, envSecret)
				: await upsert(upsertInput, key || null);
			setCommittedId(savedRow.id);
			if (!serviceMode && providerWindowChanged && providerWindow && config.models.length > 0) {
				await ompModelsSetContextWindows(config.models.map((model) => ({
					providerId: newId,
					modelId: typeof model === "string" ? model : model.id,
					contextWindow: (typeof model === "string" ? null : model.contextWindow) ?? Number(providerWindow),
				})));
			}
			if (!serviceMode && providerWindowChanged) {
				saveProviderWindow(newId, providerWindow ? Number(providerWindow) : null);
				if (!nextDiscoveryType) void useModelCatalog.getState().refresh();
			}
			if (nextDiscoveryType) {
				void useModelCatalog.getState().refreshOnline?.()?.then(() => useProviders.getState().load?.()).catch(() => {});
			}
			toastKeySaved(savedRow, keyMode, t("providers.savedToast"));
			if (count > 0) toast.success(t("providers.windowRuleCountToast", { count }));
			onClose();
		} catch (err) {
			setFormError(errMsg(err));
		} finally {
			setSaving(false);
		}
	};

	// ---- .env import ----

	const importPlan = useMemo(() => planEnvImport(pasteText, rows), [pasteText, rows]);
	const importable = importPlan.filter((item) => item.kind !== "unknown").length;

	const handleImport = async () => {
		setImporting(true);
		let count = 0;
		try {
			for (const item of importPlan) {
				if (item.kind === "unknown") continue;
				if (item.kind === "setKey") {
					await setKey(item.row.id, item.entry.value);
				} else {
					const { config } = await applyContextWindowsOnSave(null, { models: item.preset.models });
					await upsert(
						{
							originalId: null,
							id: item.preset.id,
							displayName: null,
							baseUrl: item.preset.baseUrl,
							api: item.preset.api,
							models: config.models,
							authNone: false,
						},
						item.entry.value,
					);
				}
				count++;
			}
			toast.success(
				t("providers.importSuccessToast", { count }),
			);
			onClose();
		} catch (err) {
			toast.error(t("providers.importFailedToast", { error: errMsg(err) }));
			setImporting(false);
		}
	};

	const loadEnvFile = useCallback(async (path: string) => {
		const p = path.trim();
		if (!p) return;
		setReadingFile(true);
		setFileError(null);
		try {
			setPasteText(await providerReadEnvFile(p));
		} catch (err) {
			setFileError(errMsg(err));
		} finally {
			setReadingFile(false);
		}
	}, []);

	const handlePickFile = async () => {
		try {
			let defaultPath: string | undefined;
			try {
				defaultPath = await homeDir();
			} catch {
				defaultPath = undefined;
			}
			const selected = await openFileDialog({
				directory: false,
				multiple: false,
				title: t("providers.selectEnvFileTitle"),
				defaultPath,
			});
			if (selected && typeof selected === "string") {
				setEnvPath(selected);
				await loadEnvFile(selected);
			}
		} catch (err) {
			setFileError(errMsg(err));
		}
	};

	useEffect(() => {
		if (!isImport) return;
		let disposed = false;
		let unlisten: (() => void) | null = null;
		getCurrentWebview()
			.onDragDropEvent((event) => {
				const p = event.payload;
				if (p.type === "enter" || p.type === "over") {
					setDragOver(true);
				} else if (p.type === "leave") {
					setDragOver(false);
				} else if (p.type === "drop") {
					setDragOver(false);
					const first = p.paths[0];
					if (first) {
						setEnvPath(first);
						void loadEnvFile(first);
					}
				}
			})
			.then((fn) => {
				if (disposed) fn();
				else unlisten = fn;
			})
			.catch(() => {});
		return () => {
			disposed = true;
			unlisten?.();
		};
	}, [isImport, loadEnvFile]);

	const presetLocksProtocol = !isBuiltin && !serviceMode && Boolean(selectedPreset && selectedPreset.id !== "custom");
	const touchField = (field: "id" | "url" | "apiOther" | "key") =>
		setTouchedFields((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
	const trimmedId = id.trim();
	const idError =
		!isBuiltin && (touchedFields.id || submitAttempted)
			? !trimmedId
				? t("providers.missingFieldsError", { fields: t("providers.fieldName") })
				: !saving && rows.some((r) => r.id === trimmedId && r.id !== effectiveEditingId)
					? t("providers.duplicateIdError", { id: trimmedId })
					: null
			: null;
	const urlError =
		!isBuiltin && (touchedFields.url || submitAttempted) && !baseUrl.trim()
			? t("providers.missingFieldsError", { fields: t("providers.fieldUrl") })
			: null;
	const apiOtherError =
		!isBuiltin && !serviceMode && apiChoice === OTHER_API && (touchedFields.apiOther || submitAttempted) && !apiOther.trim()
			? t("providers.enterApiToast")
			: null;
	const problemKey: Record<KeyInputProblem, string> = {
		envEmpty: "providers.envNameEmpty",
		envInvalid: "providers.envNameInvalid",
		envSecretRequired: "providers.envSecretRequired",
		plainLooksLikeName: "providers.plainLooksLikeName",
		plainRequired: "providers.errorEmptyKey",
	};
	const showKeyProblem =
		!authNone &&
		keyProblem !== null &&
		(keyAttempted ||
			touchedFields.key ||
			(keyProblem !== "envEmpty" && keyProblem !== "plainRequired" && keyProblem !== "envSecretRequired"));
	const shownEnvName = trimmedEnvName;
	const envStatus =
		editing?.key.kind === "envVar" && editing.key.envVar === shownEnvName
			? editing.key.envSet
			: sharedEnvOwners.length > 0 && sharedEnvSet
				? true
				: undefined;
	const activeAuthSeg = authNone ? "none" : keyMode;
	const fieldListSep = t("providers.fieldListSeparator");
	const sharedOwnerNames = formatProviderOwnerNames(sharedEnvOwners, fieldListSep);
	const autoConflictOwnerNames = formatProviderOwnerNames(autoEnvResolution.conflictedWith, fieldListSep);
	const envConflictNotice = useMemo(() => {
		if (activeAuthSeg !== "env") return null;
		if (sharedEnvOwners.length > 0) {
			const independentName = resolveUniqueEnvVar(
				autoBaseEnv || shownEnvName,
				rows,
				effectiveEditingId,
			).name;
			const switchToIndependent = () => {
				setEnvName(independentName);
				setEnvNameCustomized(false);
				setEditingEnvName(false);
			};
			if (apiKey.trim().length > 0) {
				return {
					tone: "warning" as const,
					message: t("providers.envSharedOverwriteNotice", { name: shownEnvName, owners: sharedOwnerNames }),
					actionLabel: t("providers.envUseIndependentBtn"),
					onAction: switchToIndependent,
				};
			}
			return {
				tone: "share" as const,
				message: sharedEnvSet
					? t("providers.envSharedReuseNotice", { name: shownEnvName, owners: sharedOwnerNames })
					: t("providers.envSharedUnsetNotice", { name: shownEnvName, owners: sharedOwnerNames }),
				actionLabel: t("providers.envRestoreIndependentBtn"),
				onAction: switchToIndependent,
			};
		}
		if (
			!envNameCustomized &&
			autoEnvResolution.conflictedWith.length > 0 &&
			shownEnvName === autoEnvResolution.name &&
			shownEnvName !== autoEnvResolution.baseName
		) {
			return {
				tone: "info" as const,
				message: t("providers.envAutoSuffixedNotice", {
					base: autoEnvResolution.baseName,
					owners: autoConflictOwnerNames,
					next: autoEnvResolution.name,
				}),
				actionLabel: t("providers.envShareOriginalBtn"),
				onAction: () => {
					setEnvName(autoEnvResolution.baseName);
					setEnvNameCustomized(true);
					setEditingEnvName(false);
				},
			};
		}
		return null;
	}, [
		activeAuthSeg,
		sharedEnvOwners,
		sharedOwnerNames,
		sharedEnvSet,
		apiKey,
		autoBaseEnv,
		shownEnvName,
		rows,
		effectiveEditingId,
		envNameCustomized,
		autoEnvResolution,
		autoConflictOwnerNames,
		t,
	]);

	return (
		<>
		<Modal
			onClose={() => void handleDismiss()}
			size={isImport ? "xl" : "none"}
			className={isImport ? undefined : "w-[calc(100vw-2rem)] max-w-[820px] max-h-[88vh]"}
			ariaLabel={editing ? t("providers.titleEdit") : isImport ? t("providers.titleImport") : t("providers.titleAdd")}
		>
			<div
				ref={dialogRef}
				className="@container flex min-h-0 flex-1 flex-col"
				onKeyDown={(e) => {
					if (e.key !== "Tab") return;
					const controls = Array.from(
						e.currentTarget.querySelectorAll<HTMLElement>(
							'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]',
						),
					).filter((control) => control.getClientRects().length > 0);
					const first = controls[0];
					const last = controls[controls.length - 1];
					if (e.shiftKey && document.activeElement === first) {
						e.preventDefault();
						last?.focus();
					} else if (!e.shiftKey && document.activeElement === last) {
						e.preventDefault();
						first?.focus();
					}
				}}
			>
				<div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-[var(--border-divider)] px-4 py-2.5">
					<div className="min-w-0">
						<div className="text-xs font-semibold tracking-[-0.018em] text-neutral-100">
							{editing ? t("providers.titleEdit") : isImport ? t("providers.titleImport") : t("providers.titleAdd")}
						</div>
						{!isImport && (
							<div className="mt-0.5 text-[11px] text-neutral-400">
								{editing ? t("providers.dialogEditSubtitle") : t("providers.dialogAddSubtitle")}
							</div>
						)}
					</div>
					<div className="flex shrink-0 items-center gap-1.5">
						{!editing && !isImport && (
							<>
								<button
									ref={presetBtnRef}
									type="button"
									aria-expanded={presetOpen}
									aria-haspopup="dialog"
									onClick={() => setPresetOpen((v) => !v)}
									className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg hairline bg-[var(--well-bg)] px-2.5 py-1 text-xs font-medium text-neutral-200 transition-all hover:bg-[var(--bg-hover)] active:scale-95"
								>
									<span
										className="h-2 w-2 shrink-0 rounded-full ring-1 ring-black/15"
										style={{ backgroundColor: selectedPreset?.color ?? "var(--accent)" }}
									/>
									<span>{selectedPreset ? selectedPreset.name : t("providers.startFromPreset")}</span>
									<ChevronDown className={`h-3 w-3 text-neutral-400 transition-transform ${presetOpen ? "rotate-180" : ""}`} />
								</button>
								{selectedPreset && (
									<button
										type="button"
										onClick={resetPreset}
										className="whitespace-nowrap rounded-lg hairline bg-transparent px-2 py-1 text-[11px] text-neutral-400 transition-colors hover:bg-[var(--bg-hover)] hover:text-neutral-200"
									>
										{t("providers.presetResetBtn")}
									</button>
								)}
								{presetOpen && (
									<FloatingLayer
										anchor={presetBtnRef.current}
										placement="bottom-end"
										offset={6}
										layer="popover"
										onDismiss={() => setPresetOpen(false)}
										ignoreRefs={[presetBtnRef]}
										role="dialog"
										aria-label={t("providers.startFromPreset")}
										className="w-[348px] max-w-[calc(100vw-2rem)] rounded-xl border border-[var(--border-divider)] bg-[var(--bg-panel)] p-3 shadow-xl"
									>
										<div className="mb-2 text-[11px] text-neutral-400">{t("providers.presetPopoverHint")}</div>
										<div className="grid grid-cols-2 gap-1.5">
											{PROVIDER_PRESETS.map((p) => (
												<button
													key={p.id}
													type="button"
													onClick={() => applyPreset(p.id)}
													className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-all active:scale-95 ${
														selectedPresetId === p.id
															? "border-[color-mix(in_srgb,var(--accent)_60%,transparent)] bg-[color-mix(in_srgb,var(--accent)_15%,transparent)] text-[var(--accent)]"
															: "hairline bg-[var(--well-bg)] text-neutral-200 hover:bg-[var(--bg-hover)]"
													}`}
												>
													<span className="h-2 w-2 shrink-0 rounded-full ring-1 ring-black/15" style={{ backgroundColor: p.color }} />
													<span className="min-w-0 flex-1 whitespace-nowrap">{p.name}</span>
													{p.noKey && (
														<span className="shrink-0 whitespace-nowrap rounded bg-neutral-800/80 px-1 py-0.5 text-[10px] text-neutral-400">
															{t("providers.keyModeNoneShort")}
														</span>
													)}
												</button>
											))}
										</div>
									</FloatingLayer>
								)}
							</>
						)}
						<button
							type="button"
							onClick={() => void handleDismiss()}
							aria-label={t("common.close")}
							className="rounded-md p-1 text-neutral-400 transition-all hover:bg-[var(--bg-hover)] hover:text-neutral-200 active:scale-95"
						>
							<X className="h-3.5 w-3.5" />
						</button>
					</div>
				</div>
				{isImport ? (
					<div className="flex-1 space-y-4 overflow-y-auto p-4">
						<div
							className={
								dragOver
									? "rounded-lg border border-dashed border-[var(--accent)] p-2"
									: "rounded-lg border border-dashed border-transparent p-2"
							}
						>
							<div className="flex items-center gap-1.5">
								<div className={labelCls}>{t("providers.readFileSection")}</div>
								<InfoTip text={t("providers.hiddenFileHint")} label={t("providers.infoTipAria")} />
							</div>
							<div className="mt-1.5 flex items-center gap-1.5">
								<input
									type="text"
									value={envPath}
									onChange={(e) => setEnvPath(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === "Enter" && !isComposing(e)) {
											e.preventDefault();
											void loadEnvFile(envPath);
										}
									}}
									placeholder="~/project/.env"
									aria-label={t("providers.envFilePathAria")}
									spellCheck={false}
									className="w-full rounded-lg hairline bg-[var(--well-bg)] px-3 py-1.5 font-mono text-xs text-neutral-200 placeholder:text-neutral-500 focus:outline-none"
								/>
								<button
									type="button"
									onClick={() => void loadEnvFile(envPath)}
									disabled={readingFile || envPath.trim() === ""}
									className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg hairline bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-[var(--bg-hover)] disabled:opacity-40"
								>
									{readingFile && <Loader2 className="h-3 w-3 animate-spin" />}
									<span>{t("providers.readFileBtn")}</span>
								</button>
								<button
									type="button"
									onClick={() => void handlePickFile()}
									className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg hairline bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-[var(--bg-hover)]"
								>
									<FolderOpen className="h-3 w-3" />
									<span>{t("providers.selectFileBtn")}</span>
								</button>
							</div>
							{fileError && (
								<div className="mt-1 select-text whitespace-pre-wrap break-words text-[11px] text-red-400">
									{fileError}
								</div>
							)}
						</div>
						<div>
							<div className="flex items-center gap-1.5">
								<label htmlFor="provider-import" className={labelCls}>
									{t("providers.pasteEnvLabel")}
								</label>
								<InfoTip text={t("providers.pasteEnvHint")} label={t("providers.infoTipAria")} />
							</div>
							<textarea
								id="provider-import"
								value={pasteText}
								onChange={(e) => setPasteText(e.target.value)}
								rows={6}
								spellCheck={false}
								autoComplete="off"
								className={`mt-1.5 ${inputCls} font-mono`}
								placeholder={"ANTHROPIC_API_KEY=sk-ant-xxx\nOPENAI_API_KEY=sk-xxx"}
							/>
						</div>

						{importPlan.length > 0 && (
							<div className="space-y-1.5">
								<div className="text-xs font-medium text-neutral-300">{t("providers.previewCount", { count: importable })}</div>
								{importPlan.map((item) => (
									<div
										key={item.entry.key}
										className="flex items-center justify-between rounded-lg bg-neutral-950 px-3 py-2 text-xs"
									>
										<span className="font-mono text-neutral-300">{item.entry.key}</span>
										<span className="flex items-center gap-2 text-[11px]">
											<span className="font-mono text-neutral-500">{maskKey(item.entry.value)}</span>
											{item.kind === "unknown" && <span className="text-neutral-500">{t("providers.importUnknown")}</span>}
											{item.kind === "create" && (
												<span className="text-emerald-400">{t("providers.importCreate", { name: item.preset.name })}</span>
											)}
											{item.kind === "setKey" && (
												<span className="text-amber-400">{t("providers.importUpdate", { name: item.row.displayName ?? item.row.id })}</span>
											)}
										</span>
									</div>
								))}
							</div>
						)}
						<p className="text-[11px] leading-relaxed text-neutral-500">{t("providers.keyPlainNote", { path: MODELS_YML_PATH })}</p>
					</div>
				) : (
					<div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3.5">
						{presetUndo && !editing && !isImport && (
							<div
								role="status"
								className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-divider)] bg-[var(--well-bg)]/70 px-3 py-1.5 text-xs text-neutral-300"
							>
								<span>{t("providers.presetSwitchedNotice", { name: presetUndo.name })}</span>
								<button
									type="button"
									onClick={undoPresetSwitch}
									className="whitespace-nowrap rounded-md border border-[var(--border-divider)] bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--bg-hover)]"
								>
									{t("common.undo")}
								</button>
							</div>
						)}
						{/* 1. Core connection & credentials */}
						<section className="shrink-0 space-y-2.5 rounded-xl border border-[var(--border-divider)] bg-[var(--well-bg)]/45 p-2.5">
							<div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-2">
								<div className="min-w-0">
									<div className="flex min-h-[22px] items-center gap-1">
										<label htmlFor="provider-name" className={labelCls}>
											{t("providers.nameLabel")}
										</label>
										{!isBuiltin && <span aria-hidden="true" className="text-xs font-medium text-rose-400">*</span>}
										<InfoTip
											text={isBuiltin ? t("providers.builtinNameHint") : t("providers.customNameHint")}
											label={t("providers.infoTipAria")}
										/>
									</div>
									<input
										id="provider-name"
										type="text"
										value={id}
										onChange={(e) => {
											const nextId = e.target.value;
											setId(nextId);
											if (!envNameCustomized) {
												setEnvName(uniqueDefaultEnvVarForId(nextId, rows, effectiveEditingId).name);
											}
										}}
										onBlur={() => touchField("id")}
										aria-invalid={Boolean(idError)}
										readOnly={isBuiltin}
										spellCheck={false}
										className={`mt-1.5 ${inputCls} font-mono ${isBuiltin ? "cursor-default opacity-70" : ""}`}
										placeholder={t("providers.namePlaceholder")}
									/>
									{idError && (
										<div role="alert" className="mt-1 select-text break-words text-[11px] text-rose-300">
											{idError}
										</div>
									)}
								</div>
								<div className="min-w-0">
									<div className="flex min-h-[22px] items-center justify-between gap-2">
										<label htmlFor="provider-api" className={labelCls}>
											{t("providers.apiLabel")}
										</label>
										{presetLocksProtocol && (
											<span className="whitespace-nowrap rounded bg-[var(--bg-active-fill)] px-1.5 py-0.5 text-[10px] text-neutral-400">
												{t("providers.presetProtocolLocked")}
											</span>
										)}
									</div>
									{isBuiltin ? (
										<div
											id="provider-api"
											className="mt-1.5 select-text break-all rounded-lg hairline bg-[var(--well-bg)] px-3 py-1.5 font-mono text-xs text-neutral-300"
										>
											{editing?.api ?? t("providers.unknownApi")}
										</div>
									) : (
										<NativeSelect
											id="provider-api"
											value={apiChoice}
											disabled={presetLocksProtocol}
											onChange={(e) => setApiChoice(e.target.value)}
											containerClassName="mt-1.5"
										>
											{serviceMode && <option value="">{t("providers.perModelApi")}</option>}
											{availableApis.map((a) => (
												<option key={a.value} value={a.value}>
													{a.label}
												</option>
											))}
											{!availableApis.some((a) => a.value === apiChoice) && apiChoice && apiChoice !== OTHER_API && (
												<option value={apiChoice}>
													{compactApiLabel(apiChoice)} ({apiChoice})
												</option>
											)}
											<option value={OTHER_API}>{t("providers.otherApiOption")}</option>
										</NativeSelect>
									)}
								</div>
							</div>

							{!isBuiltin && !presetLocksProtocol && apiChoice === OTHER_API && (
								<div>
									<input
										type="text"
										value={apiOther}
										onChange={(e) => setApiOther(e.target.value)}
										onBlur={() => touchField("apiOther")}
										aria-invalid={Boolean(apiOtherError)}
										aria-label={t("providers.otherApiAria")}
										spellCheck={false}
										className={`${inputCls} font-mono`}
										placeholder={t("providers.otherApiPlaceholder")}
									/>
									{apiOtherError && (
										<div role="alert" className="mt-1 select-text break-words text-[11px] text-rose-300">
											{apiOtherError}
										</div>
									)}
								</div>
							)}

							{serviceMode && (
								<div>
									<div className="flex items-center gap-1.5">
										<label htmlFor="provider-purpose" className={labelCls}>{t("providers.servicePurpose")}</label>
										<InfoTip text={t("providers.servicePurposeHint")} label={t("providers.infoTipAria")} />
									</div>
									<NativeSelect
										id="provider-purpose"
										value={purpose}
										containerClassName="mt-1.5"
										onChange={(event) => {
											const next = SERVICE_PURPOSES.find((p) => p.kind === event.target.value)!;
											setPurpose(next.kind);
											setModelRows((prev) => prev.map((row) => (row.id.trim() ? row : { ...row, kind: next.kind, api: next.apis[0] })));
										}}
									>
										{SERVICE_PURPOSES.map((p) => (
											<option key={p.kind} value={p.kind}>
												{t(p.key)}
											</option>
										))}
									</NativeSelect>
								</div>
							)}

							<div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-2">
								<div className="min-w-0">
									<div className="flex min-h-[22px] items-center gap-0.5">
										<label htmlFor="provider-url" className={labelCls}>
											{t("providers.urlLabel")}
										</label>
										{!isBuiltin && <span aria-hidden="true" className="text-xs font-medium text-rose-400">*</span>}
									</div>
									<input
										id="provider-url"
										type="text"
										value={baseUrl}
										onChange={(e) => setBaseUrl(e.target.value)}
										onBlur={() => touchField("url")}
										aria-invalid={Boolean(urlError)}
										spellCheck={false}
										className={`mt-1.5 ${inputCls} font-mono`}
										placeholder={isBuiltin ? (defaultBaseUrl ?? "https://api.example.com/v1") : "https://api.example.com/v1"}
									/>
									{urlError && (
										<div role="alert" className="mt-1 select-text break-words text-[11px] text-rose-300">
											{urlError}
										</div>
									)}
									{isBuiltin && <div className={hintCls}>{t("providers.builtinUrlHint")}</div>}
									{insecureHttpWarning(baseUrl) && (
										<p
											role="status"
											className="mt-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-[11px] leading-relaxed text-amber-300"
										>
											{insecureHttpWarning(baseUrl)}
										</p>
									)}
								</div>

								<div className="min-w-0">
									<div className="flex min-h-[22px] flex-wrap items-center justify-between gap-1.5">
										<div className="flex items-center gap-1">
											<label
												htmlFor={activeAuthSeg === "none" ? undefined : "provider-key"}
												className={labelCls}
											>
												{t("providers.apiKeyLabel")}
											</label>
											{activeAuthSeg === "plain" && (
												<InfoTip
													text={t("providers.keyPlainNote", { path: MODELS_YML_PATH })}
													label={t("providers.infoTipAria")}
												/>
											)}
										</div>
										<div
											role="radiogroup"
											aria-label={t("providers.keyInputLegend")}
											className="inline-flex shrink-0 items-center rounded-lg border border-[var(--border-divider)] bg-[var(--well-bg)] p-0.5"
										>
											{(
												[
													{ value: "plain", label: t("providers.keyModeDirectShort") },
													{ value: "env", label: t("providers.keyModeEnvShort") },
													{ value: "none", label: t("providers.keyModeNoneShort") },
												] as const
											).map((opt) => {
												const checked = activeAuthSeg === opt.value;
												return (
													<button
														key={opt.value}
														type="button"
														role="radio"
														aria-checked={checked}
														onClick={() => {
															if (opt.value === "none") {
																setAuthNone(true);
																setEditingEnvName(false);
															} else {
																setAuthNone(false);
																if (opt.value === "env") {
																	if (!envNameCustomized) {
																		setEnvName(autoEnvResolution.name);
																	}
																} else {
																	setEditingEnvName(false);
																}
																setKeyMode(opt.value);
															}
														}}
														className={`whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] transition-colors ${
															checked
																? "bg-[var(--bg-panel)] font-medium text-neutral-100 shadow-2xs"
																: "text-neutral-400 hover:text-neutral-200"
														}`}
													>
														{opt.label}
													</button>
												);
											})}
										</div>
									</div>

									{activeAuthSeg !== "none" && (
										<div className="mt-1.5">
											<div className="relative">
												<input
													id="provider-key"
													type={showKey ? "text" : "password"}
													value={apiKey}
													onChange={(e) => setApiKey(e.target.value)}
													onBlur={() => touchField("key")}
													autoComplete="new-password"
													aria-invalid={showKeyProblem && keyProblem !== "envEmpty" && keyProblem !== "envInvalid"}
													className={`${inputCls} pr-9 font-mono`}
													placeholder={
														activeAuthSeg === "env" && sharedEnvOwners.length > 0 && sharedEnvSet
															? t("providers.keepSharedEnvPlaceholder", { names: sharedOwnerNames })
															: editing &&
																	((activeAuthSeg === "plain" &&
																		editing.key.kind !== "missing" &&
																		editing.key.kind !== "none" &&
																		editing.key.kind !== "envVar") ||
																		(activeAuthSeg === "env" &&
																			editing.key.kind === "envVar" &&
																			editing.key.envVar === shownEnvName &&
																			editing.key.envSet === true))
																? t("providers.keepUnchangedPlaceholder")
																: "sk-xxx"
													}
												/>
												<button
													type="button"
													onClick={() => setShowKey((value) => !value)}
													title={showKey ? t("providers.hideKey") : t("providers.showKey")}
													aria-label={showKey ? t("providers.hideKey") : t("providers.showKey")}
													className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-neutral-500 transition-all hover:text-neutral-200 active:scale-95"
												>
													{showKey ? <EyeOff size={14} /> : <Eye size={14} />}
												</button>
											</div>

											{activeAuthSeg === "env" && (
												<div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-neutral-400">
													<Shield className="h-3 w-3 shrink-0 text-emerald-400/90" aria-hidden="true" />
													<span className="whitespace-nowrap">{t("providers.envVarNameShort")}</span>
													{editingEnvName ? (
														<div className="inline-flex min-w-0 flex-1 items-center gap-1">
															<input
																ref={envNameInputRef}
																id="provider-env-name"
																type="text"
																value={envName}
																onChange={(e) => {
																	setEnvName(normalizeEnvNameInput(e.target.value));
																	setEnvNameCustomized(true);
																}}
																onBlur={() => {
																	touchField("key");
																	setEditingEnvName(false);
																}}
																onKeyDown={(e) => {
																	if (isComposing(e)) return;
																	if (e.key === "Enter" || e.key === "Escape") {
																		e.preventDefault();
																		e.stopPropagation();
																		touchField("key");
																		setEditingEnvName(false);
																	}
																}}
																spellCheck={false}
																autoCapitalize="characters"
																autoComplete="off"
																aria-label={t("providers.envNameLabel")}
																aria-invalid={showKeyProblem && (keyProblem === "envEmpty" || keyProblem === "envInvalid")}
																placeholder={t("providers.envNamePlaceholder")}
																className="min-w-[120px] flex-1 rounded-md hairline bg-[var(--well-bg)] px-2 py-0.5 font-mono text-[11px] text-neutral-200 placeholder:text-neutral-500 focus:outline-none focus:ring-1 focus:ring-[color-mix(in_srgb,var(--accent)_50%,transparent)]"
															/>
															<button
																type="button"
																onMouseDown={(e) => e.preventDefault()}
																onClick={() => {
																	touchField("key");
																	setEditingEnvName(false);
																}}
																className="whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--bg-hover)]"
															>
																{t("providers.envVarDoneBtn")}
															</button>
														</div>
													) : (
														<>
															<button
																type="button"
																onClick={() => setEditingEnvName(true)}
																title={t("providers.envVarEditTitle")}
																className="max-w-full truncate whitespace-nowrap rounded-md hairline bg-[var(--well-bg)] px-1.5 py-0.5 font-mono text-[11px] text-neutral-200 transition-colors hover:bg-[var(--bg-hover)]"
															>
																{shownEnvName || t("providers.envVarAutoEmpty")}
															</button>
															<button
																type="button"
																onClick={() => setEditingEnvName(true)}
																className="whitespace-nowrap rounded px-1 py-0.5 text-[11px] text-[var(--accent)] hover:bg-[var(--bg-hover)]"
															>
																{t("providers.envVarModifyBtn")}
															</button>
															{envStatus !== undefined && (
																<span className={`whitespace-nowrap ${envStatus === true ? "text-emerald-400" : "text-amber-400"}`}>
																	{envStatus === true ? t("providers.envProtectedReady") : t("providers.envProtectedMissing")}
																</span>
															)}
															<InfoTip text={t("providers.envProtectedInfo")} label={t("providers.infoTipAria")} />
														</>
													)}
												</div>
											)}
											{activeAuthSeg === "env" && envConflictNotice && (
												<EnvVarConflictNotice
													tone={envConflictNotice.tone}
													message={envConflictNotice.message}
													actionLabel={envConflictNotice.actionLabel}
													onAction={envConflictNotice.onAction}
												/>
											)}
										</div>
									)}

									{activeAuthSeg === "none" && (
										<div className="mt-1.5 flex h-[30px] items-center rounded-lg border border-dashed border-[var(--border-divider)] bg-[var(--well-bg)] px-3 text-[11px] text-neutral-400">
											{t("providers.authNoneCheck")}
										</div>
									)}

									{showKeyProblem && keyProblem && (
										<div role="alert" className="mt-1 select-text break-words text-[11px] text-rose-300">
											{t(problemKey[keyProblem])}
										</div>
									)}
								</div>
							</div>
						</section>

						{/* 2. Models table: header batch adjust + flexible scrollable rows + pinned add bar */}
						<section className="flex min-h-[300px] flex-1 flex-col gap-2 rounded-xl border border-[var(--border-divider)] bg-[var(--well-bg)]/45 p-2.5">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex shrink-0 items-center gap-2">
									<span className={`${labelCls} whitespace-nowrap`}>
										{isBuiltin ? t("providers.modelsHeaderExtra") : t("providers.modelsHeaderAll")}
									</span>
									{(isBuiltin || (!serviceMode && autoDiscover)) && (
										<InfoTip
											text={[
												isBuiltin
													? t("providers.builtinModelsHint", { count: Math.max(0, (editing?.models.length ?? 0) - (editing?.extraModels.length ?? 0)) })
													: null,
												!isBuiltin && !serviceMode && autoDiscover
													? t("providers.autoDiscoverModelsHeaderHint")
													: null,
											].filter(Boolean).join("\n")}
											label={t("providers.infoTipAria")}
										/>
									)}
									<span className="inline-flex items-center whitespace-nowrap rounded-full bg-[var(--bg-active-fill)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-neutral-300">
										{isFiltering ? `${visibleModelEntries.length} / ${modelRows.length}` : modelRows.length}
									</span>
								</div>
								<div className="flex flex-wrap items-center gap-1.5">
									{!isBuiltin && !serviceMode && (
										<div className="inline-flex items-center gap-1">
											<button
												type="button"
												role="switch"
												aria-checked={autoDiscover}
												onClick={() => setAutoDiscover((v) => !v)}
												className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1 text-xs font-medium transition-all active:scale-95 ${
													autoDiscover
														? "border border-[color-mix(in_srgb,var(--accent)_45%,transparent)] bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]"
														: "hairline bg-[var(--bg-panel)] text-neutral-300 hover:bg-[var(--bg-hover)]"
												}`}
											>
												<span
													aria-hidden="true"
													className={`h-2 w-2 rounded-full transition-colors ${
														autoDiscover ? "bg-[var(--accent)]" : "bg-neutral-500"
													}`}
												/>
												<span>{t("providers.autoDiscoverLabel")}</span>
											</button>
											<InfoTip text={t("providers.autoDiscoverHint")} label={t("providers.infoTipAria")} />
										</div>
									)}
									<button
										type="button"
										onClick={() => void handleProbeAll()}
										disabled={!effectiveBaseUrl || probingAll || probeableEntries.length === 0}
										title={
											!effectiveBaseUrl
												? t("providers.probeNeedUrl")
												: testableModels.length === 0
													? t("providers.probeNoModels")
													: probeableEntries.length === 0
														? t("providers.probeUnsupportedApi")
														: t("providers.probeAllRowTitle")
										}
										className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg hairline bg-[var(--bg-panel)] px-2.5 py-1 text-xs font-medium text-neutral-200 transition-all hover:bg-[var(--bg-hover)] active:scale-95 disabled:opacity-40"
									>
										{probingAll ? <Loader2 className="h-3 w-3 animate-spin" /> : <Activity className="h-3 w-3" />}
										<span>
											{isFiltering
												? t("providers.probeMatchedBtn", { count: probeableEntries.length })
												: t("providers.probeAllBtn")}
										</span>
									</button>
									<button
										type="button"
										onClick={() => void handleFetchModels()}
										disabled={fetchingModels}
										className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-[color-mix(in_srgb,var(--accent)_45%,transparent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] transition-all hover:bg-[color-mix(in_srgb,var(--accent)_18%,transparent)] active:scale-95 disabled:opacity-40"
									>
										{fetchingModels ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
										<span>{t("providers.fetchModelsBtn")}</span>
									</button>
								</div>
							</div>


							<SearchInput
								value={modelSearch}
								onChange={handleModelSearchChange}
								placeholder={t("providers.modelSearchPlaceholder")}
								ariaLabel={t("providers.modelSearchAria")}
								iconSize={13}
								className="w-full"
								inputClassName={`w-full rounded-lg hairline bg-[var(--bg-panel)] py-1 pl-7 text-xs text-neutral-200 placeholder:text-neutral-500 focus:outline-none focus:ring-1 focus:ring-[var(--accent)] ${modelSearch ? "pr-7" : "pr-2.5"}`}
							/>

							<div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-divider)] bg-[var(--bg-panel)]">
								<div className={`${MODEL_TABLE_GRID} shrink-0 border-b border-[var(--border-divider)] bg-[var(--bg-active-fill)] px-3 py-1.5 text-[11px] font-medium text-neutral-400`}>
									<span>{t("providers.colModelId")}</span>
									<span>{t("providers.colContextWindow")}</span>
									<span>{t("providers.colMaxTokens")}</span>
									<span className="text-right">{t("providers.colActions")}</span>
								</div>

								{!serviceMode && (() => {
									const batchDisabled = isFiltering && visibleModelEntries.length === 0;
									const hasFilteredRowLimits =
										isFiltering && visibleModelEntries.some(({ row }) => Boolean(row.contextWindow || row.maxTokens));
									const canBatchClear = isFiltering
										? visibleModelEntries.length > 0 &&
											Boolean(filteredBatchContextWindow || filteredBatchMaxTokens || hasFilteredRowLimits)
										: Boolean(providerWindow || batchMaxTokens);
									const batchLabel = isFiltering
										? t("providers.batchAdjustMatchedLabel", { count: visibleModelEntries.length })
										: t("providers.batchAdjustLabel");
									return (
										<div className={`${MODEL_TABLE_GRID} shrink-0 border-b border-[var(--border-divider)] bg-[var(--well-bg)]/55 px-3 py-1.5`}>
											<span title={batchLabel} className="truncate whitespace-nowrap text-[11px] text-neutral-400">
												{batchLabel}
											</span>
											<input
												type="text"
												inputMode="numeric"
												value={isFiltering ? filteredBatchContextWindow : providerWindow}
												aria-label={t("providers.colContextWindow")}
												disabled={batchDisabled}
												onChange={(e) => {
													const value = digitsOnly(e.target.value);
													if (isFiltering) {
														setFilteredBatchContextWindow(value);
														setModelRows((prev) =>
															prev.map((row, i) => (visibleIndexSet.has(i) ? { ...row, contextWindow: value } : row)),
														);
														return;
													}
													setProviderWindowChanged(true);
													setProviderWindow(value);
													setModelRows((prev) => prev.map((row) => ({ ...row, contextWindow: value })));
												}}
												className={`${batchCellCls} disabled:opacity-40`}
												placeholder={t("providers.batchContextPlaceholder")}
											/>
											<input
												type="text"
												inputMode="numeric"
												value={isFiltering ? filteredBatchMaxTokens : batchMaxTokens}
												aria-label={t("providers.batchMaxTokensAria")}
												disabled={batchDisabled}
												onChange={(e) => {
													const value = digitsOnly(e.target.value);
													if (isFiltering) {
														setFilteredBatchMaxTokens(value);
														setModelRows((prev) =>
															prev.map((row, i) => (visibleIndexSet.has(i) ? { ...row, maxTokens: value } : row)),
														);
														return;
													}
													setBatchMaxTokens(value);
													setModelRows((prev) => prev.map((row) => ({ ...row, maxTokens: value })));
												}}
												className={`${batchCellCls} disabled:opacity-40`}
												placeholder={t("providers.batchMaxTokensPlaceholder")}
											/>
											<div className="text-right">
												{canBatchClear ? (
													<button
														type="button"
														onClick={() => {
															if (isFiltering) {
																setFilteredBatchContextWindow("");
																setFilteredBatchMaxTokens("");
																setModelRows((prev) =>
																	prev.map((row, i) =>
																		visibleIndexSet.has(i) ? { ...row, contextWindow: "", maxTokens: "" } : row,
																	),
																);
																return;
															}
															setProviderWindowChanged(true);
															setProviderWindow("");
															setBatchMaxTokens("");
															setModelRows((prev) => prev.map((row) => ({ ...row, contextWindow: "", maxTokens: "" })));
														}}
														className="whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] text-neutral-400 hover:bg-[var(--bg-hover)] hover:text-neutral-200"
													>
														{t("providers.batchClearBtn")}
													</button>
												) : (
													<span className="whitespace-nowrap text-[11px] text-neutral-500">
														{isFiltering ? t("providers.batchSyncMatchedTip") : t("providers.batchSyncTip")}
													</span>
												)}
											</div>
										</div>
									);
								})()}

								<div
									ref={rowsContainerRef}
									className="min-h-[110px] flex-1 divide-y divide-[var(--border-divider)] overflow-y-auto"
								>
									{modelRows.length === 0 ? (
										<div className="flex min-h-[110px] h-full items-center justify-center px-6 text-center text-xs text-neutral-500">
											{isBuiltin
												? t("providers.builtinNoExtraModels")
												: autoDiscover
													? t("providers.autoDiscoverNoModels")
													: t("providers.customNoModels")}
										</div>
									) : visibleModelEntries.length === 0 ? (
										<div className="flex min-h-[110px] h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-neutral-500">
											<span>{t("providers.noMatchingModels")}</span>
											<button
												type="button"
												onClick={clearModelSearch}
												className="whitespace-nowrap rounded-lg hairline bg-[var(--well-bg)] px-2.5 py-1 text-xs font-medium text-neutral-200 transition-all hover:bg-[var(--bg-hover)] active:scale-95"
											>
												{t("providers.clearModelSearchBtn")}
											</button>
										</div>
									) : (
										visibleModelEntries.map(({ row, index }) => {
											const mid = row.id.trim();
											const rowApi = (row.api?.trim() || api).trim();
											const rowApiSupported = isProbeSupportedApi(rowApi);
											const rowUseDraft =
												!editing ||
												hasUnsavedProbeConfig ||
												Boolean(row.api?.trim() && row.api.trim() !== (editing.api ?? "").trim()) ||
												!editing.testable;
											const modelTest = mid
												? rowUseDraft
													? draftModelTests[`${mid}::${rowApi}`]
													: editing
														? modelTests[`${editing.id}::${mid}`]
														: undefined
												: undefined;
											const testingModel = modelTest?.state === "testing";
											const testedDone = modelTest?.state === "done";
											const failed = isProbeFailed(modelTest);
											const testTitle = !effectiveBaseUrl
												? t("providers.probeNeedUrl")
												: !rowApiSupported
													? t("providers.probeUnsupportedApi")
													: !mid
														? t("providers.probeNeedModelId")
														: testedDone
															? `${modelTest.result.detail}${t("providers.latencyOpen")}${modelTest.result.latencyMs}ms${t("providers.latencyClose")}`
															: t("providers.testModelTitle", { id: mid });
											const hasModelOverride = Boolean(row.kind || row.api);
											const showPerModelFields = serviceMode || (hasModelOverride && expandedModelRows.has(index));
											const overrideBadgeText = row.api
												? compactApiLabel(row.api)
												: row.kind
													? (SERVICE_PURPOSES.find((p) => p.kind === row.kind) ? t(SERVICE_PURPOSES.find((p) => p.kind === row.kind)!.key) : row.kind)
													: "";
											return (
												<div
													// biome-ignore lint/suspicious/noArrayIndexKey: rows have no stable identity while being typed
													key={index}
													className="px-3 py-1.5"
												>
													<div className={MODEL_TABLE_GRID}>
														<div className="flex min-w-0 items-center gap-1.5">
															<input
																type="text"
																value={row.id}
																onChange={(e) => handleModelRowChange(index, "id", e.target.value)}
																aria-label={t("providers.modelIdAria", { index: index + 1 })}
																className={`${cellCls} min-w-0 flex-1`}
																placeholder={t("providers.modelIdPlaceholder")}
															/>
															{!serviceMode && hasModelOverride && (
																<button
																	type="button"
																	onClick={() => toggleModelRowExpanded(index)}
																	aria-expanded={showPerModelFields}
																	aria-label={t("providers.modelProtocolOverrideAria", { id: mid || String(index + 1) })}
																	className="shrink-0 whitespace-nowrap rounded-md border border-[var(--border-divider)] bg-[var(--well-bg)] px-1.5 py-0.5 text-[10px] text-neutral-300 transition-colors hover:bg-[var(--bg-hover)] hover:text-neutral-100"
																>
																	{overrideBadgeText}
																</button>
															)}
														</div>
														<input
															type="text"
															inputMode="numeric"
															value={row.contextWindow}
															onChange={(e) => handleModelRowChange(index, "contextWindow", digitsOnly(e.target.value))}
															aria-label={t("providers.contextWindowAria", { index: index + 1 })}
															className={cellCls}
															placeholder={t("providers.contextWindowPlaceholder")}
														/>
														<input
															type="text"
															inputMode="numeric"
															value={row.maxTokens}
															onChange={(e) => handleModelRowChange(index, "maxTokens", digitsOnly(e.target.value))}
															aria-label={t("providers.maxTokensAria", { index: index + 1 })}
															className={cellCls}
															placeholder={t("providers.maxTokensPlaceholder")}
														/>
														<div className="flex items-center justify-end gap-1">
															<button
																type="button"
																onClick={() => mid && void probeSingleModel(mid, row.api ?? undefined)}
																disabled={!effectiveBaseUrl || !rowApiSupported || !mid || testingModel}
																title={testTitle}
																aria-label={t("providers.testModelAria", { id: mid || String(index + 1) })}
																className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md hairline px-1.5 py-0.5 text-[11px] transition-colors disabled:opacity-40 ${
																	testedDone
																		? failed
																			? "border-rose-700/40 bg-rose-950/30 text-rose-300"
																			: "border-emerald-700/40 bg-emerald-950/30 text-emerald-300"
																		: "bg-[var(--well-bg)] text-neutral-300 hover:bg-[var(--bg-hover)]"
																}`}
															>
																{testingModel ? (
																	<Loader2 className="h-3 w-3 animate-spin" />
																) : testedDone ? (
																	failed ? <CircleX className="h-3 w-3" /> : <CircleCheck className="h-3 w-3" />
																) : null}
																<span>
																	{testingModel
																		? t("providers.modelTestRunning")
																		: testedDone
																			? failed
																				? t("providers.modelTestFail")
																				: t("providers.modelTestOk")
																			: t("providers.testBtn")}
																</span>
															</button>
															<button
																type="button"
																onClick={() => removeModelRow(index)}
																aria-label={t("providers.deleteModelAria", { index: index + 1 })}
																title={t("providers.deleteModelTitle")}
																className="flex h-6 w-6 items-center justify-center rounded-md text-neutral-400 transition-all hover:bg-rose-950/40 hover:text-rose-300 active:scale-95"
															>
																<X className="h-3.5 w-3.5" />
															</button>
														</div>
													</div>
													{showPerModelFields && (
														<div className={`mt-1.5 grid gap-2 pb-1 ${serviceMode || row.kind ? "grid-cols-2" : "grid-cols-[minmax(0,1fr)_auto] items-end"}`}>
															{(serviceMode || row.kind) && (
																<label className="text-[11px] text-neutral-400">
																	{t("providers.servicePurpose")}
																	<NativeSelect
																		value={row.kind ?? ""}
																		containerClassName="mt-1"
																		onChange={(event) => {
																			const next = SERVICE_PURPOSES.find((p) => p.kind === event.target.value);
																			setModelRows((prev) =>
																				prev.map((r, i) =>
																					i === index
																						? { ...r, kind: event.target.value || undefined, api: next?.apis[0] }
																						: r,
																				),
																			);
																		}}
																	>
																		<option value="">{t("providers.inheritPurpose")}</option>
																		<option value="chat">{t("providers.purposeChat")}</option>
																		{row.kind && row.kind !== "chat" && !SERVICE_PURPOSES.some((p) => p.kind === row.kind) && (
																			<option value={row.kind}>{row.kind}</option>
																		)}
																		{SERVICE_PURPOSES.map((p) => (
																			<option key={p.kind} value={p.kind}>
																				{t(p.key)}
																			</option>
																		))}
																	</NativeSelect>
																</label>
															)}
															<label className="text-[11px] text-neutral-400">
																{t("providers.apiLabel")}
																<NativeSelect
																	value={row.api ?? ""}
																	containerClassName="mt-1"
																	onChange={(event) => handleModelRowChange(index, "api", event.target.value)}
																>
																	<option value="">{t("providers.inheritApi")}</option>
																	{[
																		...new Set([
																			...(SERVICE_PURPOSES.find((p) => p.kind === row.kind)?.apis ?? KNOWN_APIS.map((a) => a.value)),
																			...(row.api ? [row.api] : []),
																		]),
																	].map((value) => (
																		<option key={value} value={value}>
																			{SERVICE_API_LABELS[value] ?? KNOWN_APIS.find((a) => a.value === value)?.label ?? value}
																		</option>
																	))}
																</NativeSelect>
															</label>
															{!serviceMode && !row.kind && (
																<button
																	type="button"
																	onClick={() => {
																		setModelRows((prev) =>
																			prev.map((r, i) => (i === index ? { ...r, kind: undefined, api: undefined } : r)),
																		);
																		setExpandedModelRows((prev) => {
																			const next = new Set(prev);
																			next.delete(index);
																			return next;
																		});
																	}}
																	className="whitespace-nowrap rounded-lg hairline bg-[var(--well-bg)] px-2.5 py-1.5 text-[11px] text-neutral-300 hover:bg-[var(--bg-hover)]"
																>
																	{t("providers.modelProtocolClearBtn")}
																</button>
															)}
														</div>
													)}
												</div>
											);
										})
									)}
								</div>

								{/* Pinned bottom add-model bar */}
								<div className="flex shrink-0 items-center gap-2 border-t border-[var(--border-divider)] bg-[var(--bg-active-fill)]/55 px-3 py-2">
									<input
										type="text"
										value={newModelInput}
										onChange={(e) => setNewModelInput(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter" && !isComposing(e)) {
												e.preventDefault();
												appendFromInput(newModelInput);
											}
										}}
										onPaste={(e) => {
											const text = e.clipboardData.getData("text");
											if (/[\s,，\n]/.test(text)) {
												e.preventDefault();
												appendFromInput(`${newModelInput} ${text}`);
											}
										}}
										aria-label={t("providers.newModelInputAria")}
										spellCheck={false}
										className="w-full rounded-lg hairline bg-[var(--well-bg)] px-2.5 py-1 font-mono text-xs text-neutral-200 placeholder:text-neutral-500 focus:ring-1 focus:ring-[color-mix(in_srgb,var(--accent)_50%,transparent)] focus:outline-none"
										placeholder={t("providers.newModelInputPlaceholder")}
									/>
									<button
										type="button"
										onClick={() => appendFromInput(newModelInput)}
										disabled={newModelInput.trim() === ""}
										className="shrink-0 whitespace-nowrap rounded-lg hairline bg-[var(--bg-panel)] px-3 py-1 text-xs font-medium text-neutral-200 transition-all hover:bg-[var(--bg-hover)] active:scale-95 disabled:opacity-40"
									>
										{t("providers.addModelBtn")}
									</button>
								</div>
							</div>
						</section>
					</div>
				)}

				{formError && formError !== idError && formError !== urlError && formError !== apiOtherError && (
					<div
						role="alert"
						className="mx-4 mb-2 select-text rounded-xl border border-rose-800/40 bg-rose-950/20 px-3 py-2 text-xs text-rose-300"
					>
						{formError}
					</div>
				)}

				<div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-divider)] px-4 py-2.5">
					{editing && (
						<div className="mr-auto flex flex-wrap items-center gap-2">
							<button
								type="button"
								onClick={() => void runTest(editing.id)}
								disabled={!editing.testable || test?.state === "testing"}
								title={editing.testable ? t("providers.testSavedConfig") : t("providers.cannotTestReason")}
								className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg hairline bg-[var(--bg-active-fill)] px-2.5 py-1.5 text-xs text-neutral-300 transition-all hover:bg-[var(--bg-hover)] hover:text-[var(--text)] active:scale-95 disabled:opacity-40"
							>
								{test?.state === "testing" ? (
									<Loader2 className="h-3 w-3 animate-spin" />
								) : (
									<Activity className="h-3 w-3" />
								)}
								<span>{t("providers.testConnBtn")}</span>
							</button>
							{test?.state === "done" && (
								<span
									className={`whitespace-nowrap text-[11px] ${test.result.ok ? "text-emerald-400" : "text-rose-400"}`}
								>
									{test.result.ok ? t("providers.connSuccess") : t("providers.connFailed")}
								</span>
							)}
							{editing.origin !== "builtin" && (
								<button
									type="button"
									onClick={() => void handleRemove()}
									disabled={removing}
									className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg hairline bg-[var(--bg-active-fill)] px-2.5 py-1.5 text-xs text-neutral-300 transition-all hover:bg-rose-950/40 hover:text-rose-300 active:scale-95 disabled:opacity-40"
								>
									{isOverride ? <RotateCcw className="h-3 w-3" /> : <Trash2 className="h-3 w-3" />}
									<span>{isOverride ? t("providers.resetOverrideBtn") : t("common.delete")}</span>
								</button>
							)}
						</div>
					)}
					<button
						type="button"
						onClick={() => void handleDismiss()}
						className="rounded-lg px-3 py-1.5 text-xs text-neutral-400 transition-all hover:bg-[var(--bg-hover)] hover:text-neutral-200 active:scale-95"
					>
						{t("common.cancel")}
					</button>
					{isImport ? (
						<button
							type="button"
							disabled={importable === 0 || importing}
							onClick={() => void handleImport()}
							className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-fg)] shadow-sm transition-all hover:bg-[var(--accent-hover)] active:scale-95 disabled:opacity-40"
						>
							{importing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
							<span>{t("providers.confirmImportBtn", { count: importable })}</span>
						</button>
					) : (
						<button
							type="button"
							disabled={saving}
							onClick={() => void handleSave()}
							className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-fg)] shadow-sm transition-all hover:bg-[var(--accent-hover)] active:scale-95 disabled:opacity-40"
						>
							{saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
							<span>{t("common.save")}</span>
						</button>
					)}
				</div>
			</div>
		</Modal>

			{discoveredModels && (
				<ModelPickerModal
					models={discoveredModels.models}
					providerId={editing?.id ?? null}
					initialCategory={pickerCategory}
					existingModelIds={new Set(modelRows.map((r) => r.id.trim()).filter(Boolean))}
					onClose={() => setDiscovery(null)}
					onAppend={(ids) => replaceModelRows(ids, true)}
					onReplace={(ids) => replaceModelRows(ids, false)}
				/>
			)}
		</>
	);
}
