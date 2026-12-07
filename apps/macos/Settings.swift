import AppKit
import SwiftUI
import Security

struct SettingsError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

struct Feed: Identifiable {
    let publisher: String
    let url: String
    var id: String { url }
}

struct FeedFile {
    let base: URL
    let editable: URL

    private func contents() throws -> [String: Any] {
        let data: Data
        do { data = try Data(contentsOf: editable) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile && editable != base {
            data = try Data(contentsOf: base)
        }
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rows = object["feeds"] as? [[String: Any]],
              rows.allSatisfy({ $0["url"] is String && $0["publisher"] is String }) else {
            throw SettingsError("RSS 설정 파일의 형식을 확인해 주세요.")
        }
        return object
    }

    func list() throws -> [Feed] {
        let object = try contents()
        return (object["feeds"] as! [[String: Any]]).map {
            Feed(publisher: $0["publisher"] as! String, url: $0["url"] as! String)
        }
    }

    private func update(_ change: (inout [[String: Any]]) throws -> Void) throws {
        try FileManager.default.createDirectory(at: editable.deletingLastPathComponent(), withIntermediateDirectories: true)
        let fd = open(editable.path + ".lock", O_CREAT | O_RDWR, 0o600)
        guard fd >= 0 else { throw SettingsError("RSS 설정을 열 수 없습니다.") }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else { throw SettingsError("RSS 설정을 잠글 수 없습니다.") }
        var object = try contents()
        var rows = object["feeds"] as! [[String: Any]]
        try change(&rows)
        if editable != base { object = [:] }
        object["feeds"] = rows
        let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
        try data.write(to: editable, options: .atomic)
    }

    func add(publisher: String, address: String) throws {
        let name = publisher.trimmingCharacters(in: .whitespacesAndNewlines)
        let raw = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { throw SettingsError("언론사 이름을 입력해 주세요.") }
        guard !raw.contains(where: { $0.isWhitespace }),
              var parts = URLComponents(string: raw),
              let scheme = parts.scheme?.lowercased(), ["https","http"].contains(scheme),
              let host = parts.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil else {
            throw SettingsError("http 또는 https로 시작하는 RSS 주소를 입력해 주세요.")
        }
        parts.scheme = scheme
        parts.host = host
        parts.fragment = nil
        if parts.path.isEmpty { parts.path = "/" }
        if (scheme == "https" && parts.port == 443) || (scheme == "http" && parts.port == 80) { parts.port = nil }
        guard let url = parts.url?.absoluteString else { throw SettingsError("RSS 주소를 확인해 주세요.") }
        try update { rows in
            guard !rows.contains(where: { ($0["url"] as? String) == url }) else { throw SettingsError("이미 등록한 RSS 주소입니다.") }
            rows.append(["publisher":name, "url":url, "articleHosts":[host]])
        }
    }

    func remove(url: String) throws {
        try update { rows in rows.removeAll { $0["url"] as? String == url } }
    }
}

// Both values are replaced together. No credential is passed to a subprocess.
func storeKeys(id: String, secret: String,
               update: (CFDictionary, CFDictionary) -> OSStatus = SecItemUpdate,
               add: (CFDictionary) -> OSStatus = { SecItemAdd($0, nil) }) throws {
    let client = id.trimmingCharacters(in: .whitespacesAndNewlines)
    let key = secret.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !client.isEmpty && !key.isEmpty else { throw SettingsError("Client ID와 Client Secret을 모두 입력해 주세요.") }
    let data = try JSONSerialization.data(withJSONObject: ["client_id":client, "client_secret":key])
    let query: [String:Any] = [kSecClass as String:kSecClassGenericPassword,
                               kSecAttrService as String:"news-paper-trading.toss", kSecAttrAccount as String:"credentials-v1"]
    let values = [kSecValueData as String:data]
    var status = update(query as CFDictionary, values as CFDictionary)
    if status == errSecItemNotFound {
        status = add(query.merging(values) { _, new in new } as CFDictionary)
    }
    guard status == errSecSuccess else { throw SettingsError("키체인 저장 실패 (코드 " + String(status) + ").") }
}

let brandBlue = Color(red:0.13, green:0.43, blue:0.96)
let canvasColor = Color(nsColor:NSColor(name:nil) { appearance in
    appearance.bestMatch(from:[.darkAqua,.aqua]) == .darkAqua ? NSColor(white:0.10,alpha:1) : NSColor(red:0.95,green:0.96,blue:0.98,alpha:1)
})
struct Panel<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment:.leading,spacing:16) { content }
            .padding(22).frame(maxWidth:.infinity,alignment:.leading)
            .background(Color(nsColor:.controlBackgroundColor),in:RoundedRectangle(cornerRadius:18))
    }
}

// Multiple settings windows can validate at once. A delete or replacement cancels older checks.
struct KeyRevision {
    var directory = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/news-paper-trading")
    func access(expected:String? = nil, change:(() throws -> Void)? = nil) throws -> String {
        try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true)
        let fd = open(directory.appendingPathComponent("keys.lock").path,O_CREAT | O_RDWR,0o600)
        guard fd >= 0 else { throw SettingsError("인증 설정 잠금 파일을 열 수 없습니다.") }
        defer { close(fd) }
        guard flock(fd,LOCK_EX) == 0 else { throw SettingsError("인증 설정을 잠글 수 없습니다.") }
        let path = directory.appendingPathComponent("key-revision")
        let revision:String
        do { revision = try String(contentsOf:path,encoding:.utf8) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { revision = "" }
        if let expected, expected != revision { throw SettingsError("다른 창에서 인증 정보가 변경되었습니다. 다시 확인해 주세요.") }
        guard let change else { return revision }
        let next = UUID().uuidString
        // Publish the completed change as a separate revision in case another
        // engine tried reading while the keychain operation was in progress.
        try UUID().uuidString.write(to:path,atomically:true,encoding:.utf8)
        defer { try? next.write(to:path,atomically:true,encoding:.utf8) }
        try change()
        return next
    }
}

func deleteSavedKeys() throws {
    for account in ["client_id","client_secret","credentials-v1"] {
        let query: [String:Any] = [kSecClass as String:kSecClassGenericPassword,
            kSecAttrService as String:"news-paper-trading.toss", kSecAttrAccount as String:account]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw SettingsError("키체인 삭제 실패 (코드 \(status))")
        }
    }
}

// Secrets travel through stdin and the user's private local engine socket.
func settingsCommand(project: URL, script: String, args: [String], input: Data? = nil) async throws -> [String:Any] {
    try await Task.detached {
        let p = Process(), output = Pipe(), failure = Pipe(), writer = Pipe()
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = (env["PATH"] ?? "") + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        p.environment = env
        p.executableURL = URL(fileURLWithPath:"/usr/bin/env")
        p.currentDirectoryURL = project
        p.arguments = ["node","--no-warnings","apps/cli/\(script).js"] + args
        p.standardOutput = output
        p.standardError = failure
        p.standardInput = writer
        try p.run()
        if let input { try writer.fileHandleForWriting.write(contentsOf:input) }
        try writer.fileHandleForWriting.close()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        let errors = failure.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        guard p.terminationStatus == 0 else {
            throw SettingsError(String(decoding:errors,as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines))
        }
        return (try JSONSerialization.jsonObject(with:data,options:.fragmentsAllowed)) as? [String:Any] ?? [:]
    }.value
}

struct SettingsView: View {
    let file: FeedFile
    var project = URL(fileURLWithPath:FileManager.default.currentDirectoryPath)
    @State private var feeds:[Feed] = []
    @State private var publisher = ""
    @State private var address = ""
    @State private var client = ""
    @State private var secret = ""
    @State private var notice = ""
    @State private var error = ""
    @State private var keyStatus = ""
    @State private var busy = false
    @State private var showError = false
    @State private var deleting = false
    @State private var pruning = false
    @State private var days = 0
    @AppStorage("tossLastCheck") private var lastCheck = ""

    private func report(_ err:Error) { error = err.localizedDescription; showError = true }
    private func perform(_ work:() throws -> Void) { do { try work() } catch { report(error) } }
    private func check(save:Bool) {
        let id = client.trimmingCharacters(in:.whitespacesAndNewlines)
        let key = secret.trimmingCharacters(in:.whitespacesAndNewlines)
        busy = true
        Task {
            defer { busy = false }
            do {
                let generation = KeyRevision()
                let before = try generation.access()
                let data = try save ? JSONSerialization.data(withJSONObject:["client_id":id,"client_secret":key]) : nil
                let r = try await settingsCommand(project:project,script:"connection",args:[save ? "verify-input" : "check"],input:data)
                if save {
                    _ = try generation.access(expected:before) { try storeKeys(id:id,secret:key) }
                    client = ""; secret = ""
                } else { _ = try generation.access(expected:before) }
                keyStatus = (r["status"] as? String ?? "연결됨") + (save ? " · 키체인 저장 완료" : "")
                lastCheck = Date().formatted(date:.abbreviated,time:.shortened)
            } catch { keyStatus = "연결 확인 실패"; report(error) }
        }
    }
    var body: some View {
        ScrollView {
            VStack(alignment:.leading,spacing:18) {
                Text("설정").font(.system(size:32,weight:.bold))
                Panel {
                    Label("토스증권 연결",systemImage:"key.fill").font(.title3.bold())
                    Text("WTS에서 발급받은 키로 국내 시세를 조회합니다.").foregroundStyle(.secondary)
                    SecureField("Client ID",text:$client)
                    SecureField("Client Secret",text:$secret)
                    HStack {
                        Button("검증 후 저장") { check(save:true) }.buttonStyle(.borderedProminent)
                            .disabled(client.isEmpty || secret.isEmpty)
                        Button("저장된 키 연결 확인") { check(save:false) }
                        Spacer()
                        Button("키 삭제",role:.destructive) { deleting = true }
                    }
                    if busy { ProgressView().controlSize(.small) }
                    if !keyStatus.isEmpty { Text(keyStatus) }
                    if !lastCheck.isEmpty { Text("마지막 연결 확인  " + lastCheck).font(.caption).foregroundStyle(.secondary) }
                }.disabled(busy)
                Panel {
                    Label("뉴스 RSS",systemImage:"dot.radiowaves.left.and.right").font(.title3.bold())
                    ForEach(feeds) { feed in
                        HStack {
                            VStack(alignment:.leading) {
                                Text(feed.publisher).bold()
                                Text(feed.url).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                            }
                            Spacer()
                            Button("삭제") { perform { try file.remove(url:feed.url); feeds = try file.list() } }
                        }
                        Divider()
                    }
                    HStack {
                        TextField("언론사 이름",text:$publisher).frame(maxWidth:160)
                        TextField("RSS 주소",text:$address)
                        Button("RSS 추가") { perform {
                            try file.add(publisher:publisher,address:address); feeds = try file.list()
                            publisher = ""; address = ""
                        } }.disabled(publisher.isEmpty || address.isEmpty)
                    }
                }
                Panel {
                    Label("기사 원문 보관",systemImage:"archivebox").font(.title3.bold())
                    Text("지난 원문과 발췌를 정리해도 분석 근거 인용, 출처, 주문 이력은 보존됩니다.").foregroundStyle(.secondary)
                    HStack {
                        Picker("보관 기간",selection:$days) {
                            ForEach(Array(Set([0,7,30,90,365,days])).sorted(),id:\.self) { d in
                                Text(d == 0 ? "계속 보관" : "\(d)일").tag(d)
                            }
                        }.frame(maxWidth:240)
                        Button("적용") { pruning = true }
                    }
                    if !notice.isEmpty { Text(notice).font(.caption) }
                }
            }.padding(24)
        }
        .background(canvasColor).tint(brandBlue).textFieldStyle(.roundedBorder)
        .frame(minWidth:460,minHeight:340)
        .onAppear { perform { feeds = try file.list() } }
        .task { do { days = try await settingsCommand(project:project,script:"news",args:["retention"])["days"] as? Int ?? 0 } catch { report(error) } }
        .alert("설정을 확인해 주세요",isPresented:$showError) { Button("확인") {} } message:{Text(error)}
        .confirmationDialog("이 Mac에서 토스 인증키를 삭제할까요?",isPresented:$deleting) {
            Button("저장된 키 삭제",role:.destructive) {
                busy = true
                Task { defer { busy = false }; do {
                    _ = try KeyRevision().access { try deleteSavedKeys() }
                    _ = try await settingsCommand(project:project,script:"connection",args:["invalidate"])
                    lastCheck = ""; keyStatus = "인증키를 삭제했습니다."; client = ""; secret = ""
                } catch { report(error) } }
            }
        }
        .confirmationDialog("선택한 보관 기간을 적용할까요?",isPresented:$pruning) {
            Button("적용") { Task { do {
                let r = try await settingsCommand(project:project,script:"news",args:["retention",String(days)])
                notice = "보관 기간을 저장했습니다. 정리한 기사 버전 \(r["removed"] as? Int ?? 0)건"
            } catch { report(error) } } }
        } message:{Text("기간이 지난 원문은 즉시 정리합니다.")}
    }
}

#if !SETTINGS_TEST && !DESKTOP_APP
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let menu = NSMenu()
let appMenu = NSMenu()
appMenu.addItem(withTitle:"종료", action:#selector(NSApplication.terminate(_:)), keyEquivalent:"q")
menu.addItem(withTitle:"설정", action:nil, keyEquivalent:"").submenu = appMenu
let edit = NSMenu()
for (title, action, shortcut) in [("잘라내기","cut:","x"),("복사","copy:","c"),("붙여넣기","paste:","v"),("전체 선택","selectAll:","a")] {
    edit.addItem(withTitle:title, action:NSSelectorFromString(action), keyEquivalent:shortcut)
}
menu.addItem(withTitle:"편집", action:nil, keyEquivalent:"").submenu = edit
app.mainMenu = menu
let paths = CommandLine.arguments
guard paths.count == 3 else { fatalError("npm run settings 명령으로 실행하세요.") }
let files = FeedFile(base:URL(fileURLWithPath:paths[1]), editable:URL(fileURLWithPath:paths[2]))
let window = NSWindow(contentRect:NSRect(x:0,y:0,width:580,height:410),
                      styleMask:[.titled,.closable,.miniaturizable,.resizable], backing:.buffered, defer:false)
window.title = "뉴스 모의매매 설정"
window.contentView = NSHostingView(rootView:SettingsView(file:files))
window.center()
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps:true)
let closeObserver = NotificationCenter.default.addObserver(forName:NSWindow.willCloseNotification,object:window,queue:.main) { _ in
    NSApp.terminate(nil)
}
app.run()
#endif
