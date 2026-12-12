import SwiftUI

/// Root container rendering the full-bleed bundled `AppWebView`,
/// overlaid with the full-screen `PinMismatchView` hard blocker whenever a certificate mismatch occurs,
/// and presenting the native `QRScannerView` pairing sheet on demand or via `vecway://pair` deep links.
struct RootView: View {
    @ObservedObject var controller: AppController
    @State private var lidDevice: StoredCredentials?

    var body: some View {
        ZStack {
            AppWebView(controller: controller)
                .ignoresSafeArea(.container, edges: controller.status.paired && controller.status.pinMismatch == nil ? .bottom : .all)
                .safeAreaInset(edge: .top, spacing: 0) {
                    if controller.status.paired && controller.status.pinMismatch == nil {
                        Button {
                            Task { @MainActor in
                                lidDevice = await controller.endpointManager.currentCredentials()
                                if !controller.status.paired || controller.status.pinMismatch != nil {
                                    lidDevice = nil
                                }
                            }
                        } label: {
                            HStack(spacing: 8) {
                                Label("Mac 连接", systemImage: "laptopcomputer")
                                    .font(.subheadline.weight(.semibold))
                                Spacer()
                                Label(connectionSummary, systemImage: "circle.fill")
                                    .font(.footnote)
                                    .foregroundStyle(controller.status.activeChannel == nil ? Color.orange : Color.secondary)
                                Image(systemName: "chevron.right")
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 8)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .background(.regularMaterial)
                        .overlay(alignment: .bottom) { Divider() }
                    }
                }

            if let mismatch = controller.status.pinMismatch {
                PinMismatchView(
                    mismatch: mismatch,
                    onRescan: {
                        controller.openScannerManually()
                    },
                    onUnpair: {
                        controller.unpair()
                    }
                )
                .transition(.opacity)
                .zIndex(100)
            }
        }
        .background(Color(uiColor: controller.appearanceBackgroundColor).ignoresSafeArea())
        .preferredColorScheme(controller.preferredColorScheme)
        .ignoresSafeArea(.keyboard, edges: .bottom)
        .sheet(isPresented: Binding(
            get: { lidDevice != nil },
            set: { if !$0 { lidDevice = nil } }
        )) {
            if let lidDevice {
                LidConnectionView(device: lidDevice, currentCredentials: controller.endpointManager.currentCredentials) {
                    let status = await controller.endpointManager.reprobeConnection()
                    guard status.activeChannel != nil, status.pinMismatch == nil else { return false }
                    controller.bridgeRouter.notifyForegroundResync()
                    return true
                }
            }
        }
        .onChange(of: controller.status.paired) { paired in
            if !paired { lidDevice = nil }
        }
        .onChange(of: controller.status.pinMismatch != nil) { blocked in
            if blocked { lidDevice = nil }
        }
        .sheet(
            isPresented: $controller.isScannerPresented,
            onDismiss: {
                controller.handleScannerDismissed()
            }
        ) {
            QRScannerView(
                controller: controller,
                initialPayload: controller.pendingDeepLinkPayload,
                initialMode: controller.scannerInitialMode
            )
        }
        .alert(
            "配对链接无效",
            isPresented: Binding(
                get: { controller.deepLinkError != nil },
                set: { presented in
                    if !presented {
                        controller.deepLinkError = nil
                    }
                }
            )
        ) {
            Button("好", role: .cancel) {
                controller.deepLinkError = nil
            }
        } message: {
            Text(controller.deepLinkError ?? "")
        }
    }

    private var connectionSummary: String {
        switch controller.status.activeChannel {
        case .lanTls: return "局域网已通"
        case .ipv6Tls: return "IPv6 已通"
        case .tunnel: return "公网已通"
        case nil: return "已断联 · 蓝牙救援"
        }
    }
}
