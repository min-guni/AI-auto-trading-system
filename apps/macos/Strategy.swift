import SwiftUI

private struct BuySector:Identifiable {
    let id:String
    let name:String
    let count:Int
}

struct StrategyView:View {
    let project:URL
    @State private var symbolWeight = ""
    @State private var stockWeight = ""
    @State private var cashWeight = ""
    @State private var orderLimit = ""
    @State private var limitSectors = false
    @State private var selected:Set<String> = []
    @State private var sectors:[BuySector] = []
    @State private var search = ""
    @State private var ready = false
    @State private var saving = false
    @State private var loading = false
    @State private var sectorError = ""
    @State private var status = ""

    private func weightText(_ value:Any?) -> String {
        guard let raw = value as? String, let bp = Int(raw) else { return "" }
        return bp % 100 == 0 ? String(bp/100) : String(format:"%.2f",Double(bp)/100)
    }

    private func basisPoints(_ text:String) throws -> String {
        let cleaned = text.trimmingCharacters(in:.whitespacesAndNewlines)
        guard cleaned.range(of:#"^[0-9]{1,3}(\.[0-9]{1,2})?$"#,options:.regularExpression) != nil else {
            throw SettingsError("비중은 0~100% 사이 값을 소수점 둘째 자리까지 입력해 주세요.")
        }
        let parts = cleaned.split(separator:".")
        let whole = Int(parts[0]) ?? 0
        let fraction = parts.count == 2 ? (Int(parts[1]) ?? 0) * (parts[1].count == 1 ? 10 : 1) : 0
        let bp = whole * 100 + fraction
        guard bp <= 10000 else { throw SettingsError("비중은 100%까지 입력할 수 있습니다.") }
        return String(bp)
    }

    private func loadPolicy() async {
        do {
            let policy = try await settingsCommand(project:project,script:"trade",args:["policy"])
            guard let limits = policy["limits"] as? [String:Any] else { throw SettingsError("저장된 투자 설정을 읽을 수 없습니다.") }
            symbolWeight = weightText(limits["symbolBp"])
            stockWeight = weightText(limits["stocksBp"])
            cashWeight = weightText(limits["minCashBp"])
            let amount = limits["orderWon"] as? String ?? ""
            orderLimit = Int(amount).map { $0.formatted(.number.locale(Locale(identifier:"ko_KR"))) } ?? amount
            limitSectors = policy["buySectors"] is [String]
            selected = Set(policy["buySectors"] as? [String] ?? [])
            ready = true
            status = ""
        } catch { status = error.localizedDescription }
    }

    private func loadSectors() async {
        loading = true
        defer { loading = false }
        do {
            let response = try await settingsCommand(project:project,script:"trade",args:["sectors"])
            sectors = (response["sectors"] as? [[String:Any]] ?? []).compactMap { row in
                guard let id = row["id"] as? String, let name = row["name"] as? String,
                      let count = row["count"] as? Int else { return nil }
                return BuySector(id:id,name:name,count:count)
            }
            sectorError = ""
        } catch { sectorError = error.localizedDescription }
    }

    private func save() async {
        saving = true
        defer { saving = false }
        do {
            let amount = orderLimit.trimmingCharacters(in:.whitespacesAndNewlines).replacingOccurrences(of:",",with:"")
            guard amount.range(of:#"^[0-9]{1,16}$"#,options:.regularExpression) != nil else {
                throw SettingsError("주문당 한도를 원 단위 정수로 입력해 주세요.")
            }
            let limits = try ["symbolBp":basisPoints(symbolWeight),"stocksBp":basisPoints(stockWeight),
                              "minCashBp":basisPoints(cashWeight),"orderWon":amount]
            let sectorList:Any = limitSectors ? selected.sorted() as Any : NSNull()
            let data = try JSONSerialization.data(withJSONObject:["limits":limits,"buySectors":sectorList])
            _ = try await settingsCommand(project:project,script:"trade",args:["set-policy",String(decoding:data,as:UTF8.self)])
            status = "저장했습니다. 다음 자동매매 회차부터 적용됩니다."
        } catch { status = error.localizedDescription }
    }

    private let ink = Color(red:0.09,green:0.19,blue:0.38)

    var body:some View {
        ScrollView {
            VStack(alignment:.leading,spacing:18) {
                header
                if ready {
                    ViewThatFits(in:.horizontal) {
                        HStack(alignment:.top,spacing:16) {
                            limitsCard.frame(minWidth:296)
                            sectorCard.frame(minWidth:355)
                        }
                        VStack(spacing:16) {
                            limitsCard
                            sectorCard
                        }
                    }
                } else {
                    Panel {
                        if status.isEmpty { ProgressView("투자 전략을 불러오는 중") }
                        else {
                            Text(status).foregroundStyle(.secondary)
                            Button("다시 불러오기") { Task { await loadPolicy() } }
                        }
                    }
                }
            }.padding(26).frame(maxWidth:1040)
                .frame(maxWidth:.infinity,alignment:.top)
        }
        .safeAreaInset(edge:.bottom,spacing:0) {
            if ready {
                footer.padding(.horizontal,26).padding(.bottom,14)
                    .frame(maxWidth:1040).frame(maxWidth:.infinity)
                    .background(canvasColor)
            }
        }
        .background(canvasColor)
        .task { await loadPolicy() }
        .task { await loadSectors() }
        .disabled(saving)
    }

    private var header:some View {
        HStack(spacing:20) {
            VStack(alignment:.leading,spacing:8) {
                Text("투자 전략").font(.system(size:32,weight:.bold))
                    .accessibilityAddTraits(.isHeader)
                Text("자동매매의 주문 한도와 매수 범위를 정합니다.")
                    .font(.callout).foregroundStyle(.white.opacity(0.88))
            }
            Spacer()
            Image(systemName:"chart.pie.fill").font(.system(size:31,weight:.medium))
                .foregroundStyle(.white).frame(width:64,height:64)
                .background(.white.opacity(0.14),in:RoundedRectangle(cornerRadius:18))
                .accessibilityHidden(true)
        }
        .padding(24).foregroundStyle(.white)
        .background(LinearGradient(colors:[ink,Color(red:0.15,green:0.38,blue:0.77)],
                                   startPoint:.topLeading,endPoint:.bottomTrailing),
                    in:RoundedRectangle(cornerRadius:20))
    }

    private var footer:some View {
        Panel {
            HStack(spacing:16) {
                Text(status.isEmpty ? "저장한 설정은 다음 자동매매 회차부터 적용됩니다." : status)
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
                Spacer(minLength:8)
                if saving { ProgressView().controlSize(.small) }
                Button { Task { await save() } } label:{
                    Text("전략 저장").font(.callout.weight(.semibold)).foregroundStyle(.white)
                        .padding(.horizontal,18).padding(.vertical,10)
                        .background(brandBlue,in:RoundedRectangle(cornerRadius:9))
                }.buttonStyle(.plain).fixedSize()
            }
        }
    }

    private var limitsCard:some View {
        Panel {
            cardTitle("투자 한도",icon:"slider.horizontal.3")
            limitField("종목당 최대 비중",help:"종목별 목표 비중의 상한",unit:"%",value:$symbolWeight)
            limitField("전체 주식 최대 비중",help:"계좌에서 주식에 배정할 상한",unit:"%",value:$stockWeight)
            limitField("최소 현금 비중",help:"매수 후 남겨 둘 현금 비중",unit:"%",value:$cashWeight)
            limitField("주문당 최대 금액",help:"매수·매도 한 건에 적용",unit:"원",value:$orderLimit)
        }
    }

    private func cardTitle(_ title:String,icon:String) -> some View {
        Label(title,systemImage:icon)
            .font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
    }

    private func limitField(_ title:String,help:String,unit:String,value:Binding<String>) -> some View {
        VStack(alignment:.leading,spacing:8) {
            Text(title).font(.callout.weight(.semibold))
            HStack(spacing:8) {
                TextField(title,text:value).textFieldStyle(.plain).monospacedDigit()
                    .font(.system(size:19,weight:.semibold))
                Text(unit).foregroundStyle(.secondary).accessibilityHidden(true)
            }
            .padding(.horizontal,12).padding(.vertical,9)
            .background(canvasColor,in:RoundedRectangle(cornerRadius:9))
            Text(help).font(.caption).foregroundStyle(.secondary)
        }
    }

    private var sectorCard:some View {
        Panel {
            cardTitle("매수 섹터",icon:"square.grid.2x2")
            Picker("매수 범위",selection:$limitSectors) {
                Text("전체 허용").tag(false)
                Text("선택 섹터만").tag(true)
            }.pickerStyle(.segmented).labelsHidden()
            if limitSectors {
                sectorPicker
            } else {
                Text("국내 상장 종목 전체에서 매수 조건을 확인합니다.")
                    .foregroundStyle(.secondary).font(.callout)
            }
            Text("기존 보유 종목에는 매도 조건이 계속 적용됩니다.")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var sectorPicker:some View {
        let visible = sectors.filter { search.isEmpty || $0.name.localizedStandardContains(search) }
        let missing = selected.subtracting(sectors.map(\.id))
        VStack(alignment:.leading,spacing:8) {
            Text(selected.isEmpty ? "신규 매수 중지 · 선택한 섹터 없음" : "선택한 섹터 \(selected.count)개")
                .font(.callout.weight(.semibold)).foregroundStyle(selected.isEmpty ? .secondary : brandBlue)
            if !selected.isEmpty {
                let names = sectors.filter { selected.contains($0.id) }.map(\.name)
                let more = names.count > 4 ? " 외 \(names.count-4)개" : ""
                if !names.isEmpty {
                    Text(names.prefix(4).joined(separator:" · ")+more)
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        HStack(spacing:8) {
            Image(systemName:"magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
            TextField("업종 또는 테마 검색",text:$search).textFieldStyle(.plain)
            if !search.isEmpty {
                Button { search = "" } label:{ Image(systemName:"xmark.circle.fill") }
                    .buttonStyle(.plain).foregroundStyle(.secondary).accessibilityLabel("검색어 지우기")
            }
        }.padding(10).background(canvasColor,in:RoundedRectangle(cornerRadius:9))
        if loading { ProgressView("섹터 목록 불러오는 중").controlSize(.small) }
        if !sectorError.isEmpty {
            Text(sectorError).font(.caption).foregroundStyle(.secondary)
            Button("섹터 목록 다시 불러오기") { Task { await loadSectors() } }.disabled(loading)
        }
        if !loading && sectorError.isEmpty && !missing.isEmpty {
            Button("목록에 없는 선택 \(missing.count)개 정리") { selected.subtract(missing) }
        }
        if !visible.isEmpty {
            ScrollView {
                LazyVStack(alignment:.leading,spacing:5) {
                    ForEach(visible) { sector in
                        Toggle(isOn:Binding(get:{selected.contains(sector.id)},set:{ flag in
                            if flag { selected.insert(sector.id) } else { selected.remove(sector.id) }
                        })) {
                            HStack {
                                Text(sector.name)
                                Spacer()
                                Text("\(sector.count)종목").font(.caption).foregroundStyle(.secondary)
                            }
                        }.toggleStyle(.checkbox).padding(8)
                            .background(selected.contains(sector.id) ? brandBlue.opacity(0.11) : .clear,
                                        in:RoundedRectangle(cornerRadius:7))
                    }
                }
            }.frame(height:min(238,CGFloat(visible.count)*35))
        } else if !loading && sectorError.isEmpty {
            Text("일치하는 섹터가 없습니다.").foregroundStyle(.secondary)
        }
    }
}
