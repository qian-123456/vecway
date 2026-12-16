// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as apiModule from "../../../core/api";
import { SettingsFallbacksPage } from "./FallbacksPage";

afterEach(() => { cleanup();vi.restoreAllMocks(); });
it("reorders a fallback chain locally, restores it, then confirms persistence in the visible order", async () => {
 const api=vi.spyOn(apiModule,"api").mockImplementation(async (_method,path)=>path==="/left/fallbacks"?{global:{default:["fixture/first","fixture/second"], "another/*":["fixture/keep"]},project:null,roles:[]}:path==="/left/roles"?{models:[]}:{omp:{}});
 render(<SettingsFallbacksPage route={{name:"settingsFallbacks",path:"/settings/fallbacks",params:{},query:{}}}/>);
 await screen.findByText("fixture/first");
 const defaultRow = within(screen.getByRole("heading", { name: /主力模型/ }).closest("section")!);
 fireEvent.click(defaultRow.getAllByRole("button",{name:"下移"})[0]);
 expect(screen.getByText("fixture/second").compareDocumentPosition(screen.getByText("fixture/first"))&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
 expect(api.mock.calls.filter(([method])=>method==="POST")).toHaveLength(0);
 fireEvent.click(screen.getByRole("button",{name:"还原"}));
 expect(screen.getByText("fixture/first").compareDocumentPosition(screen.getByText("fixture/second"))&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
 fireEvent.click(defaultRow.getAllByRole("button",{name:"下移"})[0]);fireEvent.click(screen.getByRole("button",{name:"保存"}));
 await act(async()=>fireEvent.click(screen.getByRole("button",{name:"确认保存"})));
 expect(api).toHaveBeenCalledWith("POST","/left/fallbacks/set",{cwd:null,changes:{default:["fixture/second","fixture/first"]}});
});

it("adds a model from a spaced provider and reads the saved chain back in order", async () => {
	const provider = "聪明 AI-散户";
	const id = "gpt-6.3-astra";
	const first = "fixture/first";
	let global = { default: [first] };
	vi.spyOn(apiModule, "api").mockImplementation(async (method, path, body) => {
		if (method === "POST" && path === "/left/fallbacks/set") {
			const patch = body as { changes: typeof global };
			global = patch.changes;
			return { ok: true };
		}
		if (path === "/left/fallbacks") return { global, project: null, roles: [] };
		if (path === "/left/roles") return { models: [{ provider, id }] };
		return { omp: {} };
	});
	const route = { name: "settingsFallbacks", path: "/settings/fallbacks", params: {}, query: {} } as const;
	const view = render(<SettingsFallbacksPage route={route} />);
	await screen.findByText(first);
	const chain = within(screen.getByRole("heading", { name: /主力模型/ }).closest("section")!);
	fireEvent.click(chain.getByRole("button", { name: "添加备用模型" }));
	fireEvent.click(await screen.findByRole("option", { name: id }));
	fireEvent.click(screen.getByRole("button", { name: "添加" }));
	fireEvent.click(screen.getByRole("button", { name: "保存" }));
	await act(async () => fireEvent.click(screen.getByRole("button", { name: "确认保存" })));
	view.unmount();

	render(<SettingsFallbacksPage route={route} />);
	const second = await screen.findByText(`${provider}/${id}`);
	expect(screen.getByText(first).compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("keeps project no-fallback distinct from deleting the override and inheriting global models", async () => {
	const cwd = "/fixture/project";
	const global = { backend: ["fixture/global-astra"], default: ["fixture/default"] };
	let project: Record<string, string[]> = {};
	const request = vi.spyOn(apiModule, "api").mockImplementation(async (method, path, body) => {
		if (method === "POST") {
			const patch = body as { changes: Record<string, string[] | null> };
			if (patch.changes.backend === null) project = {};
			else project = { backend: patch.changes.backend };
			return { ok: true };
		}
		if (path.startsWith("/left/fallbacks?")) return { global, project, roles: ["backend"] };
		return { models: [] };
	});
	render(<SettingsFallbacksPage route={{ name: "settingsFallbacks", path: "/settings/fallbacks", params: {}, query: { cwd } }} />);
	await screen.findByText("继承全局 backend");
	const backend = within(screen.getByRole("heading", { name: /backend/ }).closest("section")!);
	fireEvent.click(backend.getByRole("button", { name: "禁用备用模型" }));
	expect(backend.queryByText(/fixture\/global-astra/)).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "保存" }));
	await act(async () => fireEvent.click(screen.getByRole("button", { name: "确认保存" })));
	expect(request).toHaveBeenCalledWith("POST", "/left/fallbacks/set", { cwd, changes: { backend: [] } });
	expect(await backend.findByText("不回退")).toBeTruthy();

	fireEvent.click(backend.getByRole("button", { name: "恢复继承" }));
	await backend.findByText("继承全局 backend");
	fireEvent.click(screen.getByRole("button", { name: "保存" }));
	await act(async () => fireEvent.click(screen.getByRole("button", { name: "确认保存" })));
	expect(request).toHaveBeenCalledWith("POST", "/left/fallbacks/set", { cwd, changes: { backend: null } });
	await backend.findByText("继承全局 backend");
});
