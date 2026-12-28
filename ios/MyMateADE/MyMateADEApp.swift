// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import SwiftUI

@main @MainActor struct MyMateADEApp: App {
    @Environment(\.scenePhase) private var phase
    @State private var client = Client(store: Vault())
    var body: some Scene {
        WindowGroup {
            Workspace(client: client)
                .overlay {
                    if phase != .active {
                        ZStack {
                            Color(uiColor:.systemBackground).ignoresSafeArea()
                            Label("My Mate ADE", systemImage:"lock.shield.fill").font(.title2.bold())
                        }
                    }
                }
                .onChange(of:phase) { _, state in
                    if state == .background { client.foreground(false) }
                    if state == .active { client.foreground(true) }
                }
                .task {
                    while !Task.isCancelled {
                        await client.refresh()
                        do { try await Task.sleep(for:.milliseconds(1500)) } catch { break }
                    }
                }
        }
    }
}

@MainActor struct Workspace: View {
    @Bindable var client: Client
    @State private var link = ""
    @State private var preview: ADEHost?
    @State private var scan = false
    @State private var creating = false
    @State private var confirmDiscard = false
    @State private var forget: ADEHost?
    @State private var feedback = ""
    @State private var review: Review?
    @State private var returning = false
    @State private var filter = ""
    @State private var leaving = false

    private func importLink(_ raw: String) {
        guard client.device == nil, !client.connecting else {
            client.message = "请先返回电脑列表，再导入新的配对链接。"; return
        }
        link = ""
        do { preview = try ADEHost.invite(raw) }
        catch { client.message = ADEError.invite.localizedDescription }
    }
    private var title: String { client.selected?.title ?? client.device?.name ?? "我的电脑" }
    private func back() {
        feedback = ""
        if client.selected == nil { client.leave(); filter = "" }
        else { client.select(nil) }
    }
    var body: some View {
        NavigationStack {
            VStack(spacing:0) {
                if let message = client.message {
                    HStack(alignment:.top) {
                        Image(systemName:"info.circle")
                        Text(message).frame(maxWidth:.infinity, alignment:.leading)
                        if client.pending != nil {
                            Button("核对后清除") { confirmDiscard = true }.disabled(client.polling || client.working)
                        } else { Button("关闭") { client.message = nil } }
                    }.font(.footnote).padding().background(.orange.opacity(0.12))
                }
                if client.device == nil { pairing }
                else if let session = client.selected { thread(session).id(session.id) }
                else { conversations }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if client.device != nil {
                    ToolbarItem(placement:.topBarLeading) {
                        Button {
                            if !client.draft.isEmpty || !feedback.isEmpty { leaving = true } else { back() }
                        } label: { Label("返回",systemImage:"chevron.backward") }
                        .disabled(client.working || client.connecting)
                    }
                    ToolbarItem(placement:.topBarTrailing) {
                        Button { Task { await client.refresh(force:true) } } label: {
                            Image(systemName:client.online ? "arrow.clockwise" : "wifi.slash").accessibilityLabel("刷新或重连")
                        }.disabled(client.working || client.connecting)
                    }
                }
            }
        }
        .sheet(isPresented:$scan) {
            QRScanner { value in
                scan = false
                if let value { importLink(value) }
            }.ignoresSafeArea()
        }
        .sheet(isPresented:$creating) { NewTask(client:client) }
        .onChange(of:client.device?.id) { _, _ in
            creating = false
            review = nil
            feedback = ""
            filter = ""
            leaving = false
            confirmDiscard = false
        }
        .onOpenURL { importLink($0.absoluteString) }
        .alert("确认配对",isPresented:Binding(get:{preview != nil},set:{if !$0 {preview = nil}}),presenting:preview) { host in
            Button("取消",role:.cancel) {}
            Button("连接") { Task { await client.connect(to:host,enroll:true) } }
        } message: { host in
            Text("电脑名称和地址来自二维码，请核对来源。\n\(host.name)\n\(URL(string:host.endpoints[0])?.host ?? "")")
        }
        .alert("移除此电脑？",isPresented:Binding(get:{forget != nil},set:{if !$0 { forget = nil }}),presenting:forget) { host in
            Button("取消",role:.cancel) {}
            Button("移除",role:.destructive) { client.forget(host) }
        } message: { _ in Text("本机会清除配对凭据及待核对的请求编号。要撤销授权，请在电脑的设备列表中移除本机。") }
        .alert("清除未确认的请求？",isPresented:$confirmDiscard) {
            Button("取消",role:.cancel) {}
            Button("已核对会话，清除编号",role:.destructive) { client.dismissPending() }
        } message: { Text("清除不会撤回电脑上的操作。再次发送可能会重复执行。") }
        .alert("放弃当前草稿？",isPresented:$leaving) {
            Button("取消",role:.cancel) {}
            Button("放弃并返回",role:.destructive) { back() }
        }
        .alert(returning ? "退回修改？" : "批准并继续？",isPresented:Binding(get:{review != nil},set:{if !$0 {review = nil}}),presenting:review) { gate in
            Button("取消",role:.cancel) {}
            Button(returning ? "退回" : "批准") {
                let changes = returning ? feedback : nil
                Task {
                    await client.decide(gate,changes:changes)
                    if client.selected?.team?.reviewId != gate.node { feedback = "" }
                }
            }
        } message: { gate in
            Text("\(gate.title) · 版本 \(gate.revision)\n" + (returning ? feedback : "电脑将继续执行后续步骤。"))
        }
    }

    private var pairing: some View {
        List {
            if !client.hosts.isEmpty {
                Section("已配对") {
                    ForEach(client.hosts) { host in
                        Button { Task { await client.connect(to:host) } } label: {
                            Label(host.name,systemImage:"desktopcomputer").padding(.vertical,6)
                        }.swipeActions {
                            Button("移除",role:.destructive) { forget = host }
                        }
                    }
                }
            }
            Section {
                Button { scan = true } label: {
                    Label("扫描电脑上的二维码",systemImage:"qrcode.viewfinder")
                        .frame(maxWidth:.infinity).padding(.vertical,6)
                }.buttonStyle(.borderedProminent)
                SecureField("粘贴 mymate:// 配对链接",text:$link)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("核对配对信息") { importLink(link) }.disabled(link.isEmpty)
            } header: { Text("添加电脑") } footer: {
                Text("在电脑端打开手机连接，生成一次性二维码。配对凭据只保存在此设备的系统钥匙串中。")
            }
            if client.connecting { ProgressView("正在确认电脑身份…") }
        }.disabled(client.connecting)
    }

    private var conversations: some View {
        List {
            Section {
                Button { creating = true } label: { Label("新建任务",systemImage:"square.and.pencil") }
                    .disabled(!client.canAct || client.board == nil)
                TextField("搜索会话",text:$filter).autocorrectionDisabled()
            } footer: {
                Text(client.online ? "已加密连接 · 主机 \(client.board?.version ?? "…")" : "正在尝试恢复连接")
            }
            Section("最近会话") {
                ForEach((client.board?.sessions ?? []).filter {
                    $0.archived != true && (filter.isEmpty || $0.title.localizedCaseInsensitiveContains(filter))
                }) { row in
                    Button {
                        client.select(row)
                        Task { await client.refresh(force:true) }
                    } label: {
                        VStack(alignment:.leading,spacing:5) {
                            Text(row.title).foregroundStyle(.primary).font(.headline).lineLimit(2)
                            HStack {
                                Text(row.provider).foregroundStyle(.secondary)
                                Spacer()
                                Text(row.statusLabel).foregroundStyle(row.waiting ? Color.orange : Color.accentColor)
                            }.font(.caption)
                            if let text = row.observation, !text.isEmpty {
                                Text(text).font(.subheadline).lineLimit(2).foregroundStyle(.secondary)
                            }
                        }.padding(.vertical,4)
                    }.buttonStyle(.plain)
                }
            }
        }.refreshable { await client.refresh(force:true) }
    }
    private func thread(_ row: Conversation) -> some View {
        List {
            Section {
                Label(row.provider + " · " + row.statusLabel,systemImage:client.online ? "lock.shield" : "wifi.slash")
                    .font(.subheadline)
            }
            if let team = row.team {
                Section("第 \(team.round) 轮协作") {
                    ForEach(team.steps.filter { $0.round == team.round }) { node in
                        VStack(alignment:.leading,spacing:5) {
                            Text(node.title).font(.headline)
                            Text(node.status).font(.caption).foregroundStyle(.secondary)
                            if !node.result.isEmpty { Text(node.result).font(.callout).textSelection(.enabled) }
                        }.padding(.vertical,4)
                    }
                }
            }
            if let gate = Review(row) {
                Section("待审核 · " + gate.title) {
                    TextField("退回时请填写修改意见",text:$feedback,axis:.vertical).lineLimit(1...6)
                    Button("退回修改") { returning = true; review = gate }
                        .disabled(!client.canAct || feedback.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
                    Button("批准并继续") { returning = false; review = gate }.disabled(!client.canAct)
                }
            }
            Section("最近 12 轮") {
                ForEach(row.events ?? []) { item in
                    VStack(alignment:.leading,spacing:6) {
                        Text((item.kind == "user" ? "你" : item.kind == "assistant" ? row.provider : item.kind)
                             + (item.incomplete == true ? " · 输出中" : ""))
                            .font(.caption.bold()).foregroundStyle(.secondary)
                        Text(item.text).textSelection(.enabled)
                    }.padding(.vertical,3)
                }
            }
        }
        .refreshable { await client.refresh(force:true) }
        .safeAreaInset(edge:.bottom) {
            if row.team == nil && row.events != nil {
                HStack {
                    TextField(row.workspace_id == nil ? "继续对话" : "规划模式追问",text:$client.draft,axis:.vertical).lineLimit(1...6).textFieldStyle(.roundedBorder)
                        .disabled(client.working || client.pending != nil)
                    Button { let text = client.draft; Task { await client.send(text) } } label: {
                        Image(systemName:"arrow.up.circle.fill").font(.title).accessibilityLabel("发送")
                    }.disabled(!client.canAct || row.active || client.draft.isEmpty)
                }.padding().background(.regularMaterial)
            }
        }
    }
}

@MainActor private struct NewTask: View {
    @Bindable var client: Client
    @Environment(\.dismiss) private var dismiss
    @State private var agent = ""
    @State private var project = ""
    @State private var text = ""
    var body: some View {
        NavigationStack {
            Form {
                Picker("Agent", selection:$agent) {
                    Text("请选择").tag("")
                    ForEach(client.board?.agents.filter(\.available) ?? []) { Text($0.id).tag($0.id) }
                }
                Picker("项目", selection:$project) {
                    Text("不绑定项目").tag("")
                    ForEach(client.board?.workspaces ?? []) { Text($0.name).tag($0.id) }
                }
                Section(project.isEmpty ? "仅对话" : "规划模式") {
                    if agent == "antigravity" && !project.isEmpty { Text("Antigravity 规划模式不保证文件系统只读。").font(.footnote) }
                    TextField("描述你的任务",text:$text,axis:.vertical).lineLimit(4...12)
                    Button("发送任务") {
                        Task {
                            await client.send(text,agent:agent,project:project)
                            if client.selected != nil || client.pending != nil { dismiss() }
                        }
                    }.disabled(!client.canAct || text.isEmpty || agent.isEmpty)
                }
                if let message = client.message { Text(message).foregroundStyle(.secondary) }
            }.navigationTitle("新建任务").navigationBarTitleDisplayMode(.inline)
                .disabled(client.working)
                .interactiveDismissDisabled(client.working)
                .toolbar { Button("取消") { dismiss() }.disabled(client.working) }
        }
    }
}
