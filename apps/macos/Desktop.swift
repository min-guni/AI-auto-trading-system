import SwiftUI

private let applicationName = "뉴스 모의매매"

private struct DesktopPaths {
    let project: URL
    let environment: [String: String]
    let feeds: FeedFile

    init(project: URL) {
        self.project = project
        var environment = ProcessInfo.processInfo.environment
        let directories = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        environment["PATH"] = [environment["PATH"], directories].compactMap { $0 }.joined(separator: ":")
        if let config = environment["NEWS_CONFIG"], !config.isEmpty {
            let url = URL(fileURLWithPath: config).standardizedFileURL
            environment["NEWS_CONFIG"] = url.path
            feeds = FeedFile(base: url, editable: url)
        } else {
            let file = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Application Support/news-paper-trading/feeds.json")
            feeds = FeedFile(base: project.appendingPathComponent("config/news.json"), editable: file)
        }
        for key in ["NEWS_DB", "PAPER_ACCOUNT"] {
            if let path = environment[key], !path.isEmpty, path != ":memory:" {
                environment[key] = URL(fileURLWithPath: path).standardizedFileURL.path
            }
        }
        self.environment = environment
    }
}

private enum TaskSlot: CaseIterable {
    case news, trade, lookup
}

@MainActor
private final class JobRunner: ObservableObject {
    private struct Job {
        let id: UUID
        let process: Process
        var pending = Data()
        var reachedEOF = false
        var status: Int32?
        var stopping = false
    }

    @Published private(set) var active: Set<TaskSlot> = []
    @Published private(set) var stopping: Set<TaskSlot> = []
    @Published private(set) var output = ""
    private let paths: DesktopPaths
    private var jobs: [TaskSlot: Job] = [:]

    init(paths: DesktopPaths) { self.paths = paths }

    func start(_ slot: TaskSlot, title: String, script: String, arguments: [String]) {
        guard jobs[slot] == nil else { return }
        let process = Process()
        let pipe = Pipe()
        let reader = pipe.fileHandleForReading
        let id = UUID()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", "apps/cli/\(script).js"] + arguments
        process.environment = paths.environment
        process.currentDirectoryURL = paths.project
        process.standardOutput = pipe
        process.standardError = pipe
        process.standardInput = FileHandle.nullDevice
        reader.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async { self?.read(data, from: slot, id: id) }
        }
        process.terminationHandler = { [weak self] child in
            let status = child.terminationStatus
            DispatchQueue.main.async { self?.recordExit(status, for: slot, id: id) }
        }
        do {
            try process.run()
            jobs[slot] = Job(id: id, process: process)
            active.insert(slot)
            append("\n▶ \(title)\n")
        } catch {
            reader.readabilityHandler = nil
            append("\n\(title) 시작 실패. \(error.localizedDescription)\n")
        }
    }

    func stop(_ slot: TaskSlot) {
        guard var job = jobs[slot], !job.stopping, job.process.isRunning else { return }
        job.stopping = true
        jobs[slot] = job
        stopping.insert(slot)
        job.process.terminate()
    }

    func stopAll() {
        for slot in TaskSlot.allCases { stop(slot) }
    }

    private func read(_ data: Data, from slot: TaskSlot, id: UUID) {
        guard var job = jobs[slot], job.id == id else { return }
        job.pending.append(data)
        job.reachedEOF = data.isEmpty
        let count = job.reachedEOF ? job.pending.count :
            job.pending.lastIndex(of: 10).map { job.pending.distance(from: job.pending.startIndex, to: $0) + 1 } ?? 0
        if count > 0 {
            append(String(decoding: job.pending.prefix(count), as: UTF8.self))
            job.pending.removeFirst(count)
        } else if job.pending.count > 262_144 {
            job.pending = Data(job.pending.suffix(262_144))
        }
        jobs[slot] = job
        finish(slot)
    }

    private func recordExit(_ status: Int32, for slot: TaskSlot, id: UUID) {
        guard jobs[slot]?.id == id else { return }
        jobs[slot]?.status = status
        finish(slot)
    }

    private func finish(_ slot: TaskSlot) {
        guard let job = jobs[slot], job.reachedEOF, let status = job.status else { return }
        jobs[slot] = nil
        active.remove(slot)
        stopping.remove(slot)
        let message = job.stopping ? "중지됨" : status == 0 ? "완료" : "종료 코드 \(status)"
        append("\n[\(message)]\n")
    }

    private func append(_ text: String) {
        let combined = output + text
        // Keep enough recent output to inspect errors without growing forever.
        output = String(combined.suffix(40_000))
    }
}

private struct DashboardView: View {
    @ObservedObject var runner: JobRunner
    @State private var symbol = "005930"
    @State private var previewId = ""

    private var ticker: String { symbol.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .firstTextBaseline) {
                Text(applicationName).font(.largeTitle.weight(.semibold))
                Spacer()
                Text("모의 계좌").foregroundStyle(.secondary)
            }
            GroupBox("뉴스") {
                HStack {
                    Button("수집·분석 1회") { runner.start(.news, title: "뉴스 수집·분석", script: "news", arguments: ["run", "3"]) }
                        .disabled(runner.active.contains(.news))
                    Button(runner.active.contains(.news) ? "뉴스 처리 중지" : "뉴스 자동 수집") {
                        if runner.active.contains(.news) { runner.stop(.news) }
                        else { runner.start(.news, title: "뉴스 자동 수집", script: "news", arguments: ["watch", "10"]) }
                    }.disabled(runner.stopping.contains(.news))
                    Button("종목 점수") { lookup("종목별 뉴스 점수", script: "news", arguments: ["scores"]) }
                        .disabled(runner.active.contains(.lookup))
                    Button("분석 이력") { lookup("최근 기사 분석 이력", script: "news", arguments: ["history", "5"]) }
                        .disabled(runner.active.contains(.lookup))
                    Spacer()
                }
            }
            GroupBox("모의매매") {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        TextField("종목 코드", text: $symbol).frame(width: 105)
                        Button("시세 미리보기") {
                            runner.start(.trade, title: "\(ticker) 현재가 미리보기", script: "preview", arguments: ["live", ticker])
                        }.disabled(runner.active.contains(.trade) || ticker.range(of: "^[0-9A-Z]{6}$", options: .regularExpression) == nil)
                        Button("예제 미리보기") { lookup("예제 미리보기", script: "preview", arguments: ["demo"]) }
                            .disabled(runner.active.contains(.lookup))
                        Spacer()
                    }
                    HStack {
                        Button(runner.active.contains(.trade) ? "매매 작업 중지" : "자동 모의매매 시작") {
                            if runner.active.contains(.trade) { runner.stop(.trade) }
                            else { runner.start(.trade, title: "자동 모의매매", script: "trade", arguments: ["watch"]) }
                        }.disabled(runner.stopping.contains(.trade))
                        Button("잔고") { lookup("모의 잔고", script: "trade", arguments: ["account"]) }
                            .disabled(runner.active.contains(.lookup))
                        Button("주문 내역") { lookup("모의 주문 내역", script: "trade", arguments: ["orders"]) }
                            .disabled(runner.active.contains(.lookup))
                        Spacer()
                    }
                    HStack {
                        Button("실행용 미리보기") {
                            runner.start(.trade,title: "실행용 미리보기",script: "trade",arguments: ["draft",ticker])
                        }.disabled(runner.active.contains(.trade) || ticker.range(of: "^[0-9A-Z]{6}$", options: .regularExpression) == nil)
                        TextField("미리보기 ID",text: $previewId).frame(maxWidth: 300)
                        Button("모의 주문 실행") {
                            runner.start(.trade,title: "모의 주문 실행",script: "trade",arguments: ["execute",previewId.trimmingCharacters(in: .whitespacesAndNewlines)])
                        }.disabled(runner.active.contains(.trade) || UUID(uuidString: previewId.trimmingCharacters(in: .whitespacesAndNewlines)) == nil)
                    }
                }
            }
            Text("실행 결과").font(.headline)
            ScrollViewReader { scroll in
                ScrollView {
                    Text(runner.output.isEmpty ? "예제 미리보기로 매수·매도·관망을 확인할 수 있습니다." : runner.output)
                        .font(.system(.body, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                    Color.clear.frame(height: 1).id("end")
                }
                .onChange(of: runner.output) { _ in scroll.scrollTo("end", anchor: .bottom) }
            }
            .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
        }
        .padding(20)
        .frame(minWidth: 610, minHeight: 470)
    }

    private func lookup(_ title: String, script: String, arguments: [String]) {
        runner.start(.lookup, title: title, script: script, arguments: arguments)
    }
}

@MainActor
private final class DesktopDelegate: NSObject, NSApplicationDelegate {
    private let runner: JobRunner

    init(runner: JobRunner) { self.runner = runner }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) { runner.stopAll() }
}

@MainActor
private func launchDesktop() {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let project = Bundle.main.resourceURL!.appendingPathComponent("Project", isDirectory: true)
    let paths = DesktopPaths(project: project)
    let runner = JobRunner(paths: paths)
    let delegate = DesktopDelegate(runner: runner)
    app.delegate = delegate

    let menu = NSMenu()
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: "종료", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    menu.addItem(withTitle: applicationName, action: nil, keyEquivalent: "").submenu = appMenu
    let edit = NSMenu(title: "편집")
    for (title, action, shortcut) in [("잘라내기", "cut:", "x"), ("복사", "copy:", "c"), ("붙여넣기", "paste:", "v"), ("전체 선택", "selectAll:", "a")] {
        edit.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: shortcut)
    }
    menu.addItem(withTitle: "편집", action: nil, keyEquivalent: "").submenu = edit
    app.mainMenu = menu

    let view = TabView {
        DashboardView(runner: runner).tabItem { Label("실행", systemImage: "chart.line.uptrend.xyaxis") }
        SettingsView(file: paths.feeds).tabItem { Label("설정", systemImage: "gear") }
    }
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 730, height: 580),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = applicationName
    window.contentView = NSHostingView(rootView: view)
    window.center()
    window.makeKeyAndOrderFront(nil)
    app.activate(ignoringOtherApps: true)
    withExtendedLifetime(delegate) { app.run() }
}

MainActor.assumeIsolated { launchDesktop() }
