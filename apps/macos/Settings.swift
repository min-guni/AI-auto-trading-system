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

struct SettingsView: View {
    let file: FeedFile
    @State private var feeds: [Feed] = []
    @State private var publisher = ""
    @State private var address = ""
    @State private var client = ""
    @State private var secret = ""
    @State private var notice = ""
    @State private var error = ""
    @State private var showError = false

    private func perform(_ work: () throws -> Void) {
        do { try work() } catch { self.error = error.localizedDescription; showError = true }
    }

    var body: some View {
        TabView {
            VStack(alignment: .leading, spacing: 12) {
                Text("수집할 뉴스 피드").font(.headline)
                List(feeds) { feed in
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(feed.publisher)
                            Text(feed.url).font(.caption).foregroundColor(.secondary).textSelection(.enabled)
                        }
                        Spacer()
                        Button("삭제") { perform {
                            try file.remove(url: feed.url)
                            feeds = try file.list()
                            notice = "RSS를 삭제했습니다."
                        } }.buttonStyle(.borderless)
                    }
                }
                TextField("언론사 이름", text: $publisher)
                TextField("RSS 주소 (https://…)", text: $address)
                HStack {
                    Text(notice).font(.caption).foregroundColor(.secondary)
                    Spacer()
                    Button("RSS 추가") { perform {
                        try file.add(publisher: publisher, address: address)
                        feeds = try file.list()
                        publisher = ""; address = ""
                        notice = "저장했습니다. 다음 수집부터 반영됩니다."
                    } }
                }
            }.padding().tabItem { Label("뉴스 RSS", systemImage:"dot.radiowaves.left.and.right") }
            VStack(alignment: .leading, spacing: 12) {
                Text("토스증권 Open API").font(.headline)
                Text("WTS에서 발급받은 인증키를 입력하세요.").foregroundColor(.secondary)
                Text("Client ID")
                SecureField("Client ID", text:$client)
                Text("Client Secret")
                SecureField("Client Secret", text:$secret)
                HStack {
                    Text(keyNotice).font(.caption).foregroundColor(.secondary)
                    Spacer()
                    Button("키체인에 저장") { perform {
                        try storeKeys(id:client, secret:secret)
                        client = ""; secret = ""
                        keyNotice = "인증키를 저장했습니다."
                    } }
                }
                Spacer()
            }.padding().tabItem { Label("토스 인증키", systemImage:"key") }
        }
        .padding(12).frame(minWidth:530,minHeight:380)
        .onAppear { perform { feeds = try file.list() } }
        .alert("설정을 확인해 주세요", isPresented:$showError) { Button("확인") {} } message: { Text(error) }
    }
    @State private var keyNotice = ""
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
