import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { errMsg } from "../../lib/dialogs";
import { type ModelImageInputEdit, ompModelImageInputOverrides, ompSetModelImageInputs } from "../../lib/ipc";
import { useModelCatalog } from "../../stores/modelCatalog";
import { invalidateWarmDrafts } from "../sessions/draftSession";
import { markImageSessionsStale } from "../sessions/modelRegistrySync";
import {
	deriveImageCapabilitySuggestions,
	type ImageCapabilitySuggestion,
	imagePairKey,
	readImageCapabilityIgnores,
	writeImageCapabilityIgnores,
} from "./imageCapabilities";
import { useProviders } from "./store";

interface ImageCapabilityState {
	overrides: ReadonlyMap<string, boolean> | null;
	ignored: ReadonlySet<string>;
	loadError: string | null;
	saving: boolean;
}

export const useImageCapabilityState = create<ImageCapabilityState>(() => ({
	overrides: null,
	ignored: typeof localStorage === "undefined" ? new Set() : readImageCapabilityIgnores(localStorage),
	loadError: null,
	saving: false,
}));

async function refreshOverrides() {
	const entries = await ompModelImageInputOverrides();
	useImageCapabilityState.setState({
		overrides: new Map(entries.map(({ providerId, modelId, imageInput }) => [imagePairKey(providerId, modelId), imageInput])),
		loadError: null,
	});
}

let loading: Promise<void> | null = null;
function loadImageCapabilityOverrides() {
	if (useImageCapabilityState.getState().saving) return;
	loading ??= Promise.resolve().then(refreshOverrides).catch((error) => {
		useImageCapabilityState.setState({ loadError: errMsg(error) });
	}).finally(() => { loading = null; });
}

export async function saveImageCapabilityOverrides(
	items: readonly ImageCapabilitySuggestion[],
	undoRevision: string | null,
) {
	useImageCapabilityState.setState({ saving: true });
	try {
		await loading;
		const entries: ModelImageInputEdit[] = items.map(({ provider, modelId }) => ({
			providerId: provider.id, modelId, imageInput: undoRevision === null ? true : null,
		}));
		const revision = await ompSetModelImageInputs(entries, undoRevision);
		markImageSessionsStale(entries);
		await Promise.all([
			refreshOverrides().catch((error) => {
				useImageCapabilityState.setState({ overrides: null, loadError: errMsg(error) });
			}),
			useModelCatalog.getState().refresh([...new Set(entries.map((entry) => entry.providerId))]),
			invalidateWarmDrafts().catch(() => {}),
		]);
		const catalog = useModelCatalog.getState();
		const enabled = new Set(catalog.models?.filter(m => m.imageInput).map(m => imagePairKey(m.provider, m.id)));
		const verified = !catalog.error && entries.every(e => enabled.has(imagePairKey(e.providerId, e.modelId)));
		return { revision, verified };
	} finally {
		useImageCapabilityState.setState({ saving: false });
	}
}

export function setImageCapabilityIgnored(fingerprints: readonly string[], value: boolean) {
	const ignored = new Set(useImageCapabilityState.getState().ignored);
	for (const fingerprint of fingerprints) {
		if (value) ignored.add(fingerprint);
		else ignored.delete(fingerprint);
	}
	writeImageCapabilityIgnores(localStorage, ignored);
	useImageCapabilityState.setState({ ignored });
}

let loadingRows: Promise<void> | null = null;
const EMPTY_GROUPS: Map<string, ImageCapabilitySuggestion[]> = new Map();

export function useImageCapabilityGroups() {
	const rows = useProviders((s) => s.rows);
	const loaded = useProviders((s) => s.loaded);
	const error = useProviders((s) => s.error);
	const catalog = useModelCatalog((s) => s.models);
	const current = useModelCatalog((s) => !s.error && s.status === "unverified");
	const overrides = useImageCapabilityState((s) => s.overrides);
	const ignored = useImageCapabilityState((s) => s.ignored);
	const canReview = useMemo(() => current && Boolean(catalog?.some((model) => model.imageInput === true)
		&& catalog.some((model) => model.imageInput === false && !model.imageReviewBlocked)), [catalog, current]);

	useEffect(() => {
		if (!canReview) return;
		if (!loaded && !loadingRows) {
			loadingRows = useProviders.getState().load().finally(() => { loadingRows = null; });
		}
		loadImageCapabilityOverrides();
	}, [canReview, catalog, loaded, rows]);

	return useMemo(() => canReview && catalog && loaded && !error && overrides
		? deriveImageCapabilitySuggestions(catalog, rows, overrides, ignored)
		: EMPTY_GROUPS, [canReview, catalog, loaded, error, overrides, rows, ignored]);
}

/** Whether the Providers settings entry needs attention; never initiates an upstream probe. */
export function useImageCapabilityNotice(): boolean {
	return useImageCapabilityGroups().size > 0;
}
