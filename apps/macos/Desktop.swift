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
        if let path = environment["NEWS_DB"], !path.isEmpty, path != ":memory:" {
            environment["NEWS_DB"] = URL(fileURLWithPath:path).standardizedFileURL.path
        }
        self.environment = environment
    }
}

private enum TaskSlot: CaseIterable {
    case lifetime, automation, account, history, orders, scores, detail, feeds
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
        var captured = Data()
        var receive: ((Any) -> Void)?
    }

    @Published private(set) var active: Set<TaskSlot> = []
    @Published private(set) var stopping: Set<TaskSlot> = []
    @Published private(set) var output = ""
    let paths: DesktopPaths
    private var jobs: [TaskSlot: Job] = [:]

    init(paths: DesktopPaths) { self.paths = paths }

    func start(_ slot: TaskSlot, title: String, script: String, arguments: [String], receive: ((Any) -> Void)? = nil) {
        guard jobs[slot] == nil else { return }
        let process = Process()
        let pipe = Pipe()
        let reader = pipe.fileHandleForReading
        let id = UUID()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", "--no-warnings", "apps/cli/\(script).js"] + arguments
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
            jobs[slot] = Job(id: id, process: process, receive: receive)
            active.insert(slot)
            append("\n▶ \(title)\n")
        } catch {
            reader.readabilityHandler = nil
            receive?(["uiError":error.localizedDescription])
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
        if job.receive != nil { job.captured.append(data) }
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
        if let receive = job.receive, !job.stopping {
            if status == 0, let result = try? JSONSerialization.jsonObject(with:job.captured) { receive(result) }
            else { receive(["uiError":String(decoding:job.captured.suffix(1800),as:UTF8.self)]) }
        }
        let message = job.stopping ? "중지됨" : status == 0 ? "완료" : "종료 코드 \(status)"
        append("\n[\(message)]\n")
    }

    private func append(_ text: String) {
        let combined = output + text
        // Keep enough recent output to inspect errors without growing forever.
        output = String(combined.suffix(40_000))
    }
}

private typealias Row = [String:Any]

private enum Page:String, CaseIterable {
    case trade = "자동매매", strategy = "투자 전략", assets = "내 자산", news = "뉴스 분석", settings = "설정"
    var icon:String {
        switch self { case .assets:return "wallet.pass.fill"; case .news:return "newspaper.fill"
        case .trade:return "arrow.left.arrow.right"; case .strategy:return "chart.pie.fill"; case .settings:return "slider.horizontal.3" }
    }
}

private func words(_ value:Any?, _ fallback:String = "—") -> String {
    if let s = value as? String { return s }
    if let n = value as? NSNumber { return n.stringValue }
    return fallback
}
private func money(_ value:Any?) -> String {
    guard let s = value as? String, let d = Decimal(string:s) else { return "미산출" }
    return d.formatted(.number.locale(Locale(identifier:"ko_KR"))) + "원"
}
private func clockText(_ value:Any?) -> String {
    let date:Date?
    if let number = value as? NSNumber { date = Date(timeIntervalSince1970:number.doubleValue/1000) }
    else if let raw = value as? String {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime,.withFractionalSeconds]
        date = f.date(from:raw) ?? ISO8601DateFormatter().date(from:raw)
    } else { date = nil }
    return date?.formatted(date:.abbreviated,time:.shortened) ?? "—"
}
private func stateText(_ value:Any?) -> String {
    let raw = words(value)
    return ["FILLED":"체결 완료","PARTIAL":"부분 체결","REJECTED":"미체결","BUY":"매수","SELL":"매도","HOLD":"관망",
        "READY":"실행 가능","ORDERED":"주문 접수","POSITIVE":"긍정","NEGATIVE":"부정","DONE":"분석 완료",
        "PENDING":"분석 대기","RUNNING":"분석 중","READ_ONLY":"열람용","EXPIRED":"기간 만료","BLOCKED":"확인 필요"][raw] ?? raw
}

private struct Metric:View {
    let title:String, value:String
    var body:some View {
        VStack(alignment:.leading,spacing:7) { Text(title).font(.callout).foregroundStyle(.secondary)
            Text(value).font(.system(size:19,weight:.semibold)).monospacedDigit() }.frame(maxWidth:.infinity,alignment:.leading)
    }
}
private struct EmptyLine:View {
    let icon:String, message:String
    var body:some View { Label(message,systemImage:icon).foregroundStyle(.secondary).padding(.vertical,10) }
}

private struct HoldingRationale:View {
    let position:Row
    private func weight(_ raw:Any?) -> String {
        Double(words(raw)).map { String(format:"%.2f%%",$0/100) } ?? "미산출"
    }
    private func points(_ raw:Any?) -> String {
        Double(words(raw)).map { String(format:"%+.4f",$0) } ?? "미산출"
    }
    @ViewBuilder private func article(_ item:Row) -> some View {
        if item["available"] as? Bool == true {
            let source = words(item["sourceType"]) == "SECTOR" ? "섹터 뉴스" : "직접 뉴스"
            let score = (item["score"] as? NSNumber).map { String(format:"%+.4f",$0.doubleValue/10000) } ?? "미산출"
            Text(words(item["title"])).bold()
            Text("\(source) · 반영 점수 \(score) · \(clockText(item["published"]))").foregroundStyle(.secondary)
            if let reason = item["reason"] as? String, !reason.isEmpty { Text(reason) }
            if let quote = item["quote"] as? String, !quote.isEmpty { Text("“\(quote)”") }
            if let url = URL(string:words(item["url"])), ["https","http"].contains(url.scheme ?? "") { Link("기사 원문",destination:url) }
        } else {
            Text("기사 근거 기록 없음 · \(words(item["id"]))").foregroundStyle(.secondary)
        }
    }
    private func breakdown(_ decision:Row) -> some View {
        VStack(alignment:.leading,spacing:8) {
            Text("판단 시각  \(clockText(decision["asOf"])) · \(stateText(decision["side"])) 체결 \(clockText(decision["filledAt"]))")
            if words(decision["side"]) == "BUY" {
                let limits = decision["limits"] as? Row
                Text("종목 한도 \(weight(limits?["symbolBp"])) × 뉴스 점수 \(points(decision["score"])) → 목표 \(weight(decision["targetBp"]))")
            } else {
                Text("뉴스 점수가 −0.20 이하로 내려가 목표 비중을 0%로 설정했습니다.")
            }
            if let direct = decision["directMean"] as? NSNumber, let sector = decision["sectorAdjustment"] as? NSNumber {
                Text("직접 뉴스 평균 \(points(direct)) · 섹터 뉴스 가중 기여 \(points(sector))")
            }
            Text("당시 보유 \(words(decision["heldBefore"]))주 · 목표 \(words(decision["targetShares"]))주 · 주문 \(words(decision["orderShares"]))주 · 누적 체결 \(words(decision["filled"]))주")
            if let limits = decision["bindingLimits"] as? [String], !limits.isEmpty {
                Text("수량을 결정한 한도  "+limits.joined(separator:" · "))
            }
            let evidence = decision["evidence"] as? [Row] ?? []
            ForEach(evidence.indices,id:\.self) { i in
                Divider()
                article(evidence[i])
            }
        }.font(.callout).frame(maxWidth:.infinity,alignment:.leading).padding(.vertical,8).textSelection(.enabled)
    }
    var body:some View {
        let actual = weight(position["actualWeightBp"])
        if let decision = position["decision"] as? Row {
            DisclosureGroup { breakdown(decision) } label:{
                VStack(alignment:.leading,spacing:4) {
                    Text("최근 체결 근거").fontWeight(.semibold)
                    Text("당시 점수 \(points(decision["score"])) · 목표 \(weight(decision["targetBp"])) · 현재 비중 \(actual)").foregroundStyle(.secondary)
                }
            }
        } else {
            Text("현재 비중 \(actual) · 체결 당시 점수와 목표 비중 기록 없음").foregroundStyle(.secondary)
        }
    }
}

private struct DashboardView: View {
    @ObservedObject var runner: JobRunner
    @State private var page:Page = .trade
    @State private var balance:Row = [:]
    @State private var receiptDetail:Row = [:]
    @State private var detailedOrder = ""
    @State private var feeds:[Row] = []
    @State private var scores:[Row] = []
    @State private var history:[Row] = []
    @State private var orders:[Row] = []
    @State private var error = ""
    @State private var showLog = false
    @State private var showError = false
    private func load(_ slot:TaskSlot,_ title:String,_ script:String,_ args:[String],_ apply:@escaping(Any)->Void) {
        runner.start(slot,title:title,script:script,arguments:args) { result in
            if let message = (result as? Row)?["uiError"] as? String { error = message; showError = true }
            else { apply(result) }
        }
    }
    private func percent(_ value:Any?) -> String { Double(words(value)).map { String(format:"%+.2f%%",$0/100) } ?? "미산출" }
    private func assets(_ live:Bool) {
        load(.account,"계좌 평가","trade",[live ? "portfolio" : "overview"]) { balance = $0 as? Row ?? [:] }
    }
    private func newsRows() {
        load(.feeds,"피드 수집 상태","news",["feeds"]) { feeds = $0 as? [Row] ?? [] }
        load(.history,"분석 이력","news",["history","30"]) { history = $0 as? [Row] ?? [] }
        load(.scores,"종목 점수","news",["scores"]) { scores = $0 as? [Row] ?? [] }
    }
    private func orderRows() {
        load(.orders,"주문 내역","trade",["orders"]) { orders = $0 as? [Row] ?? [] }
    }
    var body:some View {
        HStack(spacing:0) {
            VStack(alignment:.leading,spacing:8) {
                HStack { Image(systemName:"waveform.path.ecg.rectangle.fill").font(.title).foregroundStyle(brandBlue)
                    Text("뉴스 모의매매").font(.headline) }.padding(.bottom,32)
                ForEach(Page.allCases,id:\.self) { item in
                    Button {
                        page = item
                    } label:{
                        HStack { Image(systemName:item.icon).frame(width:22); Text(item.rawValue).fontWeight(.semibold); Spacer() }
                            .padding(12).foregroundStyle(page == item ? brandBlue : .secondary)
                            .background(page == item ? brandBlue.opacity(0.11) : .clear,in:RoundedRectangle(cornerRadius:12))
                    }.buttonStyle(.plain)
                }
                Spacer()
                Button { showLog.toggle() } label:{ Label("작업 기록",systemImage:"clock.arrow.circlepath") }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
            }.padding(18).frame(width:182).background(Color(nsColor:.controlBackgroundColor))
            Divider()
            if page == .strategy { StrategyView(project:runner.paths.project) }
            else if page == .settings { SettingsView(file:runner.paths.feeds,project:runner.paths.project) }
            else {
                ScrollView {
                    VStack(alignment:.leading,spacing:18) {
                        HStack {
                            Text(page.rawValue).font(.system(size:32,weight:.bold))
                            Spacer()
                            if page == .assets {
                                Button { assets(true) } label:{ Label("시세로 평가",systemImage:"arrow.clockwise") }
                                    .disabled(runner.active.contains(.account))
                            } else {
                                Button("새로고침") { if page == .news { newsRows() } else { orderRows() } }
                            }
                        }.padding(.bottom,4)
                        switch page { case .assets:accountView; case .news:newsView; case .trade:tradeView; case .strategy,.settings:EmptyView() }
                    }.padding(28).frame(maxWidth:1060)
                }.frame(maxWidth:.infinity)
            }
        }
        .background(canvasColor).tint(brandBlue).frame(minWidth:820,minHeight:550)
        .onAppear { orderRows() }
        .task(id:page == .trade && runner.active.contains(.automation)) {
            guard page == .trade, runner.active.contains(.automation) else { return }
            do {
                while !Task.isCancelled {
                    try await Task.sleep(nanoseconds:15_000_000_000)
                    orderRows()
                }
            } catch { return }
        }
        .onChange(of:page) { new in
            if new == .assets { assets(false) }; if new == .news { newsRows() }; if new == .trade { orderRows() }
        }
        .alert("작업을 확인해 주세요",isPresented:$showError){Button("확인") {}} message:{Text(error)}
        .sheet(isPresented:$showLog) {
            VStack(alignment:.leading) {
                HStack { Text("작업 기록").font(.title2.bold()); Spacer(); Button("닫기"){showLog = false} }
                ScrollView { Text(runner.output.isEmpty ? "아직 실행한 작업이 없습니다." : runner.output)
                    .font(.system(.caption,design:.monospaced)).textSelection(.enabled).frame(maxWidth:.infinity,alignment:.leading) }
            }.padding(24).frame(width:660,height:440)
        }
    }
    private var accountView:some View {
        Group {
            Panel {
                Label("모의 계좌 총자산",systemImage:"wallet.pass").font(.headline).foregroundStyle(.secondary)
                Text(balance.isEmpty ? "조회 중" : money(balance["equityWon"])).font(.system(size:43,weight:.bold)).monospacedDigit()
                Divider()
                HStack { Metric(title:"현금",value:money(balance["cashWon"])); Metric(title:"주식 평가액",value:money(balance["marketWon"])) }
            }
            Panel {
                HStack { Metric(title:"평가손익",value:money(balance["unrealizedWon"])); Metric(title:"평가수익률",value:percent(balance["returnBp"])); Metric(title:"누적 실현손익",value:money(balance["realizedWon"])) }
            }
            Panel {
                HStack { Text("보유 종목").font(.title3.bold()); Spacer(); Text(clockText(balance["asOf"])).foregroundStyle(.secondary) }
                let rows = balance["positions"] as? [Row] ?? []
                if rows.isEmpty { EmptyLine(icon:"tray",message:balance.isEmpty ? "계좌를 읽고 있습니다." : "보유 중인 종목이 없습니다.") }
                ForEach(rows.indices,id:\.self) { i in
                    let row = rows[i]
                    HStack { VStack(alignment:.leading) {Text(words(row["name"])).bold(); Text(words(row["symbol"])+" · "+words(row["shares"])+"주").foregroundStyle(.secondary)}
                        Spacer(); VStack(alignment:.trailing) {Text(money(row["valueWon"])).bold(); Text("평가손익 "+money(row["unrealizedWon"])+" · "+percent(row["returnBp"]))} }
                    Text("평균단가 "+money(row["averageCostWon"])+" · 현재가 "+money(row["priceWon"])+" · "+clockText(row["priceAt"])).font(.caption).foregroundStyle(.secondary)
                    if let why = row["reason"] as? String { Text(why).font(.caption).foregroundStyle(.secondary) }
                    HoldingRationale(position:row).id(words(row["symbol"]))
                    if i < rows.count-1 { Divider() }
                }
            }
        }
    }
    private var newsView:some View {
        Group {
            Panel {
                Text("피드 상태").font(.title3.bold())
                if feeds.isEmpty { EmptyLine(icon:"antenna.radiowaves.left.and.right",message:"등록된 피드가 없습니다.") }
                ForEach(feeds.indices,id:\.self) { i in
                    let feed = feeds[i]
                    HStack { Text(words(feed["publisher"])).bold(); Spacer(); Text("마지막 수집 "+clockText(feed["last_success"])).foregroundStyle(.secondary) }
                    if let failure = feed["error"] as? String { Text(failure+" · 자동 수집 재시도 "+clockText(feed["retry"])).font(.caption) }
                }
            }
            Panel {
                Text("최근 24시간 종목 점수").font(.title3.bold())
                if scores.isEmpty { EmptyLine(icon:"chart.bar",message:"표시할 유효 신호가 없습니다.") }
                ForEach(scores.indices,id:\.self) { i in
                    let row = scores[i]
                    HStack { Text(words(row["name"],words(row["symbol"]))).bold(); Text(stateText(row["band"])).foregroundStyle(brandBlue); Spacer()
                        Text(String(format:"%+.2f",row["mean"] as? Double ?? 0)).monospacedDigit(); Text("근거 "+words(row["count"])+"건").foregroundStyle(.secondary) }
                }
            }
            Panel {
                Text("분석 이력").font(.title3.bold())
                if history.isEmpty { EmptyLine(icon:"newspaper",message:"아직 수집된 기사가 없습니다.") }
                ForEach(history.indices,id:\.self) { i in
                    let row = history[i]
                    DisclosureGroup {
                        VStack(alignment:.leading,spacing:6) {
                            let analysis = row["analysis"] as? Row ?? [:]
                            Text(words(analysis["summary"],words(row["error"],"분석 결과 대기 중")))
                            ForEach(Array((analysis["signals"] as? [Row] ?? []).enumerated()),id:\.offset) { _, signal in
                                Text(words(signal["symbol"])+" · "+words(signal["status"])+" · "+words(signal["quote"]))
                            }
                            if let url = URL(string:words(row["url"])), ["http","https"].contains(url.scheme ?? "") { Link("기사 원문",destination:url) }
                        }.textSelection(.enabled).frame(maxWidth:.infinity,alignment:.leading).padding(8)
                    } label:{ VStack(alignment:.leading) { Text(words(row["title"])).fontWeight(.medium)
                        Text(stateText(row["state"])+" · "+clockText(row["published"])).font(.caption).foregroundStyle(.secondary) } }
                    if i<history.count-1 { Divider() }
                }
            }
        }
    }
    @ViewBuilder private var receiptView:some View {
        let order = receiptDetail["order"] as? Row ?? [:]
        if let text = order["context"] as? String, let data = text.data(using:.utf8),
           let context = (try? JSONSerialization.jsonObject(with:data)) as? Row {
            let code = words(order["symbol"])
            let quote = (context["marks"] as? Row)?[code] as? Row
            if (context["session"] as? Row)?["kind"] as? String == "NXT_AFTER" {
                Text("NXT 애프터마켓").font(.caption).foregroundStyle(.secondary)
            }
            Text("체결 기준 시세  "+clockText(quote?["timestamp"])+" · "+money(quote?["lastPrice"]))
            if let plan = context["plan"] as? Row, let signals = (plan["score"] as? Row)?["signalIds"] as? [String] {
                Text("근거 신호  "+signals.joined(separator:", ")).font(.caption).foregroundStyle(.secondary)
            }
        }
        let entries = receiptDetail["events"] as? [Row] ?? []
        ForEach(entries.indices,id:\.self) { i in
            let entry = entries[i]
            let detail = entry["details"] as? Row ?? [:]
            Text(clockText(entry["at"])+" · "+stateText(entry["state"])).font(.caption)
            if let after = detail["after"] as? Row, let before = detail["before"] as? Row {
                Text("현금  "+money(before["cashWon"])+" → "+money(after["cashWon"]))
                let code = words((receiptDetail["order"] as? Row)?["symbol"])
                Text("보유  "+words((before["positions"] as? Row)?[code],"0")+"주 → "+words((after["positions"] as? Row)?[code],"0")+"주")
                Text("이번 체결  "+words(detail["delta"])+"주 · "+money(detail["amount"])+" · 실현손익 "+money(detail["realizedWon"]))
                if detail["costPolicy"] != nil { Text("체결 후 평가손익 "+money(detail["unrealizedWon"])+" · 모의 수수료·세금 0원").font(.caption) }
            }
        }
    }
    private var tradeView:some View {
        Group {
            Panel {
                let running = runner.active.contains(.automation)
                let stopping = runner.stopping.contains(.automation)
                HStack {
                    VStack(alignment:.leading,spacing:6) {
                        Label(stopping ? "중지 중" : running ? "자동매매 실행 중" : "자동매매 정지",systemImage:running ? "waveform.path.ecg" : "pause.circle")
                            .font(.title3.bold())
                        Text("토스 시세 · 정규장과 NXT 애프터마켓 모의 체결").foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button(running ? "자동매매 중지" : "자동매매 시작") {
                        if running { runner.stop(.automation) }
                        else { runner.start(.automation,title:"뉴스 수집 및 자동매매",script:"auto",arguments:[]) }
                    }.buttonStyle(.borderedProminent).disabled(stopping)
                }
            }
            Panel {
                Text("주문 내역").font(.title3.bold())
                if orders.isEmpty { EmptyLine(icon:"list.bullet.rectangle",message:"아직 접수된 모의 주문이 없습니다.") }
                ForEach(orders.indices,id:\.self) { i in
                    let row = orders[i]
                    DisclosureGroup {
                        VStack(alignment:.leading){ Text("주문 번호 "+words(row["id"])); Text("주문 "+words(row["shares"])+"주 · 지정가 "+money(row["price"])); Text("누적 체결 "+words(row["filled"])+"주 · "+money(row["won"]))
                            if let failure = row["error"] as? String { Text(failure) }
                            Button("체결 영수증") {
                                let id = words(row["id"])
                                load(.detail,"체결 영수증","trade",["receipt",id]) { data in receiptDetail = data as? Row ?? [:]; detailedOrder = id }
                            }
                            if detailedOrder == words(row["id"]) { receiptView }
                        }.frame(maxWidth:.infinity,alignment:.leading).textSelection(.enabled)
                    } label:{ HStack { Text(words(row["symbol"])+" · "+stateText(row["side"])).bold(); Spacer(); Text(stateText(row["state"])) } }
                }
            }
        }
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

    let view = DashboardView(runner: runner)
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1060, height: 730),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = applicationName
    window.contentView = NSHostingView(rootView: view)
    window.center()
    window.makeKeyAndOrderFront(nil)
    runner.start(.lifetime,title:"계좌 엔진 연결",script:"connection",arguments:["keep-alive"])
    app.activate(ignoringOtherApps: true)
    withExtendedLifetime(delegate) { app.run() }
}

MainActor.assumeIsolated { launchDesktop() }
