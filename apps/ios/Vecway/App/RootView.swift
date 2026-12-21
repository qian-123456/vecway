import SwiftUI

/// Root container rendering the full-bleed bundled `AppWebView`,
/// overlaid with the full-screen `PinMismatchView` hard blocker whenever a certificate mismatch occurs,
/// and presenting the native `QRScannerView` pairing sheet on demand or via `vecway://pair` deep links.
@MainActor
struct RootView: View {
    @ObservedObject var controller: AppController

    var body: some View {
        ZStack {
            AppWebView(controller: controller)
                .ignoresSafeArea(.container, edges: controller.showsOfflineMacConnection ? .bottom : .all)
                .safeAreaInset(edge: .top, spacing: 0) {
                    if controller.showsOfflineMacConnection {
                        Button {
                            _ = controller.openMacConnection()
                        } label: {
                            HStack(spacing: 8) {
                                Label("蓝牙救援", systemImage: "laptopcomputer")
                                    .font(.subheadline.weight(.semibold))
                                Spacer()
                                Text("Mac 已断联")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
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
            get: { controller.macConnectionDevice != nil },
            set: { if !$0 { controller.macConnectionDevice = nil } }
        )) {
            if let device = controller.macConnectionDevice {
                LidConnectionView(device: device, currentCredentials: controller.currentMacConnectionCredentials) {
                    let status = await controller.endpointManager.reprobeConnection()
                    guard status.activeChannel != nil, status.pinMismatch == nil else { return false }
                    controller.bridgeRouter.notifyForegroundResync()
                    return true
                }
            }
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
}
