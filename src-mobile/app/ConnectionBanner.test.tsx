// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { ConnectionBanner } from "./ConnectionBanner";
import {
	bytesToBase64,
	EMPTY_NATIVE_STATUS,
	notifyNativeConnectionStatus,
	type NativeBridge,
	type NativeEndpointStatus,
	type NativeHttpResponse,
} from "../core/nativeBridge";
import { stopEvents } from "../core/sse";
import { useConnection } from "../core/stores/connection";

const utf8 = new TextEncoder();

function jsonResponse(body: unknown, status = 200): NativeHttpResponse {
	return {
		status,
		headers: { "content-type": "application/json" },
		bodyBase64: bytesToBase64(utf8.encode(JSON.stringify(body))),
	};
}

function makeNativeBridge(overrides: Partial<NativeBridge> = {}): NativeBridge {
	return {
		platform: "ios",
		appVersion: "0.2.0",
		httpRequest: vi.fn(async () => jsonResponse([])),
		openSse: vi.fn(() => vi.fn()),
		getConnectionStatus: vi.fn(
			async (): Promise<NativeEndpointStatus> => ({
				paired: false,
				activeChannel: null,
				activeUrl: null,
				certSha256: null,
				candidates: {},
			}),
		),
		openPairScanner: vi.fn(async () => ({
			ok: true,
			status: {
				paired: true,
				activeChannel: "lan_tls" as const,
				activeUrl: "https://192.168.1.10:7790",
				certSha256: "AA:BB",
				candidates: { lanTls: "https://192.168.1.10:7790" },
			},
		})),
		updateEndpoints: vi.fn(async () => ({
			paired: true,
			activeChannel: "lan_tls" as const,
			activeUrl: "https://192.168.1.10:7790",
			certSha256: "AA:BB",
			candidates: {},
		})),
		reprobeConnection: vi.fn(async () => ({
			paired: true,
			activeChannel: "lan_tls" as const,
			activeUrl: "https://192.168.1.10:7790",
			certSha256: "AA:BB",
			candidates: {},
		})),
		unpair: vi.fn(async () => {}),
		...overrides,
	};
}

beforeEach(() => {
	delete window.__VECWAY_NATIVE__;
	useConnection.setState({ phase: "open", error: null });
	vi.stubGlobal(
		"matchMedia",
		vi.fn(() => ({
			matches: false,
			media: "(prefers-color-scheme: dark)",
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		})),
	);
});

afterEach(() => {
	stopEvents();
	cleanup();
	delete window.__VECWAY_NATIVE__;
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("ConnectionBanner", () => {
	it("invokes bridge.openPairScanner() directly in native mode and recovers on ok", async () => {
		const bridge = makeNativeBridge();
		window.__VECWAY_NATIVE__ = bridge;
		useConnection.setState({ phase: "unauthorized", error: "revoked" });

		render(<ConnectionBanner />);
		fireEvent.click(screen.getByRole("button", { name: "重新配对" }));

		await waitFor(() => expect(bridge.openPairScanner).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(useConnection.getState().phase).not.toBe("unauthorized"));
		expect(screen.queryByText(/点击「生成二维码」/)).toBeNull();
	});

	it("keeps the manual re-pair guide sheet on web", () => {
		useConnection.setState({ phase: "unauthorized", error: "revoked" });
		render(<ConnectionBanner />);
		fireEvent.click(screen.getByRole("button", { name: "重新配对" }));
		expect(screen.getByText(/设置 → 手机访问/)).toBeDefined();
		expect(screen.getByText(/点击「生成二维码」/)).toBeDefined();
	});

	it("shows stable offline title with expandable full error detail", () => {
		useConnection.setState({ phase: "closed", error: "TLS handshake failed on 192.168.1.10:7790: unexpected EOF" });
		render(<ConnectionBanner />);
		expect(screen.getByText("连接已断开")).toBeDefined();
		expect(screen.queryByText(/unexpected EOF/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "详情" }));
		expect(screen.getByText("TLS handshake failed on 192.168.1.10:7790: unexpected EOF")).toBeDefined();
	});
});

describe("App native onboarding & security states", () => {
	it("shows unpaired onboarding without firing API requests and enters workspace after scanner succeeds", async () => {
		const bridge = makeNativeBridge();
		window.__VECWAY_NATIVE__ = bridge;

		render(
			<App
				nativeStatus={{
					paired: false,
					activeChannel: null,
					activeUrl: null,
					certSha256: null,
					candidates: {},
				}}
			/>,
		);

		expect(screen.getByText("连接 Vecway 桌面端")).toBeDefined();
		expect(bridge.httpRequest).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole("button", { name: "扫码配对" }));
		await waitFor(() => expect(bridge.openPairScanner).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(screen.queryByText("连接 Vecway 桌面端")).toBeNull());
		const notice = screen.getByLabelText("配对成功");
		expect(notice.textContent).toContain("目前只配置了局域网");
		expect(notice.textContent).not.toMatch(/192\.168|7790|AA:BB/);
		expect(bridge.reprobeConnection).not.toHaveBeenCalled();
		expect(bridge.httpRequest).not.toHaveBeenCalledWith(expect.objectContaining({ path: "/api/device" }), expect.anything());
		fireEvent.click(within(notice).getByRole("button", { name: "关闭" }));
		act(() => notifyNativeConnectionStatus({ ...EMPTY_NATIVE_STATUS, paired: true, activeChannel: "tunnel" }));
		expect(screen.queryByLabelText("配对成功")).toBeNull();
	});

	it("does not announce a cached pairing or an ordinary network change as a new pairing", () => {
		window.__VECWAY_NATIVE__ = makeNativeBridge();
		render(<App nativeStatus={{ ...EMPTY_NATIVE_STATUS, paired: true, activeChannel: "lan_tls" }} />);
		act(() => notifyNativeConnectionStatus({ ...EMPTY_NATIVE_STATUS, paired: true, activeChannel: "ipv6_tls" }));
		expect(screen.queryByLabelText("配对成功")).toBeNull();
	});

	it("announces a fresh pairing after revocation even when the native shell had stored a device", async () => {
		window.__VECWAY_NATIVE__ = makeNativeBridge();
		useConnection.setState({ phase: "unauthorized", error: "revoked" });
		render(<App nativeStatus={{ ...EMPTY_NATIVE_STATUS, paired: true }} />);
		fireEvent.click(screen.getByRole("button", { name: "重新配对" }));
		expect((await screen.findByLabelText("配对成功")).textContent).toContain("目前只配置了局域网");
		expect(screen.queryByText("配对已失效")).toBeNull();
	});

	it("ignores a late check when the phone has since been unpaired", async () => {
		let resolve!: (next: NativeEndpointStatus) => void;
		window.__VECWAY_NATIVE__ = makeNativeBridge({
			reprobeConnection: vi.fn(() => new Promise<NativeEndpointStatus>((done) => { resolve = done; })),
		});
		render(<App nativeStatus={EMPTY_NATIVE_STATUS} />);
		const paired: NativeEndpointStatus = { ...EMPTY_NATIVE_STATUS, paired: true, activeChannel: "tunnel" };
		act(() => notifyNativeConnectionStatus(paired));
		fireEvent.click(screen.getByRole("button", { name: "检查连接" }));
		act(() => notifyNativeConnectionStatus(EMPTY_NATIVE_STATUS));
		await act(async () => resolve(paired));
		expect(screen.getByText("连接 Vecway 桌面端")).toBeDefined();
		expect(screen.queryByLabelText("配对成功")).toBeNull();
	});

	it("distinguishes a saved remote address from the route reached by an explicit check", async () => {
		const remote: NativeEndpointStatus = {
			...EMPTY_NATIVE_STATUS, paired: true, activeChannel: "ipv6_tls",
			candidates: { ipv6: "https://example.test:8899" },
		};
		let resolve!: (next: NativeEndpointStatus) => void;
		const bridge = makeNativeBridge({
			platform: "android",
			reprobeConnection: vi.fn(() => new Promise<NativeEndpointStatus>((done) => { resolve = done; })),
			switchChannel: vi.fn(),
		});
		window.__VECWAY_NATIVE__ = bridge;
		render(<App nativeStatus={EMPTY_NATIVE_STATUS} />);
		// Native incoming link: the pairing can finish without a React scanner click.
		act(() => notifyNativeConnectionStatus({ ...remote, activeChannel: "lan_tls" }));
		const notice = screen.getByLabelText("配对成功");
		expect(notice.textContent).toContain("局域网直连");
		expect(notice.textContent).toContain("已保存远程地址");
		expect(notice.textContent).not.toContain("example.test");
		expect(bridge.reprobeConnection).not.toHaveBeenCalled();
		const check = within(notice).getByRole("button", { name: "检查连接" });
		fireEvent.click(check);
		fireEvent.click(check);
		expect(check.getAttribute("aria-busy")).toBe("true");
		expect(bridge.reprobeConnection).toHaveBeenCalledTimes(1);
		await act(async () => resolve(remote));
		expect(notice.textContent).toContain("IPv6 直连");
		expect(screen.getByText(/本次.*IPv6 直连.*仅代表检查时的网络/)).toBeDefined();
		expect(bridge.switchChannel).not.toHaveBeenCalled();
		expect(bridge.updateEndpoints).not.toHaveBeenCalled();
	});

	it("shows a failed check without forcing a new pairing and hard-blocks a mismatch on retry", async () => {
		const offline: NativeEndpointStatus = { ...EMPTY_NATIVE_STATUS, paired: true, candidates: { tunnel: "https://example.test" } };
		const bridge = makeNativeBridge({
			reprobeConnection: vi.fn()
				.mockResolvedValueOnce(offline)
				.mockResolvedValueOnce({ ...offline, pinMismatch: { channel: "lan_tls", host: "home", expectedSha256: "A", actualSha256: "B" } }),
		});
		window.__VECWAY_NATIVE__ = bridge;
		render(<App nativeStatus={EMPTY_NATIVE_STATUS} />);
		fireEvent.click(screen.getByRole("button", { name: "用域名连接" }));
		const notice = await screen.findByLabelText("配对成功");
		const check = within(notice).getByRole("button", { name: "检查连接" });
		fireEvent.click(check);
		await screen.findByText(/本次检查未能连上电脑/);
		expect(notice.textContent).toContain("暂未连接");
		expect(bridge.openPairScanner).toHaveBeenCalledTimes(1);
		fireEvent.click(check);
		await screen.findByText("证书指纹不匹配，已阻止连接");
		expect(screen.queryByLabelText("配对成功")).toBeNull();
	});

	it("only offers the scanner and full-link fallback on Android", () => {
		const bridge = makeNativeBridge({ platform: "android", openPairScanner: vi.fn(() => new Promise<{ ok: boolean }>(() => {})) });
		window.__VECWAY_NATIVE__ = bridge;
		render(<App nativeStatus={EMPTY_NATIVE_STATUS} />);
		expect(screen.queryByRole("button", { name: "用域名连接" })).toBeNull();
		expect(screen.getByText(/粘贴完整配对链接/)).toBeDefined();
		const scan = screen.getByRole("button", { name: "扫码配对" });
		fireEvent.click(scan);
		expect(bridge.openPairScanner).toHaveBeenCalledWith({ mode: "scan" });
		expect(scan.getAttribute("aria-busy")).toBe("true");
	});

	it("shows progress on the chosen iOS domain action and prevents a duplicate scan", () => {
		const bridge = makeNativeBridge({ openPairScanner: vi.fn(() => new Promise<{ ok: boolean }>(() => {})) });
		window.__VECWAY_NATIVE__ = bridge;
		render(<App nativeStatus={EMPTY_NATIVE_STATUS} />);
		const scan = screen.getByRole("button", { name: "扫码配对" });
		const domain = screen.getByRole("button", { name: "用域名连接" });
		fireEvent.click(domain);
		fireEvent.click(scan);
		expect(bridge.openPairScanner).toHaveBeenCalledTimes(1);
		expect(bridge.openPairScanner).toHaveBeenCalledWith({ mode: "domain" });
		expect(domain.getAttribute("aria-busy")).toBe("true");
		expect(scan.hasAttribute("disabled")).toBe(true);
		expect(scan.hasAttribute("aria-busy")).toBe(false);
	});

	it("hard-blocks on certificate pin mismatch with no ignore/continue option", () => {
		const bridge = makeNativeBridge();
		window.__VECWAY_NATIVE__ = bridge;

		render(
			<App
				nativeStatus={{
					paired: true,
					activeChannel: "lan_tls",
					activeUrl: "https://192.168.1.10:7790",
					certSha256: "AA:AA",
					candidates: { lanTls: "https://192.168.1.10:7790" },
					pinMismatch: {
						expectedSha256: "AA:AA:AA:AA",
						actualSha256: "BB:BB:BB:BB",
						host: "192.168.1.10",
						channel: "lan_tls",
					},
				}}
			/>,
		);

		expect(screen.getByText("证书指纹不匹配，已阻止连接")).toBeDefined();
		expect(screen.getByText("AA:AA:AA:AA")).toBeDefined();
		expect(screen.getByText("BB:BB:BB:BB")).toBeDefined();
		expect(screen.queryByText(/忽略|继续/)).toBeNull();
		expect(bridge.httpRequest).not.toHaveBeenCalled();
	});
});
