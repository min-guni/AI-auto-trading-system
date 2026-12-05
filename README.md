# 뉴스 수집과 종목 점수

macOS 터미널에서 RSS·Atom 기사를 수집하고, Codex의 기사 분석을 원문과 대조해 최근 24시간의 종목별 점수를 계산한다. Node.js 22.13 이상과 Python 3가 필요하다. XML과 HTML 파싱은 Python 표준 라이브러리를 사용한다. npm 패키지 설치는 필요 없다.

## 실행

프로젝트 폴더에서 다음 명령을 실행한다.

| 명령 | 결과 |
|---|---|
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

## 점수 읽기

한국경제 증권 RSS를 수집하고 KRX KIND의 코스피·코스닥·코넥스 상장법인 전체에서 대상 회사를 찾는다. 회사별 대표 종목 코드를 사용한다. 한국 날짜 기준 하루 한 번 공식 목록을 받아 SQLite에 보관한다. `aliases`는 기사에서 쓰는 별칭을 추가한다. 기존 사용자 설정에 `stocks`가 있으면 그 사전을 사용한다. [KRX 상장법인목록](https://kind.krx.co.kr/corpgeneral/corpList.do?method=loadInitPage) · [한국경제 RSS](https://www.hankyung.com/feed)

Codex에는 제목·본문에서 식별한 회사와 기사만 전달한다. 본문을 읽을 수 없으면 RSS 발췌를 사용하며 이때 신뢰도 상한은 75다. 제목만 있는 기사는 열람용으로 보존한다.

종목별 각 사건의 정수 점수는 방향(−1·0·+1) × 강도(0~100) × 유효 신뢰도(70~100)다. 예를 들어 발췌에서 강도 100·신뢰도 80의 긍정 사건은 7,500점이다. 화면용 평균은 합계를 사건 수와 10,000으로 나눈 값이므로 한 건이면 +0.75다. `scores`가 빈 배열이면 현재 집계할 검증 신호가 없다는 뜻이다. 기사별 판단과 제외 사유는 `history`에서 확인한다.

자동 검증은 회사가 주어인 직접 진술 중 공급계약·수주·실적 등 지원하는 표현에 적용한다. 주체·방향이 모호하면 검토 대상으로 기록한다. 전재는 현재 또는 과거 버전에서 본문·발췌가 동일하고 제목이 같거나 제한적인 편집 문구만 다른 경우에 묶는다. 서로 다른 문장으로 보도한 같은 사건은 별도로 남을 수 있다. 사전이 바뀌면 이전 사전의 점수는 조회에서 제외하고 다음 분석 시 최근 24시간의 해당 완료 사건을 새 버전으로 다시 처리한다.

## 비중 계산 미리보기

`npm run preview`는 SQLite의 뉴스 점수, 토스증권 현재가, 로컬 모의 잔고로 계산한다. 최초 모의 잔고는 현금 1,000만원·보유 0주다. 각 종목은 같은 잔고에서 독립적으로 계산하며 미리보기는 잔고를 읽기만 한다. 다른 잔고를 적용하려면 `PAPER_ACCOUNT`에 `{"cashWon":"9600000","positions":{"005930":"5"}}` 형식의 로컬 JSON 파일 경로를 지정한다.

토스증권 WTS에서 Open API 키를 발급하고 호출할 IP를 등록한다. macOS ‘키체인 접근’의 로그인 키체인에 암호 항목 두 개를 만든다. 두 항목의 이름은 `news-paper-trading.toss`, 계정은 각각 `client_id`와 `client_secret`, 암호는 각 발급값이다. 이미 발급된 토큰을 사용하려면 프로세스에 `TOSS_ACCESS_TOKEN`을 제공한다. 키로 새 토큰을 발급하면 토스가 같은 클라이언트의 이전 토큰을 만료시킨다. [토스증권 Open API](https://developers.tossinvest.com/docs/market-data)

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
