import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	assertSafeSandboxSpec,
	buildTauriOverrideConfig,
	parseCliArgs,
	resolveSandboxSpec,
	sanitizeSlug,
} from "./test-bundle.mjs";

test("sanitizes slugs and derives a distinct test bundle identity", () => {
	assert.equal(sanitizeSlug("Permissions_UI!"), "permissions-ui");
	assert.throws(() => sanitizeSlug("!!!"));

	const fakeHome = "/Users/tester";
	const def = resolveSandboxSpec("acceptance", { homeDir: fakeHome });
	assert.equal(def.productName, "Vecway Acceptance");
	assert.equal(def.identifier, "ai.omp.workspace.acceptance.acceptance");
	assert.equal(
		def.appPath,
		"/Users/tester/Library/Caches/vecway-acceptance/acceptance/Vecway Acceptance.app",
	);
	assert.equal(
		def.dataDir,
		"/Users/tester/Library/Caches/vecway-acceptance/acceptance/data",
	);
	assert.equal(def.agentDir, path.join(def.dataDir, "omp", "agent"));
	assert.equal(
		def.screenshotsDir,
		"/Users/tester/Library/Caches/vecway-acceptance/acceptance/screenshots",
	);

	const custom = resolveSandboxSpec("permissions");
	assert.equal(custom.productName, "Vecway Test permissions");
	assert.equal(custom.identifier, "ai.omp.workspace.acceptance.permissions");
});

test("rejects production identifier, product name, /Applications, or ~/.vecway", () => {
	const safe = resolveSandboxSpec("perm");
	assert.throws(() =>
		assertSafeSandboxSpec({ ...safe, identifier: "ai.omp.workspace" }),
	);
	assert.throws(() =>
		assertSafeSandboxSpec({ ...safe, identifier: "com.example.other" }),
	);
	assert.throws(() =>
		assertSafeSandboxSpec({ ...safe, productName: "Vecway" }),
	);
	assert.throws(() =>
		assertSafeSandboxSpec({
			...safe,
			appPath: "/Applications/Vecway Test perm.app",
		}),
	);
	assert.throws(() =>
		assertSafeSandboxSpec(
			{ ...safe, dataDir: path.join(os.homedir(), ".vecway") },
			os.homedir(),
		),
	);
	assert.throws(() =>
		assertSafeSandboxSpec({ ...safe, agentDir: path.join(os.homedir(), ".omp", "agent") }),
	);
	assert.throws(() =>
		assertSafeSandboxSpec({ ...safe, agentDir: resolveSandboxSpec("other").agentDir }),
	);
});

test("builds a minimal Tauri override config without clobbering app.windows", () => {
	const spec = resolveSandboxSpec("perm");
	const cfg = buildTauriOverrideConfig(spec);
	assert.deepEqual(cfg, {
		productName: "Vecway Test perm",
		identifier: "ai.omp.workspace.acceptance.perm",
		bundle: { createUpdaterArtifacts: false },
	});
	assert.equal("app" in cfg, false);
});

test("parses CLI flags and positional slug", () => {
	assert.deepEqual(
		parseCliArgs(["permissions", "--clean", "--keep-screenshots"]),
		{
			slug: "permissions",
			release: false,
			noBuild: false,
			noLaunch: false,
			clean: true,
			keepScreenshots: true,
			status: false,
			dryRun: false,
			help: false,
		},
	);
});
