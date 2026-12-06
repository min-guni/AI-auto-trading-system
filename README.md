# 뉴스 기반 주식 모의매매

macOS에서 RSS 뉴스를 수집하고 Codex로 기사 근거를 분석해 국내 상장 종목의 점수를 계산하는 프로그램이다. 뉴스 점수와 토스증권 현재가로 매수·매도·관망을 판단하며, 모의 주문과 잔고를 로컬 SQLite에 저장한다. **토스 연동은 현재가와 정규장 일정 조회에 사용한다. 실계좌 주문과 잔고 연동은 후속 구현 범위다.**

## 1. 설치와 첫 실행

### macOS 앱으로 열기

`news-paper-trading-mac.zip`을 Finder에서 풀고 **뉴스 모의매매.app**을 더블클릭한다. 앱은 Apple Silicon과 Intel의 macOS 13 이상을 대상으로 한다. 아래 표의 Node.js와 Python 3가 설치되어 있어야 하며, 실제 분석에는 Codex CLI 로그인, 시세 조회에는 토스 인증키가 필요하다. Finder에서 시작한 앱은 일반적인 Node.js 설치 위치인 `/opt/homebrew/bin`, `/usr/local/bin`과 시스템 경로에서 실행 도구를 찾는다.

- **내 자산**에서 모의 계좌의 현금, 보유 수량, 평균단가, 평가손익과 누적 실현손익을 확인한다. 처음에는 로컬 잔고를 읽는다. **시세로 평가**를 누르면 보유 종목의 토스 현재가를 조회한다. 평가에 필요한 시세가 없거나 오래됐으면 해당 종목과 계좌 합계에 미산출을 표시한다.
- **뉴스 분석**에서 피드별 마지막 수집 시각과 오류, 최근 24시간 종목 점수, 기사별 분석 근거와 원문을 확인한다. 한 번 분석하거나 자동 수집을 시작할 수 있다.
- **모의 주문**에서 종목 코드를 입력하고 **미리보기**를 누른다. 방향·목표 비중·수량·금액을 확인한 뒤 **미리본 모의 주문 실행**을 누른다. 주문 내역을 펼쳐 영수증과 전후 잔고를 확인한다. **예제 보기**는 고정 데이터로 동작한다.
- **설정**에서 RSS, 토스 키와 기사 보관 기간을 관리한다. **작업 기록**에서는 자세한 실행 출력을 확인한다. 창을 닫으면 앱에서 시작한 반복 실행이 중지된다.

### 터미널에서 실행하기

프로젝트 폴더를 준비한다. ZIP으로 받았다면 Finder에서 압축을 풀고, 터미널에서 압축을 푼 폴더로 이동한다. 아래는 다운로드 폴더에서 풀었을 때의 예시다. 폴더 이름은 실제 이름에 맞춘다.

```sh
cd ~/Downloads/AI-auto-trading-system
ls package.json
```

| 필요한 도구 | 용도 |
|---|---|
| Node.js 22.13 이상과 npm | 터미널 명령과 내장 SQLite 실행 |
| Python 3 | RSS·Atom XML, 기사 HTML, KRX 상장법인 목록 읽기 |
| Apple 명령줄 개발 도구의 Swift | macOS 설정 창과 관련 테스트 실행 |
| 도구 제한 옵션을 지원하는 Codex CLI와 ChatGPT 로그인 | 실제 기사 분석 |
| 토스증권 Open API 인증키 | 현재가 미리보기와 자동 모의매매 |

`node --version`, `npm --version`, `python3 --version`으로 설치 여부를 확인한다. Swift 개발 도구가 없다면 `xcode-select --install`을 실행한다. 프로젝트의 Node.js 코드는 내장 모듈을 사용하므로 프로젝트 폴더에서 별도 `npm install`은 필요 없다. [Node.js 공식 다운로드](https://nodejs.org/en/download)

먼저 아래 명령으로 키나 계정 연결 없이 프로젝트를 확인한다.

```sh
npm run news -- demo
npm run preview -- demo
npm test
```

- `news -- demo`는 저장된 기사·모델 응답을 재생해 삼성전자(005930)의 **+0.75** 점수를 출력한다. 데모의 DB는 실행 중에만 메모리에 존재한다.
- `preview -- demo`는 예제 계좌로 **삼성전자 15주 매수**, **SK하이닉스 20주 매도**, **현대차 관망**을 출력한다.
- `npm test`는 실제 토스 인증키나 Codex 로그인 없이 수집, 점수, 한도 계산, 주문 복구를 검증한다.

앱과 CLI는 같은 DB를 사용하는 동안 하나의 로컬 Node 엔진으로 요청을 보낸다. 사용자 전용 Unix 소켓과 OS 파일 잠금으로 엔진을 선택하며 마지막 요청이 끝나고 90초 동안 유휴 상태면 종료된다. 다음 실행은 저장된 SQLite 계좌·주문 상태에서 이어진다.

## 2. 실제 뉴스와 토스 시세 연결

### Codex 로그인

아래 명령으로 프로젝트가 검증한 CLI 버전을 설치하고 ChatGPT 계정으로 로그인한다.

```sh
npm install -g @openai/codex@0.144.6
codex --version
codex login
codex login status
```

위 명령은 확인에 사용한 CLI 버전을 설치한다. 분석기는 설치 버전의 도구 차단 옵션과 ChatGPT 로그인을 실행 전에 검사한다. 모델은 현재 계정에서 CLI가 선택하는 기본 모델을 사용하며, 분석 실행 시 개인 Codex 설정을 건너뛴다. [Codex CLI 공식 안내](https://developers.openai.com/codex/cli)

### 뉴스 RSS와 토스 인증키 입력

```sh
npm run settings
```

1. **뉴스 RSS** 영역에 언론사 이름과 RSS·Atom 피드 주소를 입력하고 **RSS 추가**를 누른다. 기본 피드는 한국경제 증권이다. 목록의 **삭제**를 누르면 이후 수집에서 해당 피드를 제외한다. 실행 중인 `news watch`는 다음 회차에 변경을 읽는다.
2. **토스증권 연결** 영역을 사용하려면 먼저 토스증권 WTS에서 Open API 키를 발급받고 호출할 공인 IP를 등록한다. **Client ID**와 **Client Secret**을 입력해 **검증 후 저장**을 누른다. 인증·기준 종목의 원화 시세·장 일정 조회에 성공하면 새 값을 저장한다. 기존 키는 다시 입력할 필요 없이 **저장된 키 연결 확인**으로 점검한다. 장이 닫혔거나 주문용 시세가 오래됐으면 연결 성공과 시세 대기를 구분한다. **키 삭제**는 이 Mac의 키체인에 저장한 값을 지운다. macOS의 키체인 접근 확인이 뜨면 사용 중인 계정에서 접근을 허용한다. [토스증권 Open API](https://developers.tossinvest.com/docs/market-data)

피드 주소를 추가하면 해당 주소의 호스트가 본문 조회 대상으로 등록된다. 기사 페이지가 다른 호스트에 있거나 그 페이지의 접근 정책상 본문을 읽지 못하면 RSS 발췌를 사용한다. 피드별 `articleHosts`는 JSON 설정에서 변경할 수 있다.

### 연결 확인

```sh
npm run news -- universe
npm run news -- run 3
npm run news -- scores
npm run preview -- live 005930
```

`universe`는 KIND 목록의 출처와 한국 날짜 기준 갱신일, 시장별 상장법인 수를 출력한다. `run 3`은 피드를 한 번 수집하고 대기 사건을 최대 3건 처리한다. `scores`는 현재 유효한 신호를 보여 준다. 종목을 지정한 미리보기는 뉴스 점수가 없어도 시세와 관망 사유를 확인할 수 있다.

## 3. 뉴스 점수 읽는 법

기본 사전은 KRX KIND의 코스피·코스닥·코넥스 상장법인과 대표 종목 코드를 사용한다. 한국 날짜 기준 하루 한 번 목록을 갱신한다. 설정의 `aliases`에 기사에서 쓰는 회사 별칭을 추가할 수 있다. 사용자 설정에 `stocks`가 있으면 해당 종목 사전으로 대체한다. [KRX 상장법인목록](https://kind.krx.co.kr/corpgeneral/corpList.do?method=loadInitPage)

운영 모드에서는 발행 시각과 본문 또는 발췌가 있는 대기 기사를 Codex가 읽는다. 회사명·업종 단어·정해진 사건 표현의 일치 여부로 분석 대상을 고르지 않는다. `aliases`는 자주 쓰는 표기를 후보 단서로 등록하는 선택 설정이다. 예를 들어 기사에 공식 회사명이나 종목코드가 없어도 제목의 제품 설명과 본문의 사건을 함께 읽어 회사를 찾을 수 있다.

기사 분석과 검증 호출을 분리한다. 첫 호출이 제안한 회사·제품·업종을 KIND 자료에 연결한다. 두 번째 호출은 기사 전체와 해당 회사의 공식명·사업 정보를 받아 사실의 주체, 방향과 영향의 근거를 다시 판단한다. 두 호출의 인용은 제목·본문에서 실제로 존재하는지 프로그램이 확인한다. 기사에서 확인할 수 없는 관계는 `NEEDS_REVIEW`로 보관한다. 앱의 **분석 이력** 또는 `npm run news -- history`에서 제안과 판정 이유를 볼 수 있다.

- **회사 직접 신호**는 기사 속 사건과 해당 회사의 연결을 검증한다. 사건 점수는 `방향(−1, 0, +1) × 강도(0~100) × 유효 신뢰도(70~100)`다. 발췌만 사용하면 유효 신뢰도는 최대 75다.
- **섹터 신호**는 기사에 나온 정책·수요·공급·가격·비용·기술 등과 실제 사업의 연결을 검증한다. KIND의 제조업·비제조업 업종, 주요제품 및 [기업 제품 자료 목록](config/sectors.json)을 사용한다. 예를 들어 HBM 주문 증가 신호가 +0.80이면 **가중치 30%**를 적용해 삼성전자와 SK하이닉스에 각각 +0.24를 반영한다.
- **최종 점수**는 최근 24시간의 회사 직접 점수 평균과 가중 섹터 점수 평균을 더해 −1~+1로 제한한 값이다. 같은 사건에서 종목당 한 번만 반영한다. 같은 제품의 직접 근거가 유효한 동안 해당 종목의 섹터 근거를 제외한다. 같은 제품과 인용의 반복은 한 번만 반영하며 한 기사에서 같은 종목의 여러 제품 신호가 상충하면 해당 기사에서 그 종목의 섹터 점수를 보류한다.

| `news -- scores` 출력 | 뜻 |
|---|---|
| `symbol` | 종목 코드 |
| `directMean`, `sectorAdjustment`, `mean` | 회사 직접 점수 평균, 가중 섹터 점수 평균, 최종 점수 |
| `band` | `POSITIVE`는 매수 검토, `NEGATIVE`는 목표 0% 매도 검토, `HOLD`는 관망 |
| `evidence` | 반영한 사건, 기사 URL, 원문 인용, 판단 이유와 불확실성 |
| `sourceType`, `sector`, `relationSource`, `weightPercent` | 직접·섹터 구분, 섹터 제품 ID, 공급 관계 출처, 가중치 |

`scores`가 `[]`이면 현재 집계할 검증 근거가 없다는 뜻이다. **발행 시각이 없거나 제목만 확보된 기사**, **검증을 통과하지 못한 기사**, **24시간이 지난 기사**는 점수에 들어가지 않는다. `npm run news -- history`에서 기사와 분석 상태를 확인할 수 있다. 종목·제품 사전이 바뀌면 이전 사전의 점수는 조회에서 제외하고 다음 분석 시 최근 24시간의 해당 완료 사건을 새 버전으로 처리한다.

## 4. 목표 비중과 투자 한도 조절

**점수 +0.20 이상**이면 매수 검토, **−0.20 이하**이면 목표 비중 0%로 매도 검토한다. 그 사이이거나 유효한 근거가 없으면 관망한다. 매수 목표는 **종목당 최대 비중 × 최종 점수**를 bp 단위로 내린 값이다. 종목 한도가 10%이고 점수가 +0.80이면 목표 비중은 **8%**다.

프로젝트의 [config/news.json](config/news.json)에 기존 `feeds`, `aliases`와 같은 단계의 `limits` 객체를 추가한다. `NEWS_CONFIG`를 설정해 실행 중이면 그 파일을 수정한다. 아래는 설정 파일 전체의 예시이며, 이미 등록한 피드와 별칭은 현재 값으로 유지하면 된다. `limits`에서 생략한 항목은 기본값을 사용한다.

```json
{
  "feeds": [
    {
      "publisher": "한국경제",
      "url": "https://www.hankyung.com/feed/finance",
      "articleHosts": ["www.hankyung.com"]
    }
  ],
  "aliases": {
    "000660": ["에스케이하이닉스"],
    "005380": ["현대차"],
    "035420": ["네이버"]
  },
  "limits": {
    "symbolBp": 1000,
    "stocksBp": 7000,
    "minCashBp": 3000,
    "orderWon": 1000000
  }
}
```

| 설정 키 | 기본값 | 적용 |
|---|---:|---|
| `symbolBp` | 2,000bp · 20% | 종목당 목표 비중을 계산하는 상한 |
| `stocksBp` | 8,000bp · 80% | 매수 후 전체 주식 평가액의 상한 |
| `minCashBp` | 2,000bp · 20% | 매수 후 남겨 둘 최소 현금 비중 |
| `orderWon` | 2,000,000원 | 자동 매수·매도 한 건의 최대 금액 |

100bp는 1%다. 비중은 0~10,000 사이의 정수 bp, 금액은 0 이상의 정수 원으로 입력한다. 변경값은 시세 미리보기와 자동 모의매매의 다음 실행에서 적용된다. 보유 수량이 새 목표 이상이면 추가 매수를 멈춘다. 자동 매도는 −0.20 이하 신호를 기준으로 한다. 섹터 가중치 30%와 매매 점수 경계 ±0.20은 코드의 정책값이며, 별도의 가격·거래량 퀀트 전략은 현재 범위 밖이다.

## 5. 주문 전 미리보기

```sh
npm run preview
npm run preview -- live 005930
```

미리보기는 SQLite의 최신 뉴스 점수, 토스증권 현재가, 로컬 모의 잔고로 계산한다. 각 종목은 같은 잔고에서 독립적으로 계산한다. 전체 미리보기의 기본 대상은 유효 점수가 있거나 보유 중인 종목이다.

| 출력 | 읽는 법 |
|---|---|
| `action`, `reason` | 매수 `BUY`, 매도 `SELL`, 관망 `HOLD`와 사유 |
| `targetBp`, `targetShares` | 목표 비중과 목표 보유 수량. 중립·근거 없음은 `null`, 매도 목표는 0 |
| `orderShares`, `orderWon` | 이번 주문의 예상 수량과 원화 금액. 한도 안에서 1주를 충족하지 못하면 0 |
| `bindingLimits`, `budget` | 이번 수량을 제한한 조건과 매수 가용액 |
| `brokerQuote`, `quoteReason` | 토스 현재가·통화·시각과 해당 시세를 사용할 수 없는 이유 |
| `equityWon`, `valuationReason`, `unvalued` | 총자산, 평가 누락 사유, 시세가 없거나 유효하지 않은 보유 종목 |
| `projected` | 이번 주문을 체결했다고 가정한 현금과 대상 종목 보유 수량 |

매수는 대상 종목과 모든 보유 종목의 시세로 총자산을 평가한다. 대상 시세가 유효하지 않거나 보유 종목 시세가 빠지면 매수를 보류한다. 목표 0% 매도는 대상 종목 시세와 보유 수량, 주문당 한도만으로 계산한다. 다른 보유 종목 시세가 빠지면 총자산은 미산출로 표시한다. 기준 시각보다 60초 넘게 오래된 시세는 계산에서 제외된다.

### 저장 데이터로 실행하기

아래 명령은 저장소에 있는 점수·시세 파일로 삼성전자 예제를 재생한다. 토스 호출 없이 매수 15주를 확인할 수 있다.

```sh
npm run preview -- fixtures/preview-scores.json fixtures/preview-account.json 005930
```

내 데이터를 재생하려면 `npm run --silent news -- scores > scores.json`으로 점수를 저장한다. [예제 계좌 파일](fixtures/preview-account.json) 형식에 맞춰 기준 시각 `asOf`, 같은 시점의 원화 시세 `marks`, 현금과 보유 수량 `account`를 입력하고 두 파일을 `preview`에 넘긴다. 재생 시각을 기준으로 24시간 안의 사건만 계산한다. 계좌·시세 파일에서 `limits`를 지정하면 해당 재생의 한도를 바꿀 수 있다.

실제 시세를 조회하면서 잔고만 바꿔 보려면 `{"cashWon":"9600000","positions":{"005930":"5"}}` 형식의 JSON 파일을 준비하고 `PAPER_ACCOUNT=./my-preview-account.json npm run preview -- live 005930`을 실행한다. 이 파일은 미리보기 입력 전용이며 주문에 쓰이는 잔고는 SQLite에서 관리한다.

## 6. 모의 주문과 자동 실행

최초 모의 계좌는 **현금 1,000만 원, 보유 0주**다. 기본 주문 어댑터는 접수된 지정가 주문을 그 가격에 전량 모의 체결한다. 수수료와 세금은 0원으로 계산한다.

### 수동 주문으로 체결 확인

아래 예제는 별도의 임시 DB에서 삼성전자 15주를 주당 80,000원에 모의 매수한다. 주문 영수증의 상태는 `FILLED`, 계좌의 현금은 8,800,000원이다.

```sh
(
  practice_dir="$(mktemp -d)"
  export NEWS_DB="$practice_dir/paper.sqlite"
  npm run trade -- submit my-buy-001 005930 BUY 15 80000
  npm run trade -- receipt my-buy-001
  npm run trade -- account
)
```

수동 주문은 입력 가격을 사용하고 사용 가능한 현금 또는 보유 수량을 검사한다. 종목 비중 등 위의 자동매매 한도는 자동 주문과 미리보기에서 적용한다. 같은 주문 ID와 같은 내용을 다시 보내면 기존 결과를 조회하거나 미완료 주문을 이어간다. 새 주문에는 새 ID를 사용한다. 수동 매도는 `BUY` 대신 `SELL`로 입력한다.

### 저장한 미리보기에서 주문 실행

```sh
npm run trade -- draft 005930
npm run trade -- execute 미리보기_ID
```

첫 명령이 출력한 `id`를 두 번째에 넣는다. 앱에서는 **실행용 미리보기**와 **모의 주문 실행**으로 같은 흐름을 사용할 수 있다. 실행 시 정규장과 계좌·한도·유효 신호를 재확인한 뒤 주문용 현재가를 한 번 조회해 수량을 다시 계산한다. 같은 ID로 재호출하면 진행 상태나 저장된 결과를 반환한다. 새 조건으로 주문하려면 새 미리보기를 만든다.

### 자동 모의매매 켜기

터미널 창 두 개를 열고 각각 프로젝트 폴더로 이동한다. 두 창은 같은 `NEWS_DB` 경로를 사용한다. 별도로 지정하지 않으면 두 창 모두 기본 DB를 쓴다.

| 첫 번째 터미널 | 두 번째 터미널 |
|---|---|
| `npm run news -- watch 10` | `npm run trade -- watch` |
| RSS 수집과 Codex 분석을 실행하고, 한 회가 끝나면 5분 대기 | 미완료 주문을 먼저 처리하고 자동 주문을 검토한 뒤 15초 대기 |

자동 주문은 한국 정규장과 유효 시세를 확인한다. 동일 종목의 동일 유효 신호 목록은 한 번만 주문한다. 한 회만 실행하려면 두 번째 창에서 `npm run trade -- run`을 사용한다. `Ctrl+C`로 종료할 수 있고, 맥이 잠들거나 터미널 프로세스가 종료되면 반복 실행도 멈춘다.

### 주문 상태 확인과 복구

| 명령 | 확인할 수 있는 내용 |
|---|---|
| `npm run trade -- account` | 현금, 종목별 보유 수량, 잔여 원가와 누적 실현손익 |
| `npm run trade -- orders` | 전체 주문과 현재 상태, 누적 체결 수량·금액 |
| `npm run trade -- receipt my-buy-001` | 해당 주문의 접수·체결·실패 상태 이력. 주문 ID를 실제 값으로 바꾼다. |
| `npm run trade -- resume` | 같은 DB의 미완료 주문만 한 차례 복구 |

주문은 `READY`에서 시작해 접수 요청 중 `SUBMITTING`, 접수 확인 후 `OPEN`, 이후 체결 상태로 바뀐다. 접수 응답이 끊기면 같은 고객 주문 ID로 조회하거나 복구한다. 접수번호가 이미 있으면 체결 조회부터 재개한다. 오류가 계속되면 재시도 간격이 최대 60초까지 늘어날 수 있고, 비정상 종료로 진행 중이던 작업은 선점 시간이 끝난 뒤 재개한다. 동일한 누적 체결 응답이 여러 번 와도 체결 증가분만 잔고에 반영한다.

## 7. 데이터 위치와 문제 해결

| 항목 | 기본 위치 또는 설정 |
|---|---|
| 뉴스·점수·모의 잔고·주문 SQLite | `~/Library/Application Support/news-paper-trading/news.sqlite`. `NEWS_DB`로 다른 파일을 지정할 수 있다. |
| 설정 창에서 편집한 RSS | `~/Library/Application Support/news-paper-trading/feeds.json`. 기본 설정 위에 피드 목록만 덮어쓴다. |
| 종목 별칭·한도 등 | [config/news.json](config/news.json). `NEWS_CONFIG`를 지정하면 설정 창과 CLI 모두 그 파일을 읽는다. |
| 토스 인증 정보 | macOS 키체인. 터미널에서는 `TOSS_ACCESS_TOKEN` 또는 `TOSS_CLIENT_ID`와 `TOSS_CLIENT_SECRET`으로 제공한 값이 우선한다. |

| 증상 | 확인 방법 |
|---|---|
| `CODEX_SETUP_REQUIRED`, `CODEX_UNVERIFIED_VERSION` | 실행하는 터미널에서 `codex --version`을 확인한다. 필요한 도구 차단 옵션을 지원하는 CLI를 사용한다. 이 문서의 설치 예제 버전에서 확인했다. |
| `CODEX_CHATGPT_LOGIN_REQUIRED`, `CODEX_AUTH_OR_LIMIT` | `codex login status`로 로그인 상태를, ChatGPT에서 Codex 사용량을 확인한다. 원인을 해결한 뒤 `npm run news -- unblock`, `npm run news -- analyze 3` 순서로 실행한다. |
| `scores`가 `[]` | `npm run news -- history`에서 발행 시각, 기사 입력, 검증 상태와 오류를 확인한다. `npm run news -- collect`는 분석 없이 피드 수집만 확인한다. |
| 토스 `HTTP 401` / `HTTP 403` | 401이면 키·토큰을, 403이면 등록한 공인 IP와 API 권한을 확인한다. `HTTP 429`는 조회 제한 응답이다. |
| 미리보기가 관망이거나 자동 주문 `orders`가 비어 있음 | 미리보기의 `reason`, `quoteReason`, `unvalued`를 먼저 확인한다. 자동 주문은 정규장, 이미 주문한 신호인지, 미완료 주문이 있는지도 확인한다. |
| 재실행했는데 기존 주문이 보이지 않음 | 두 터미널이 같은 프로젝트 설정과 같은 `NEWS_DB`를 쓰는지 확인한다. `trade -- orders`와 `trade -- receipt`로 저장 상태를 확인한다. |

새 분석에서 이전 버전이 유효 신호를 만들지 못한 최근 사건도 재검토한다. 특정 기사를 직접 다시 검토하려면 `history`에서 사건 ID를 찾은 뒤 `npm run news -- reanalyze 1`의 1을 그 ID로 바꾼다. 이 명령은 사건의 새 버전을 만들고 이전 점수를 비활성화한다. 이어서 `npm run news -- analyze 3`으로 대기 중인 기사를 처리한다.

## 8. 코드와 주문 어댑터

| 경로 | 역할 |
|---|---|
| [apps/cli](apps/cli) · [apps/macos](apps/macos) | 터미널 명령과 RSS·인증키 설정 창 |
| [src/news](src/news) · [src/engines/analysis](src/engines/analysis) | 수집, 종목 사전, Codex 분석 결과 검증과 점수 |
| [src/engines/allocation](src/engines/allocation) | 뉴스 점수와 계좌·시세 스냅숏에서 주문 수량을 계산하는 순수 함수와 현재가 연결 |
| [src/engines/trading](src/engines/trading) · [src/adapters/paper-broker.js](src/adapters/paper-broker.js) | 자동 주문, 주문 상태 저장, 복구, 모의 체결 |
| [news-paper-trading-design.md](news-paper-trading-design.md) | 정책 산식, 시세 검증, 체결·원장 설계 |

`OrderEngine(store, broker)`는 주문 어댑터를 주입받는다. 기본값은 `paperBroker`다. 각 호출은 주문과 `{ signal }`을 받으며 대기 제한은 12초다.

| 메서드 | 계약 |
|---|---|
| `submit(order)` | 저장된 고객 주문 ID로 요청하고 `{ orderId }`를 반환한다. 확정 거절은 `{ status: 'REJECTED', reason }`으로 반환한다. |
| `recover(order)` | 같은 고객 주문 ID로 접수를 대조해 주문 ID를 복구한다. 조회나 증권사가 보장하는 멱등 재전송을 사용할 수 있다. 판단할 수 없으면 오류를 반환해 복구를 기다린다. |
| `report(order)` | 저장한 접수번호로 조회한 상태와 누적 체결값을 `{ orderId, status, shares, won }`으로 반환한다. 수량과 금액은 정수 문자열이다. |

향후 토스 실주문을 연결할 때는 고객 주문 ID와 계좌를 연결하고, 접수번호 저장, 체결 내역의 누적 수량·대금 변환, 재시작 시 상세 조회를 구현해야 한다. 실제 잔고, 수수료와 원장 대조도 실거래 어댑터의 범위에 포함된다. [토스증권 공식 주문·체결 계약](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)

### 보관 기간과 계좌 조회 명령

| 명령 | 결과 |
|---|---|
| `npm run trade -- overview` | 로컬 계좌와 원가 원장 조회 |
| `npm run trade -- portfolio` | 토스 시세를 반영한 평가와 보유 종목별 미산출 사유 |
| `npm run news -- feeds` | 등록 피드별 최근 시도·성공·다음 자동 수집 시각 |
| `npm run news -- retention` | 현재 원문 보관 일수. 기본값 0은 계속 보관 |
| `npm run news -- retention 30` | 30일이 지난 처리 완료 원문·발췌를 정리하고 이후 수집에도 적용 |
| `npm run connection -- check` | 저장된 인증 정보로 시세 연결 확인. 키와 토큰은 출력에서 제외 |

원문 정리는 되돌릴 수 없다. 기사 제목·출처·입력 해시·검증 인용과 당시 체결 영수증은 보관한다. 동일 수집 회차에서 여러 매체가 같은 사건을 보도하면 발행 시각이 있는 입력, 본문, 충실한 발췌 순으로 대표를 정하고 동률이면 먼저 수집한 기사를 사용한다.
