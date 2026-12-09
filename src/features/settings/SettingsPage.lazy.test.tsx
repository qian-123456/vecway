// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Suspense, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import { useUi } from "../../stores/ui";

const deferred = vi.hoisted(() => ({
	resolveSlow: null as (() => void) | null,
}));

vi.mock("./store", () => ({
	useSettings: create(() => ({ settings: {}, error: null, load: vi.fn(async () => {}) })),
	DEFAULT_SETTINGS: {},
	ensureSettings: (v: unknown) => v,
}));

vi.mock("./ompConfigStore", () => ({
	useOmpConfigStore: create(() => ({
		entries: [
			{
				key: "advisor.continueSeverity",
				value: "concern",
				valueType: "enum",
				description: "Minimum severity",
				redacted: false,
				tab: "model",
			},
		],
		loaded: true,
		loading: false,
		error: null,
		load: vi.fn(async () => {}),
	})),
}));

vi.mock("./sections", async () => {
	const { lazy } = await import("react");
	const SlowSection = lazy(
		() =>
			new Promise<{ default: ComponentType }>((resolve) => {
				deferred.resolveSlow = () => {
					resolve({ default: () => <div data-testid="slow-section">slow loaded</div> });
				};
			}),
	);
	return {
		SECTION_COMPONENTS: {
			general: () => <div data-testid="general-section">general</div>,
			appearance: SlowSection,
			"helper-models": () => <div data-testid="helper-section">helper</div>,
		},
	};
});

import { SettingsPage } from "./SettingsPage";
import { clearSettingsRuntimeCaches } from "./ompMetaLoader";

Element.prototype.scrollTo ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

beforeEach(() => {
	clearSettingsRuntimeCaches();
	useUi.setState({
		centerView: "settings",
		settingsSection: null,
		settingsFocus: null,
		settingsRequest: 0,
	});
});

afterEach(() => {
	cleanup();
	clearSettingsRuntimeCaches();
});

describe("SettingsPage local Suspense & lazy search metadata", () => {
	it("suspends only inside the section pane so sidebar, search query, and focus stay intact", async () => {
		const outerFallbackRender = vi.fn();
		function OuterFallback() {
			outerFallbackRender();
			return <div data-testid="outer-fallback" />;
		}
		render(
			<Suspense fallback={<OuterFallback />}>
				<SettingsPage />
			</Suspense>,
		);

		expect(screen.getByTestId("general-section")).toBeTruthy();

		// Focus search input and verify it stays mounted and preserves input while a slow section loads.
		const searchInput = screen.getByRole("textbox", { name: "搜索" }) as HTMLInputElement;
		fireEvent.focus(searchInput);
		fireEvent.change(searchInput, { target: { value: "外观" } });

		// Wait for the query jump to switch to the slow lazy `appearance` section and show the local fallback.
		expect(await screen.findByText("加载中…")).toBeTruthy();

		// Outer Suspense must NOT trigger; search input and its query must stay intact.
		expect(screen.queryByTestId("outer-fallback")).toBeNull();
		expect(outerFallbackRender).not.toHaveBeenCalled();
		expect(searchInput.isConnected).toBe(true);
		expect(searchInput.value).toBe("外观");

		// Resolve the slow lazy chunk and verify the section mounts seamlessly.
		deferred.resolveSlow?.();
		expect(await screen.findByTestId("slow-section")).toBeTruthy();
		expect(screen.queryByTestId("general-section")).toBeNull();
		expect(searchInput.value).toBe("外观");
	});

	it("lazily loads ompConfigMeta on search and surfaces curated OMP matches", async () => {
		render(<SettingsPage />);

		const searchInput = screen.getByRole("textbox", { name: "搜索" });
		fireEvent.focus(searchInput);
		// Search by curated English TUI label from ompConfigMeta (`Advisor Continue Severity`)
		fireEvent.change(searchInput, { target: { value: "Advisor Continue Severity" } });

		await waitFor(() => {
			expect(document.querySelector('[data-nav-id="helper-models"]')).toBeTruthy();
		});
	});
});
