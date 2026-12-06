# 뉴스 수집과 종목 점수

macOS 터미널에서 RSS·Atom 기사를 수집하고, Codex의 기사 분석을 원문과 대조해 최근 24시간의 종목별 점수를 계산한다. Node.js 22.13 이상과 Python 3가 필요하다. XML과 HTML 파싱은 Python 표준 라이브러리를 사용한다. npm 패키지 설치는 필요 없다.

## 실행

프로젝트 폴더에서 다음 명령을 실행한다.

| 명령 | 결과 |
|---|---|
| `npm run settings` | macOS 설정 창에서 RSS 추가·삭제, 토스 인증키 입력·교체 |
| `npm test` | 외부 서비스 접속 없이 자동 테스트 실행 |
| `npm run news -- demo` | 고정 시각·가상 RSS·저장된 모델 응답으로 전체 흐름 재생. 삼성전자 발췌 점수 +0.75, 메모리 DB 사용 |
| `npm run news -- collect` | 설정한 피드를 한 번 수집하고 기사·수집 위치를 SQLite에 저장 |
| `npm run news -- analyze 3` | 최근 24시간 내 발행된 대기 사건을 최대 3건 분석 |
| `npm run news -- run 3` | 수집 후 최대 3건 분석 |
| `npm run news -- watch 3` | 수집과 분석을 반복. 한 회가 끝나면 5분 대기. Ctrl+C로 종료 |
| `npm run news -- scores` | 현재 유효한 종목별 평균 점수, 사건별 점수·인용·출처·판단 이유 출력 |
| `npm run news -- universe` | 종목 목록 출처, 갱신일, 시장별 상장법인 수 확인 |
| `npm run news -- history` | 기사 버전, 검토 대기 사유, 실패와 분석 이력 조회 |
| `npm run news -- unblock` | 로그인·실행 환경 문제를 해결한 후 차단된 분석을 대기열로 복귀 |
| `npm run news -- reanalyze 1` | 사건 1의 새 버전을 생성하고 기존 점수를 비활성화. 이후 analyze로 처리 |

실제 분석에는 `codex login`의 ChatGPT 로그인이 필요하다. 현재 CLI 어댑터는 로컬에서 확인한 `codex-cli 0.144.6`의 옵션을 대상으로 한다. 다른 버전은 차단 상태로 기록한다. 기본 DB 경로는 `~/Library/Application Support/news-paper-trading/news.sqlite`다. 다른 경로는 `NEWS_DB`, 다른 피드·종목 사전 JSON 경로는 `NEWS_CONFIG`로 지정한다.

## 프로그램 설정

`npm run settings`로 설정 창을 연다. macOS와 Apple 명령줄 개발 도구의 Swift가 필요하다. **뉴스 RSS** 탭에서 언론사 이름과 RSS 주소를 입력하고 **RSS 추가**를 누른다. 목록의 **삭제**를 누르면 해당 피드의 수집을 중단한다. 최초 목록에는 한국경제 증권 피드가 있다. 실행 중인 `news watch`는 다음 수집 주기에 변경된 목록을 읽는다.

기본 RSS 설정은 사용자 폴더의 `~/Library/Application Support/news-paper-trading/feeds.json`에 저장한다. `NEWS_CONFIG`가 지정된 경우 설정 창과 수집기는 해당 파일의 피드 목록을 사용한다. 토스 인증키는 macOS 키체인에 저장한다. 기존 키체인 설정과 환경변수도 지원하며, 직접 지정한 토큰이나 인증 환경변수가 우선한다.

## 점수 읽기

등록한 RSS를 수집하고 KRX KIND의 코스피·코스닥·코넥스 상장법인 전체에서 대상 회사를 찾는다. 회사별 대표 종목 코드를 사용한다. 한국 날짜 기준 하루 한 번 공식 목록을 받아 SQLite에 보관한다. `aliases`는 기사에서 쓰는 별칭을 추가한다. 기존 사용자 설정에 `stocks`가 있으면 그 사전을 사용한다. [KRX 상장법인목록](https://kind.krx.co.kr/corpgeneral/corpList.do?method=loadInitPage) · [한국경제 RSS](https://www.hankyung.com/feed)

Codex에는 기사와 함께 제목·본문에서 찾은 후보 회사와 제품명을 전달한다. 본문을 읽을 수 없으면 RSS 발췌를 사용하고 유효 신뢰도 상한을 75로 둔다. 제목만 있는 기사는 열람용으로 보존한다.

- **회사 직접 신호**는 해당 회사의 공급계약·수주·실적 등을 원문 인용으로 검증한다. 사건 점수는 방향(−1·0·+1) × 강도(0~100) × 유효 신뢰도(70~100)다.
- **섹터 신호**는 회사명이 없어도 제품 전체의 수요·주문·발주 증감을 확인할 수 있는 문장이 있으면 공급사에 반영한다. KIND에서 제조업체가 주요제품으로 명시한 품목과 기업 자료로 확인한 공급 관계를 사용한다. 예를 들어 “HBM 주문이 증가했다.”의 강도 100·유효 신뢰도 80이면 HBM 공급사별로 +0.24를 반영한다. 원문 점수 +0.80에 모의 정책 가중치 30%를 적용한 값이다. 감소는 반대 부호를 적용한다. 주가 상승이나 수요 전망만 있는 기사는 섹터 가점 대상에서 제외한다.
- **종목 최종 점수**는 최근 24시간의 직접 점수 평균과 가중 섹터 점수 평균을 더해 −1~+1로 제한한 값이다. 같은 사건에서는 종목당 한 번만 반영한다. 같은 제품에 대한 직접 근거가 유효한 동안 해당 종목의 섹터 점수는 제외하고, 동일 제품·동일 인용의 반복 보도도 한 번만 센다. 한 기사에서 한 종목의 서로 다른 제품 신호가 상충하면 그 기사의 섹터 점수를 보류한다.

`npm run news -- scores`에서 `directMean`, `sectorAdjustment`, `mean`으로 점수 구성을 확인한다. 섹터 근거에는 제품 ID, 원문 인용, 공급 관계 출처와 적용 가중치가 들어간다. 빈 배열이면 현재 유효한 검증 신호가 없다. 기사별 판단과 검토 대상은 `npm run news -- history`에 남는다.

전재는 현재 또는 과거 버전에서 본문·발췌가 동일하고 제목이 같거나 제한적인 편집 문구만 다른 경우에 묶는다. 서로 다른 문장으로 보도한 같은 사건은 별도로 남을 수 있다. 사전이 바뀌면 이전 사전의 점수는 조회에서 제외하고 다음 분석 시 최근 24시간의 해당 완료 사건을 새 버전으로 다시 처리한다.

## 비중 계산 미리보기

`npm run preview`는 SQLite의 뉴스 점수, 토스증권 현재가, 로컬 모의 잔고로 계산한다. 최초 모의 잔고는 현금 1,000만원·보유 0주다. 각 종목은 같은 잔고에서 독립적으로 계산하며 미리보기는 잔고를 읽기만 한다. 다른 잔고를 적용하려면 `PAPER_ACCOUNT`에 `{"cashWon":"9600000","positions":{"005930":"5"}}` 형식의 로컬 JSON 파일 경로를 지정한다.

토스증권 WTS에서 Open API 키를 발급하고 호출할 IP를 등록한다. 프로젝트에서 `npm run settings`를 실행하고 **토스 인증키** 탭에 Client ID와 Client Secret을 입력한 뒤 **키체인에 저장**을 누른다. 새로 입력한 키는 다음 토큰 발급에 사용한다. macOS가 키체인 접근 허용을 요청할 수 있다. 이미 발급된 토큰을 사용하려면 프로세스에 `TOSS_ACCESS_TOKEN`을 제공한다. 키로 새 토큰을 발급하면 토스가 같은 클라이언트의 이전 토큰을 만료시킨다. [토스증권 Open API](https://developers.tossinvest.com/docs/market-data)

```sh
npm run news -- run 10
npm run preview
npm run preview -- live 005930
```

`brokerQuote`는 증권사가 반환한 가격·통화·데이터 시각이다. 오래된 종가나 시각 누락은 `quoteReason`에 표시하고 비중 산정에서 제외한다. 기본 목록은 유효 점수가 있거나 보유 중인 종목이다. 종목을 지정하면 뉴스 근거가 없는 경우에도 해당 종목의 시세와 관망 사유를 확인할 수 있다. 고정 예시는 `npm run preview -- demo`로 재생한다.

저장 파일로 과거 시점의 판단을 재생하려면 다음처럼 실행한다. 계좌 파일에는 기준 시각(`asOf`), 그 시각의 종목별 원화 시세(`marks`), 현금과 보유 수량(`account`)을 넣는다. 형식은 `fixtures/preview-account.json`에서 확인할 수 있다.

```sh
npm run --silent news -- scores > scores.json
npm run preview -- scores.json account-and-marks.json 005930
```

점수 파일은 뉴스 엔진이 내보낸 시점의 활성 사건을 담는다. 재생 시점 기준 최근 24시간의 사건별 정수 점수로 다시 계산하므로, 현재 상태를 보려면 점수를 새로 내보내고 같은 시점의 계좌·시세 파일을 사용한다. `limits`에 `symbolBp`, `stocksBp`, `minCashBp`, `orderWon`을 지정해 기본 정책을 바꿀 수 있다. 큰 정수는 JSON에서 십진 문자열로 입력한다.

| 출력 | 읽는 법 |
|---|---|
| `action`, `reason` | BUY 매수, SELL 매도, HOLD 관망과 그 사유 |
| `targetBp`, `targetShares` | 목표 비중(100bp = 1%)과 목표 보유 수량. 중립·근거 없음은 null, 매도 목표는 0 |
| `orderShares`, `orderWon` | 이번 미리보기의 정수 수량과 원화 금액 |
| `projected.cashWon`, `projected.heldShares` | 표시 가격으로 이번 수량을 거래했을 때의 예상 현금과 대상 종목 잔여 수량 |
| `limits`, `budget`, `bindingLimits` | 정책값, 매수 시 한도별 가용 금액, 이번 수량을 결정한 제약 |
| `equityWon`, `valuationReason`, `unvalued` | 총자산, 미산출 사유, 시세가 없거나 유효 시간을 벗어난 보유 종목 |

## 모의 매매

같은 SQLite에 주문, 접수번호, 누적 체결, 현금·수량, 종목별 잔여 원가·누적 실현손익, 상태 이력을 저장한다. 최초 잔고는 1,000만 원이다. 현재 주문 어댑터는 유효한 원화 지정가 주문을 지정 가격으로 전량 모의 체결한다. 수수료와 세금은 0원이다. 주문 가능 금액·수량은 미완료 주문의 잔여 예약분을 제외해 계산한다. 매매의 원장은 SQLite이며 `PAPER_ACCOUNT` 파일은 미리보기 전용이다.

```sh
npm run trade -- submit my-buy-001 005930 BUY 15 80000
npm run trade -- receipt my-buy-001
npm run trade -- account
npm run trade -- orders
npm run trade -- resume
```

수동 주문은 인자로 지정한 가격을 사용한다. 예시의 첫 명령은 현재 모의 계좌에 기록된다. 같은 ID·같은 입력으로 다시 실행하면 기존 결과가 반환된다. 새로운 주문에는 새로운 ID를 사용한다.

자동 모의 매매는 두 터미널에서 실행한다. 첫 번째가 실제 RSS·Codex 점수를 갱신하고, 두 번째가 미완료 주문을 복구한 뒤 최신 점수·토스 정규장 일정·현재가로 수량을 계산한다.

```sh
npm run news -- watch 10
npm run trade -- watch
```

`trade run`은 한 번 실행한다. `trade watch`는 각 회차가 끝나면 15초 뒤 다시 실행한다. 같은 종목의 같은 유효 신호 목록은 한 번만 주문한다. 신호 목록이 바뀌면 새 잔고와 시세로 재산정한다. 매수 시 대상과 모든 보유 종목이 한 응답에 들어와야 한다. 프로세스를 다시 시작할 때 같은 DB 경로를 사용한다.

### 접수와 체결 결과

`OrderEngine(store, broker)`에서 어댑터를 주입한다. 기본값은 `src/adapters/paper-broker.js`의 `paperBroker`다. 아래 세 메서드는 주문과 `{signal}`을 받는다. 외부 대기 시간은 호출당 12초다.

| 메서드 | 책임 |
|---|---|
| `submit(order)` | 영속화한 `order.id`를 고객 주문 ID로 보내고 `{orderId}`를 반환한다. 확정 거절이면 `{status:'REJECTED',reason}`을 반환한다. |
| `recover(order)` | 접수 응답 유실 또는 프로세스 종료 후 **같은 고객 주문 ID**의 접수를 대조한다. 원주문 확인 또는 공급자가 보장하는 멱등 재전송으로 접수번호를 복구한다. 결과가 불명확하면 오류를 반환해 복구 대기를 유지한다. |
| `report(order)` | 저장된 `remote_id`로 누적 체결 결과 `{orderId,status,shares,won}`을 반환한다. 수량과 원화 대금은 정수 문자열이며 상태는 OPEN, PARTIAL, FILLED, CANCELLED, REJECTED 중 하나다. |

접수 전 READY, 접수 호출 직전 SUBMITTING, 접수번호 저장 후 OPEN으로 전이한다. OPEN·PARTIAL 주문은 체결 조회부터 이어간다. 미확정 오류는 재시도 시각과 함께 기록하고, 연속 실패 시 대기를 최대 60초까지 늘린다. 비정상 종료로 남은 작업 소유권은 30초 후 회수된다. 체결 증가분·잔고·원가·손익·영수증을 한 SQLite 트랜잭션에서 반영한다. 체결 조회가 반복되어도 같은 누적 체결에는 추가 회계 처리가 발생하지 않는다.

토스 실거래 어댑터는 고객 주문 ID와 계좌를 고정하고 주문 생성 응답의 서버 주문 ID를 보관해야 한다. 체결 내역을 엔진의 누적 수량·대금으로 변환하고, 재시작 시 주문 상세 조회로 이벤트 누락을 대조해야 한다. 실거래 연결 시에는 해당 계좌의 실제 잔고·수수료 및 거래 원장 대조가 추가로 필요하다. [토스증권 공식 주문·체결 계약](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)
