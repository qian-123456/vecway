import SwiftUI

@MainActor
struct LidConnectionView: View {
    @Environment(\.dismiss) private var dismiss
    @StateObject private var model: LidConnectionModel
    @State private var confirmation: Confirmation?
    private let reconnect: @MainActor () async -> Bool

    private enum Confirmation: String, Identifiable {
        case startDrill = "开始 5 分钟合盖连接测试？"
        case drillHotspot = "现在切到热点？"
        case stop = "结束合盖运行？"

        var id: Self { self }

        var detail: String {
            switch self {
            case .startDrill:
                return "Mac 会试跑 5 分钟。你可以中途停止；切热点前会再问你。"
            case .drillHotspot:
                return "先打开备用热点并把 iPhone 留在 Mac 附近。Mac 换网时，Vecway 可能暂时断开。"
            case .stop:
                return "Mac 将恢复正常睡眠和原来的设置。若盖子仍合着，Mac 可能随即睡眠。"
            }
        }

        var actionTitle: String {
            switch self {
            case .startDrill: return "开始测试"
            case .drillHotspot: return "切到热点"
            case .stop: return "结束运行"
            }
        }
    }

    init(device: StoredCredentials, currentCredentials: @escaping () -> StoredCredentials?, reconnect: @escaping @MainActor () async -> Bool) {
        self.reconnect = reconnect
        _model = StateObject(wrappedValue: LidConnectionModel(device: device, currentCredentials: currentCredentials))
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    overview
                    if let busy = model.busy {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text(busy)
                                .foregroundStyle(.secondary)
                        }
                        .font(.subheadline)
                        .accessibilityElement(children: .combine)
                    } else if let message = model.message {
                        Text(message)
                            .font(.subheadline)
                    }
                    if model.showReconnect {
                        action("重连对话", icon: "arrow.clockwise") { await model.reconnect(using: reconnect) }
                    }
                }

                if let step = model.step { drillSection(step) }

                Section {
                    ForEach(LidConnectionModel.Route.allCases) { route in
                        testRow(route)
                    }
                    action("检查 Mac 的网络", icon: "network") { await model.checkNetwork() }
                } header: {
                    Text("测试连接")
                } footer: {
                    Text("两条连接独立测试，不会自动改用另一条。蓝牙需在 Mac 附近使用。")
                }

                if model.step == nil {
                    recoveryActions
                    Section {
                        Button {
                            confirmation = .startDrill
                        } label: {
                            Label("开始 5 分钟测试", systemImage: "play.circle")
                        }
                        .disabled(model.busy != nil || !model.hasLAN)
                    } header: {
                        Text("合盖连接测试")
                    } footer: {
                        if !model.hasLAN {
                            Text("测试需要先建立局域网连接。蓝牙救援仍可单独使用。")
                        } else if let passed = model.passed {
                            Text("上次通过：\(passed.formatted(.dateTime.year().month().day().hour().minute().second()))")
                        } else {
                            Text("先在 Mac 授权合盖运行并设置备用热点。测试结束或到时后，Mac 会尝试恢复原 Wi-Fi。")
                        }
                    }
                }
            }
            .navigationTitle("Mac 连接")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                        .disabled(model.busy != nil)
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        Task { await model.refresh() }
                    } label: {
                        Label("刷新状态", systemImage: "arrow.clockwise")
                    }
                    .disabled(model.busy != nil)
                }
            }
            .refreshable { await model.refresh() }
            .alert(item: $confirmation) { item in
                Alert(
                    title: Text(item.rawValue),
                    message: Text(item.detail),
                    primaryButton: item == .stop
                        ? .destructive(Text(item.actionTitle)) { confirm(item) }
                        : .default(Text(item.actionTitle)) { confirm(item) },
                    secondaryButton: .cancel(Text("取消"))
                )
            }
        }
        .interactiveDismissDisabled(model.busy != nil)
    }

    private var overview: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label {
                Text(statusTitle).font(.title3.weight(.semibold))
            } icon: {
                Image(systemName: "laptopcomputer")
                    .foregroundStyle(Color.accentColor)
                    .accessibilityHidden(true)
            }
            if let status = model.status, let updatedAt = model.updatedAt {
                Label(status.ssid.isEmpty ? "未读取到 Wi-Fi" : status.ssid, systemImage: "wifi")
                Text(status.closed ? "盖子已合上" : "盖子已打开")
                Text(status.online.map { $0 ? "Mac 外网已通" : "Mac 无外网" } ?? "Mac 外网未检查")
                    .foregroundStyle(.secondary)
                if let battery = status.battery {
                    Text("电量 \(battery)%")
                }
                if !status.note.isEmpty { Text(status.note).foregroundStyle(.secondary) }
                if !status.networkNote.isEmpty { Text(status.networkNote).foregroundStyle(.secondary) }
                Text("状态更新于 \(updatedAt.formatted(date: .omitted, time: .shortened))")
                    .foregroundStyle(.secondary)
            } else {
                Text("即使 Vecway 断开，也能在这里用蓝牙联系附近的 Mac。")
                    .foregroundStyle(.secondary)
            }
        }
        .font(.subheadline)
        .padding(.vertical, 6)
    }

    private var statusTitle: String {
        guard let status = model.status else { return "已配对的 Mac" }
        if status.drill { return "正在测试" }
        if status.active { return "合盖运行中" }
        return "未开启合盖运行"
    }

    private func testRow(_ route: LidConnectionModel.Route) -> some View {
        Button {
            Task { await model.test(route) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: route.icon)
                    .foregroundStyle(Color.accentColor)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(route.title)
                        .foregroundStyle(.primary)
                    Group {
                        switch model.receipts[route] {
                        case .passed(let date):
                            Text("已收到回执 · \(date.formatted(date: .omitted, time: .shortened))")
                        case .failed(let reason):
                            Text("未收到回执：\(reason)")
                        case nil:
                            Text(route == .lan && !model.hasLAN ? "未配置局域网地址" : "尚未测试")
                        }
                    }
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Text("测试")
                    .font(.subheadline.weight(.medium))
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .accessibilityElement(children: .combine)
        .disabled(model.busy != nil || (route == .lan && !model.hasLAN))
    }

    private var recoveryActions: some View {
        Section {
            Button {
                Task { await model.changeNetwork(toHotspot: true) }
            } label: {
                Label("用蓝牙连接热点", systemImage: "personalhotspot")
            }
            Button {
                Task { await model.changeNetwork(toHotspot: false) }
            } label: {
                Label("恢复首选 Wi-Fi", systemImage: "wifi.arrow.circlepath")
            }
            Button(role: .destructive) {
                if let status = model.status, status.active && !status.drill {
                    confirmation = .stop
                } else {
                    Task { await model.stop() }
                }
            } label: {
                Label("远程结束合盖运行", systemImage: "stop.circle")
            }
        } header: {
            Text("断联时")
        } footer: {
            Text("切换 Wi-Fi 可能暂时断开对话。等 Mac 换网后，可在上方重连。")
        }
        .disabled(model.busy != nil)
    }

    private func drillSection(_ step: LidConnectionModel.Step) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 5) {
                Text(stepTitle(step)).font(.headline)
                Text(stepDetail(step)).font(.subheadline).foregroundStyle(.secondary)
            }
            .padding(.vertical, 5)

            switch step {
            case .close:
                action("验证合盖运行", icon: "waveform.path") { await model.verifyClosed() }
            case .switchNetwork:
                Button {
                    confirmation = .drillHotspot
                } label: {
                    Label("用蓝牙切到热点", systemImage: "personalhotspot")
                }
                .disabled(model.busy != nil)
            case .confirmHotspot(let ticks):
                action("查看热点回执", icon: "antenna.radiowaves.left.and.right") { await model.verifyHotspot(after: ticks) }
            case .open:
                action("确认开盖并恢复", icon: "arrow.uturn.backward") { await model.verifyOpened() }
            case .reconnect(let verified):
                action("验证局域网重连", icon: "wifi") { await model.verifyReconnection(verified: verified) }
                action("重试恢复", icon: "arrow.uturn.backward") { await model.retryRecovery() }
            case .recover:
                action("检查并恢复", icon: "arrow.uturn.backward") { await model.abortDrill() }
            }

            switch step {
            case .recover, .reconnect: EmptyView()
            default:
                Button("中止测试并恢复", role: .destructive) {
                    Task { await model.abortDrill() }
                }
                .disabled(model.busy != nil)
            }
        } header: {
            Text("合盖连接测试")
        } footer: {
            if let deadline = model.deadline {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    let seconds = max(0, Int(deadline.timeIntervalSince(context.date).rounded(.up)))
                    Text(seconds > 0
                        ? "剩余 \(seconds / 60):\(String(format: "%02d", seconds % 60)) · 到时自动尝试恢复"
                        : "5 分钟已到。请确认 Wi-Fi 和 Mac 已恢复。")
                        .monospacedDigit()
                }
            }
        }
    }

    private func stepTitle(_ step: LidConnectionModel.Step) -> String {
        switch step {
        case .close: return "1 / 4 · 合上 Mac"
        case .switchNetwork, .confirmHotspot: return "2 / 4 · 验证蓝牙救援"
        case .open: return "3 / 4 · 打开 Mac"
        case .reconnect(let verified): return verified ? "4 / 4 · 重新连接局域网" : "确认已恢复"
        case .recover: return "上次测试还未确认恢复"
        }
    }

    private func stepDetail(_ step: LidConnectionModel.Step) -> String {
        switch step {
        case .close:
            return "合上盖子后点击验证。iPhone 会通过蓝牙读取两次状态，确认后台没有停。"
        case .switchNetwork:
            return "合盖时后台仍在运行。保持合盖，打开「\(model.hotspotName)」，再用蓝牙让 Mac 切过去。"
        case .confirmHotspot:
            return "保持 Mac 合盖和热点开启。等 Mac 连上「\(model.hotspotName)」后，再查看蓝牙回执。"
        case .open:
            return "蓝牙已确认 Mac 合盖时连上了热点。现在打开盖子，确认测试已结束或让 Mac 恢复原 Wi-Fi。"
        case .reconnect:
            return "让 iPhone 和 Mac 都回到「\(model.originalNetwork)」，再验证局域网。如果 Mac 提示恢复未完成，请先重试恢复。"
        case .recover:
            return "打开 Mac 盖子，保持 iPhone 就近，先确认测试是否结束，再回到「\(model.originalNetwork)」。"
        }
    }

    private func action(_ title: String, icon: String, run: @escaping @MainActor () async -> Void) -> some View {
        Button {
            Task { await run() }
        } label: {
            Label(title, systemImage: icon)
        }
        .disabled(model.busy != nil)
    }

    private func confirm(_ item: Confirmation) {
        Task {
            switch item {
            case .startDrill: await model.startDrill()
            case .drillHotspot: await model.switchDrillNetwork()
            case .stop: await model.stop()
            }
        }
    }
}
