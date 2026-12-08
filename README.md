# 뉴스 기반 주식 모의매매

macOS에서 RSS 뉴스를 수집하고 Codex로 기사 근거를 분석해 국내 상장 종목의 점수를 계산하는 프로그램이다. 뉴스 점수와 토스증권 현재가로 매수·매도·관망을 판단하며, 모의 주문과 잔고를 로컬 SQLite에 저장한다. **토스 연동은 현재가와 장 일정 조회에 사용한다. 실계좌 주문과 잔고 연동은 후속 구현 범위다.**

**[macOS 앱 다운로드 (ZIP)](https://github.com/min-guni/AI-auto-trading-system/releases/latest/download/news-paper-trading-mac.zip)** · [Homebrew 설치](#homebrew로-설치하기) · [버전별 릴리스](https://github.com/min-guni/AI-auto-trading-system/releases)

지원 환경은 macOS 13 이상이며 Apple Silicon과 Intel에서 실행할 수 있다.

## 1. 설치와 첫 실행

### Homebrew로 설치하기

Homebrew가 설치된 맥에서 아래 한 줄을 실행한다. GitHub Releases에 게시된 설치 파일을 받아 응용 프로그램 폴더에 설치한다.

```sh
brew tap min-guni/news-paper-trading https://github.com/min-guni/AI-auto-trading-system && brew install --cask min-guni/news-paper-trading/news-paper-trading
```

설치 후 **응용 프로그램 → 뉴스 모의매매**를 연다. Homebrew가 Node.js와 Python을 함께 설치한다. 실제 기사 분석은 Codex CLI 로그인, 토스 시세 조회는 저장된 인증 정보가 필요하다. 업데이트할 때는 `brew update && brew upgrade --cask min-guni/news-paper-trading/news-paper-trading`을 실행한다. 계좌·주문 이력과 설정은 사용자 데이터 폴더와 키체인에 저장된다. [Homebrew 탭 안내](https://docs.brew.sh/Taps)

릴리스 ZIP에는 로컬 ad hoc 서명이 적용돼 있다. macOS가 처음 실행을 차단하면 앱의 출처를 확인하고 **시스템 설정 → 개인정보 보호 및 보안**에서 해당 앱의 열기를 승인한다. [Apple 앱 열기 안내](https://support.apple.com/en-us/102445)

### ZIP으로 설치하기

상단 링크에서 받은 `news-paper-trading-mac.zip`을 Finder에서 푼다. **뉴스 모의매매.app**을 **응용 프로그램** 폴더로 옮겨 연다. ZIP으로 설치할 때는 Node.js 22.13 이상과 Python 3가 필요하다. 실제 분석에는 Codex CLI 로그인, 시세 조회에는 토스 인증키가 필요하다. Finder에서 시작한 앱은 일반적인 Node.js 설치 위치인 `/opt/homebrew/bin`, `/usr/local/bin`과 시스템 경로에서 실행 도구를 찾는다.

- 첫 화면인 **자동매매**에서 **자동매매 시작**을 누르면 RSS 수집·분석과 주문 감시가 함께 시작된다. 유효한 신호가 생기면 정규장·NXT 장후 시세와 투자 한도를 확인해 자동으로 모의 체결한다. 주문 내역을 펼쳐 체결 영수증과 전후 잔고를 확인한다.
- **내 자산**에서 모의 계좌의 현금, 보유 수량, 평균단가, 평가손익과 누적 실현손익을 확인한다. 각 보유 종목의 **최근 체결 근거**를 펼치면 당시 뉴스 점수·목표 비중, 직접·섹터 점수, 수량에 적용된 한도와 기사 인용을 확인한다. 근거는 해당 체결이 참조한 기사 버전에서 읽는다. 현재 비중은 같은 평가 시점의 종목 평가액을 계좌 총자산으로 나눈 값이다. 수동 주문 등 당시 근거가 없는 경우에는 기록 없음으로 표시한다. 처음에는 로컬 잔고를 읽는다. **시세로 평가**를 누르면 보유 종목의 토스 현재가를 조회한다. 평가에 필요한 시세가 없거나 오래됐으면 해당 종목과 계좌 합계에 미산출을 표시한다.
- **뉴스 분석**에서 피드별 마지막 수집 시각과 오류, 최근 24시간 종목 점수, 기사별 분석 근거와 원문을 확인한다.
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
| 토스증권 Open API 인증키 | 자동매매 시세 조회와 보유 종목 평가 |

`node --version`, `npm --version`, `python3 --version`으로 설치 여부를 확인한다. Swift 개발 도구가 없다면 `xcode-select --install`을 실행한다. 프로젝트의 Node.js 코드는 내장 모듈을 사용하므로 프로젝트 폴더에서 별도 `npm install`은 필요 없다. [Node.js 공식 다운로드](https://nodejs.org/en/download)

RSS와 토스 연결, Codex 로그인을 설정한 뒤 프로젝트 폴더에서 실행한다. `Ctrl+C`로 중지한다.

```sh
npm start
```

앱과 CLI는 같은 DB를 사용하는 동안 하나의 로컬 Node 엔진으로 요청을 보낸다. 사용자 전용 Unix 소켓과 OS 파일 잠금으로 엔진을 선택하며 맥 앱이 열려 있는 동안 계좌 엔진 연결을 유지한다. 연결이 없는 엔진은 마지막 요청에서 90초 뒤 종료된다. 다음 실행은 저장된 SQLite 계좌·주문 상태에서 이어진다.

## 2. 실제 뉴스와 토스 시세 연결

### Codex 로그인

아래 명령으로 프로젝트가 검증한 CLI 버전을 설치하고 ChatGPT 계정으로 로그인한다.

```sh
npm install -g @openai/codex@0.144.6
codex --version
codex login
codex login status
```

위 명령은 확인에 사용한 CLI 버전을 설치한다. 분석기는 설치 버전의 도구 차단 옵션과 ChatGPT 로그인을 실행 전에 검사한다. 기존 CLI 로그인 세션을 재사용하며, 세션이 만료되거나 로그아웃하면 다시 로그인한다. 모델은 현재 계정에서 CLI가 선택하는 기본 모델을 사용하며, 분석 실행 시 개인 Codex 설정을 건너뛴다. [Codex CLI 공식 안내](https://developers.openai.com/codex/cli)

### 뉴스 RSS와 토스 인증키 입력

```sh
npm run settings
```

1. **뉴스 RSS** 영역에 언론사 이름과 RSS·Atom 피드 주소를 입력하고 **RSS 추가**를 누른다. 기본 피드는 한국경제 증권이다. 목록의 **삭제**를 누르면 이후 수집에서 해당 피드를 제외한다. 실행 중인 `news watch`는 다음 회차에 변경을 읽는다.
2. **토스증권 연결** 영역을 사용하려면 먼저 토스증권 WTS에서 Open API 키를 발급받고 호출할 공인 IP를 등록한다. **Client ID**와 **Client Secret**을 입력해 **검증 후 저장**을 누른다. 인증·기준 종목의 원화 시세·장 일정 조회에 성공하면 새 값을 저장한다. 기존 키는 다시 입력할 필요 없이 **저장된 키 연결 확인**으로 점검한다. 장이 닫혔거나 주문용 시세가 오래됐으면 연결 성공과 시세 대기를 구분한다. **키 삭제**는 이 Mac의 키체인에 저장한 값을 지운다. macOS의 키체인 접근 확인이 뜨면 사용 중인 계정에서 접근을 허용한다. [토스증권 Open API](https://developers.tossinvest.com/docs/market-data)

토스 인증키는 키체인에 저장한 뒤 계좌 엔진이 처음 읽을 때 승인한다. 승인한 인증 정보로 시세 토큰을 자동 갱신한다. 앱을 다시 열 때도 같은 키체인 확인을 생략하려면, 해당 키의 다음 macOS 확인 창에서 **항상 허용**을 선택한다. 보통 **허용**은 이번 조회에만 적용된다. [Apple 키체인 접근 안내](https://support.apple.com/en-euro/guide/keychain-access/kyca1243/mac)

피드 주소를 추가하면 해당 주소의 호스트가 본문 조회 대상으로 등록된다. 기사 페이지가 다른 호스트에 있거나 그 페이지의 접근 정책상 본문을 읽지 못하면 RSS 발췌를 사용한다. 피드별 `articleHosts`는 JSON 설정에서 변경할 수 있다.

### 연결 확인

```sh
npm run news -- universe
npm run news -- run 3
npm run news -- scores
npm run connection -- check
```

`universe`는 KIND 목록의 출처와 한국 날짜 기준 갱신일, 시장별 상장법인 수를 출력한다. `run 3`은 피드를 한 번 수집하고 대기 사건을 최대 3건 처리한다. `scores`는 현재 유효한 신호를 보여 준다. 마지막 명령은 토스 연결 상태를 확인한다.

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

## 4. 투자 비중과 매수 섹터

맥 앱에서 왼쪽 메뉴의 **투자 전략**를 열어 종목당 최대 비중, 전체 주식 최대 비중, 최소 현금 비중, 주문당 최대 금액을 입력한다. **매수 섹터**에서 전체를 허용하거나 KIND 업종과 HBM·전기차 배터리·LNG 운반선 같은 테마를 선택할 수 있다. 선택한 섹터 중 하나에 속하면 자동매매의 매수 후보가 된다. 선택이 0개면 신규 매수를 중지한다. 기존 보유분은 뉴스 매도 조건에 따라 처리한다.

**전략 저장**을 누르면 해당 모의 계좌의 SQLite DB에 저장한다. 앱과 CLI가 같은 DB를 쓰면 설정도 공유하며, 다음 자동매매 회차에서 적용한다. 터미널에서는 `npm run trade -- policy`로 적용 중인 값을 확인한다.

**점수 +0.20 이상**이면 매수 검토, **−0.20 이하**이면 목표 비중 0%로 매도 검토한다. 그 사이이거나 유효한 근거가 없으면 관망한다. 매수 목표는 **종목당 최대 비중 × 최종 점수**를 bp 단위로 내린 값이다. 종목 한도가 10%이고 점수가 +0.80이면 목표 비중은 **8%**다.

앱에서 저장한 설정이 없는 계좌는 [config/news.json](config/news.json)의 초기 설정을 사용한다. 파일에 기존 `feeds`, `aliases`와 같은 단계의 `limits` 객체를 추가한다. `NEWS_CONFIG`를 설정해 실행 중이면 그 파일을 수정한다. 아래는 설정 파일 전체의 예시이며, 이미 등록한 피드와 별칭은 현재 값으로 유지하면 된다. `limits`에서 생략한 항목은 기본값을 사용한다.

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

100bp는 1%다. 비중은 0~10,000 사이의 정수 bp, 금액은 0 이상의 정수 원으로 입력한다. 변경값은 다음 자동매매 회차부터 적용된다. 보유 수량이 새 목표 이상이면 추가 매수를 멈춘다. 자동 매도는 −0.20 이하 신호를 기준으로 한다. 섹터 가중치 30%와 매매 점수 경계 ±0.20은 코드의 정책값이며, 별도의 가격·거래량 퀀트 전략은 현재 범위 밖이다.

## 5. 자동매매 운영

앱에서 **자동매매 시작** 또는 터미널에서 `npm start`를 실행한다. 뉴스 작업은 한 회가 끝난 뒤 5분마다 RSS를 수집하고 기사 근거를 분석한다. 주문 작업은 한 회가 끝난 뒤 15초마다 미완료 주문을 복구하고 유효 신호를 확인한다. 자동매매 화면에서 주문 내역을 확인할 수 있다.

자동 주문은 국내 정규장과 NXT 애프터마켓에서 동작한다. 애프터마켓은 보통 한국시간 15:40부터 20:00 직전까지다. 당일 토스 장 일정의 NXT 시가단일가 종료를 확인하고, 상장 상태가 유효하고 NXT 거래가 지원되며 거래 정지와 정리매매 대상이 아닌 종목만 고려한다. 시간외에 시세가 누락되거나 최신 체결가를 확인할 수 없으면 주문을 보류한다. 매수에 필요한 보유 종목 시세에도 같은 유효시간을 적용한다. [넥스트레이드 거래제도](https://www.nextrade.co.kr/menu/transactionSys.do) · [토스 API 계약](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)

매수 시 대상과 모든 보유 종목의 현재가로 총자산을 계산한다. 목표 비중, 종목 한도, 전체 주식 한도, 최소 현금 비중과 주문당 한도를 적용하고 정수 주 단위로 주문한다. 목표 비중 0% 매도는 대상 종목의 시세와 보유 수량, 주문당 한도를 사용한다. 필수 시세가 없거나 만료되면 해당 주문을 보류한다. 이미 주문한 동일 신호는 다시 주문하지 않는다.

**자동매매 중지**를 누르거나 앱 창을 닫으면 이 앱이 시작한 반복 실행이 멈춘다. 접수된 주문과 처리 이력은 SQLite에 보존되며 다음 시작 때 미완료 주문을 복구한다.

### 주문 상태 확인과 복구

| 명령 | 확인할 수 있는 내용 |
|---|---|
| `npm run trade -- account` | 현금, 종목별 보유 수량, 잔여 원가와 누적 실현손익 |
| `npm run trade -- orders` | 전체 주문과 현재 상태, 누적 체결 수량·금액 |
| `npm run trade -- receipt my-buy-001` | 해당 주문의 접수·체결·실패 상태 이력. 주문 ID를 실제 값으로 바꾼다. |
| `npm run trade -- resume` | 같은 DB의 미완료 주문만 한 차례 복구 |

주문은 `READY`에서 시작해 접수 요청 중 `SUBMITTING`, 접수 확인 후 `OPEN`, 이후 체결 상태로 바뀐다. 접수 응답이 끊기면 같은 고객 주문 ID로 조회하거나 복구한다. 접수번호가 이미 있으면 체결 조회부터 재개한다. 오류가 계속되면 재시도 간격이 최대 60초까지 늘어날 수 있고, 비정상 종료로 진행 중이던 작업은 선점 시간이 끝난 뒤 재개한다. 동일한 누적 체결 응답이 여러 번 와도 체결 증가분만 잔고에 반영한다.

## 6. 데이터 위치와 문제 해결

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
| 자동 주문 내역이 비어 있음 | 뉴스 분석의 점수·분석 이력, 거래 시간, 시세 유효 시간, 투자 한도와 미완료 주문을 확인한다. |
| 재실행했는데 기존 주문이 보이지 않음 | 두 터미널이 같은 프로젝트 설정과 같은 `NEWS_DB`를 쓰는지 확인한다. `trade -- orders`와 `trade -- receipt`로 저장 상태를 확인한다. |

새 분석에서 이전 버전이 유효 신호를 만들지 못한 최근 사건도 재검토한다. 특정 기사를 직접 다시 검토하려면 `history`에서 사건 ID를 찾은 뒤 `npm run news -- reanalyze 1`의 1을 그 ID로 바꾼다. 이 명령은 사건의 새 버전을 만들고 이전 점수를 비활성화한다. 이어서 `npm run news -- analyze 3`으로 대기 중인 기사를 처리한다.

## 7. 코드와 주문 어댑터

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

### Homebrew 릴리스 갱신

`npm run package:mac`으로 macOS ZIP을 만든 뒤 정확히 그 파일의 SHA-256을 `shasum -a 256 dist/news-paper-trading-mac.zip`으로 구한다. [Cask 정의](Casks/news-paper-trading.rb)의 버전과 SHA-256을 갱신하고, 동일한 ZIP을 `v<버전>` GitHub Release에 `news-paper-trading-mac.zip`으로 첨부한다.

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
