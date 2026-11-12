# 인천공항 출도착 FIDS

인천공항 국제선 출발·도착 전광판을 흉내 낸 화면이다. 공공데이터 API를 30초마다 수집해 저장해 두고, 브라우저에는 저장된 데이터만 내준다. 출발/도착은 설정에서 고르고 브라우저에 저장된다. 국내선(`typeOfFlight` D)은 싣지 않는다. 도착 처리(Arrived)된 편은 도착 시각 60분 뒤 내린다. 게이트 변경(예정 출발 3시간 전부터)은 민트 초록으로, 출구 변경(시간 제한 없음)은 편명·공동운항 편명·출구 글자를 자홍색과 민트색으로 1.5초마다 번갈아 표시하고, 좌우 여백이 있는 화면에서는 출구 앞에 "이전 출구 →"를 붙인다. 도착 화면의 행 배경은 파란 줄무늬다.

- 운영 주소: https://icn-fids.onrender.com — Render 무료 웹 서비스. 터미널(T1, T2, 둘을 한 목록에 보여 주는 All)은 화면 위쪽 바를 눌러 여는 설정에서 고르고 브라우저에 저장된다. 출발/도착(출발, 도착, 5분씩 번갈아 띄우는 All)도 같은 설정에서 고른다. 주소의 `?t=T1`·`?t=T2`·`?t=ALL`과 `?d=departures`·`?d=arrivals`·`?d=ALL`은 설정을 열 수 없는 화면보호기가 쓰는 것이고, 브라우저로 그렇게 들어오면 그 값이 저장되고 주소에서는 지워진다.
- Cloudflare Worker로도 올렸었지만 2026-11-10에 Worker와 KV 저장소를 지웠다. 수집 1회의 CPU 시간이 12~32ms로 무료 요금제 기준(10ms)을 넘었기 때문이다. Worker 코드(`worker.mjs`, `wrangler.jsonc`)는 참고용으로 남아 있다.
- Worker를 다시 올리려면 KV 저장소를 새로 만들어 `wrangler.jsonc`의 ID를 바꾸고, `triggers.crons`를 `["*/5 * * * *"]`로 되돌리고, Secret `SERVICE_KEY`를 다시 등록해야 한다. 아래 Worker 관련 절의 주소와 ID는 지워진 것이다.

## 구조

| 파일 | 역할 |
|---|---|
| `index.html` | 화면. `/api/flights`(출발 `flights`와 도착 `arrivals`를 함께 담은 응답)를 15초마다 조건부 요청으로 읽고, 출발/도착·터미널·언어·행 배치는 브라우저에서 처리한다. |
| `fids.mjs` | 순수 로직. 조회 날짜, 항공편 ID, 게이트 변경 이력, 전광판 응답 변환. |
| `collector.mjs` | 수집과 응답 생성. Node 서버와 Worker가 같이 쓴다. |
| `worker.mjs` | Cloudflare Worker. Cron이 수집해 KV에 저장하고, 요청은 KV만 읽는다. |
| `server.mjs` | Node 서버. 내 컴퓨터나 Render에서 띄운다. 타이머로 수집해 `~/.config/icn-fids/last-flights.json`에 저장한다. |
| `scripts/build-assets.mjs` | 공개 파일(`index.html`, `tiles.json`, SVG, `logos/*.png`)만 `dist/`로 복사한다. |

```text
Cron(5분) → KV에서 수집 상태 읽기 → 공공데이터 API 조회·검증 → 병합·게이트 이력·응답 생성 → KV 저장
브라우저 → 화면·이미지는 정적 자산에서 바로 / /api/flights는 Worker가 KV의 공개 응답만 읽어 전달
```

방문, 새로고침, 304, KV에 값이 없는 경우 어느 것도 공공데이터 API를 호출하지 않는다. 수집을 일으키는 공개 주소는 없다.

### 장애 처리

- 출발과 도착은 독립적으로 갱신한다. 한쪽의 API가 실패하면 그쪽의 마지막 정상 목록·시각·변경 이력을 유지하고, 다른 쪽은 정상 갱신한다. 각 방향 안에서는 필요한 날짜를 모두 정상 수신한 뒤 반영한다.
- `x-fids-departures-updated-at` / `x-fids-departures-stale`, `x-fids-arrivals-updated-at` / `x-fids-arrivals-stale`을 200과 304 응답 모두에 포함한다. 화면은 현재 선택한 출발/도착의 상태를 표시한다. 기존 공통 헤더도 유지하며, 한쪽이라도 실패하면 공통 상태는 지연으로 표시한다.
- 잘못된 요청 URL은 400으로 처리한다. `/tiles.json`은 최대 3초 기다린 후 기본 로고 설정을 사용하며, 항공편 데이터 로딩은 이 요청과 독립적으로 시작한다.
- `npm test`는 가상 API와 임시 Node 서버로 URL 오류, 방향별 실패·복구, 스냅샷 호환성, 304 상태 헤더, 로고 설정 지연을 검증한다. 실제 공공데이터 API는 호출하지 않는다.

### KV 키

| 키 | 내용 |
|---|---|
| `collector:v1` | 다음 수집에 필요한 상태(JSON): `schemaVersion`, `runAt`, `updatedAt`, `lastPreviousDayPoll`, `days`, `digests`, `gateChanges` |
| `board:v1` | 값은 미리 직렬화한 응답 본문, 메타데이터는 `etag`, `updatedAt`, `pollFailed`, `runAt` |

본문과 ETag·수집 시각은 한 번의 쓰기로 함께 바뀐다. 수집에 실패하면 마지막 정상 본문과 수집 시각은 그대로 두고 `pollFailed`만 켠다. TTL은 걸지 않는다.

`days`에는 전광판에 필요한 행만 남긴다(출발 처리되지 않은 편과 그 공동운항편 한 편). 응답 지문(`digests`)이 직전과 같으면 그 날짜는 파싱하지 않는다. 둘 다 무료 요금제의 CPU 한도 때문에 넣은 것이다.

## 로컬 실행

```bash
npm install
npm start            # http://localhost:4173, 실제 API를 30초마다 호출한다
```

인증키는 `SERVICE_KEY` 환경 변수나 `~/.config/icn-fids/key`에서 읽는다.

**로컬 서버는 Render와 같은 인증키를 쓴다.** 둘을 함께 켜 두면 같은 데이터를 두 번 모으고 한도도 그만큼 더 쓴다. 로컬 서버는 화면 작업을 할 때만 잠깐 켜거나, 아래처럼 가상 응답에 붙여서 쓴다.

`FIDS_ENDPOINT`, `FIDS_DATA_DIR`, `FIDS_POLL_MS` 환경 변수를 주면 실제 API 대신 다른 주소에서 수집하고 저장 위치와 주기를 바꿀 수 있다. `FIDS_ENDPOINT`는 서비스 주소까지만 주고, 뒤에 `/getPassengerDeparturesDeOdp`·`/getPassengerArrivalsDeOdp`가 붙는다. Worker는 로컬 workerd에서 이렇게 띄운다(원격 KV와 운영 Cron에는 연결되지 않는다).

```bash
npx wrangler dev --test-scheduled --var SERVICE_KEY:test --var FIDS_ENDPOINT:http://127.0.0.1:4193/api
curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"   # Cron 한 번 흉내
```

## 배포

```bash
npx wrangler whoami          # 계정 ID가 위와 같은지 확인
npx wrangler deploy          # dist/를 다시 만들고 Worker와 Cron을 올린다
npx wrangler tail icn-fids   # 수집 로그 확인
```

인증키는 Worker Secret `SERVICE_KEY`다. 바꿀 때는 값을 명령줄에 쓰지 말고 파일에서 넘긴다.

```bash
tr -d '\r\n' < ~/.config/icn-fids/key | npx wrangler secret put SERVICE_KEY
```

## 수집 주체는 하나만

Cloudflare Worker, Render의 Node 서버, 내 컴퓨터의 Node 서버는 모두 같은 인증키로 수집한다(Node 서버는 30초마다, Worker는 Cron 5분마다). 둘 이상이 동시에 수집하면 같은 데이터를 겹쳐 모으고 호출도 그만큼 늘어난다. 한 곳을 켜기 전에 다른 곳의 수집을 먼저 끈다.

- Worker의 수집 끄기: `wrangler.jsonc`의 `triggers.crons`를 `[]`로 바꾸고 `npx wrangler deploy`
- Render의 수집 끄기: Render 화면에서 서비스를 Suspend
- 내 컴퓨터: 서버 프로세스 종료

## Render (무료 웹 서비스)

`render.yaml`이 Node 서버(`server.mjs`)를 Render 무료 웹 서비스로 띄운다. 실행당 CPU 한도가 없는 대신 다음 제약이 있다.

- 15분간 들어오는 요청이 없으면 꺼지고, 디스크가 임시라 꺼지거나 재시작되면 저장해 둔 목록과 게이트 변경 이력이 사라진다. 다시 켜지면 처음부터 수집한다.
- 그래서 서버가 자기 공개 주소(`RENDER_EXTERNAL_URL`)의 `/healthz`로 5분마다 빈 요청을 보내 켜진 상태를 유지한다. 이미 꺼진 뒤에는 누군가 접속해야 다시 켜진다(약 1분).
- 한 달 무료 시간은 750시간이고 하루 종일 켜 두면 약 744시간을 쓴다. 같은 작업 공간에 무료 서비스를 하나 더 켜 두면 모자란다.
- Render는 무료 인스턴스를 언제든 재시작할 수 있다고 밝히고 있다.

배포는 GitHub의 FIDS 전용 저장소에서 한다. 이 폴더는 더 큰 저장소의 하위 폴더라, 바뀐 내용을 올릴 때는 이 폴더의 이력만 떼어 내 보낸다.

```bash
git -C "$(git rev-parse --show-toplevel)" subtree push --prefix=WorkSpace/INU/fids https://github.com/<계정>/icn-fids.git main
```

Render에서는 New → Blueprint로 그 저장소를 연결하고, 묻는 칸에 `SERVICE_KEY` 값을 넣는다. 로고와 공항명은 Node 서버가 실행 중에 받아 오지만 재시작하면 저장소에 있던 상태로 돌아간다.

## Worker가 Node 서버와 다른 점

- **로고 자동 수집 없음.** 배포본에는 저장소의 `logos/*.png`만 들어간다. 새 항공사는 로컬 서버를 실제 API에 붙여 잠깐 돌려 로고를 받은 뒤 다시 배포한다. 로고가 없는 항공사는 타일만 비워 표시한다.
- **공항명 자동 갱신 없음.** `airports-ko.json`, `airports-local.json`이 Worker에 묶여 들어간다. 사전에 없는 공항은 영문으로 나온다. 로컬 서버가 갱신한 사전을 커밋하고 다시 배포한다.
- **첫 수집 전에는 `/api/flights`가 503**이다. 화면은 불러오기 실패로 표시한다.
- **KV는 최종 일관성 저장소다.** 새 수집 결과가 모든 지역에 보이기까지 1분쯤 걸릴 수 있고, 드물게 직전 세대가 한 번 더 보일 수 있다. 정확히 한 번 실행도 보장하지 않으며, 같은 일정이 다시 오거나 옛 실행이 늦게 온 경우만 `runAt`으로 가려낸다.

## 화면보호기 (macOS)

`saver/`는 전광판 페이지를 웹뷰로 띄우는 화면보호기 번들이다. 화면은 `index.html`을 그대로 쓰고, 저장된 데이터만 읽으므로 호출 한도에는 영향이 없다.

```bash
saver/build.sh                                              # 운영 주소를 띄우는 번들
FIDS_SAVER_URL='http://127.0.0.1:4183/?t=ALL&d=ALL' saver/build.sh  # 가상 데이터 서버를 띄우는 번들
open saver/build/FIDS.saver                                 # 시스템 설정이 설치할지 묻는다
```

- Xcode 없이 Command Line Tools의 `swiftc`로 만든다. 서명은 임시 서명이라 이 컴퓨터에서만 쓴다.
- 화면보호기는 입력을 받으면 꺼지므로 설정 화면을 열 수 없다. 언어는 기본값인 자동 순환으로 돈다.
- 기본 주소는 `?t=ALL&d=ALL`이라 T1·T2를 한 목록에 예정 시각순으로 띄우고, 출발과 도착을 5분씩 번갈아 보여 준다(설정 화면의 All과 같다). 한 터미널만 띄우려면 `?t=T1`이나 `?t=T2`로, 한쪽만 띄우려면 `?d=departures`나 `?d=arrivals`로 빌드한다.
- 다시 빌드한 뒤에는 다시 설치해야 한다. 바뀐 내용이 안 보이면 시스템 설정을 껐다 켠다.

가상 데이터 서버는 `.claude/launch.json`의 `fids-mock-api`(가상 공공데이터 API, 4193)와 `fids-test`(그 API에 붙인 Node 서버, 4183)다. 수집 상태는 `.test-data/`에 따로 저장하고 실제 API는 호출하지 않는다.

## 호출 한도

공공데이터 API(운영 계정, 상세기능마다 하루 100,000회. 2026-11 개발 계정 하루 500회에서 바뀜). 출발과 도착은 한도가 따로이고, 30초 수집으로 각각 아래만큼 쓴다:

| 조회 | 하루 횟수 |
|---|---|
| 당일(30초마다) | 2,880 |
| 00~03시의 전날 | 360 |
| 18~24시의 다음날 | 720 |
| 03시 이후 전날(남은 편이 있을 때만, 30초마다) | 최대 2,520 |
| 합계 | 약 3,960~6,480 (한도의 약 6.5%) |

API는 문서상 1분마다 갱신되지만, 2026-11-12에 30초 간격으로 10분 재 보니 출발 18번 중 15번·도착 18번 중 16번 응답이 30초 사이에도 바뀌어 30초로 수집한다. 응답 지문이 직전과 같으면 그 날짜는 파싱하지 않는다. 수집이 30초 안에 끝나지 않으면 다음 차례는 건너뛰어 두 수집이 겹치지 않게 한다. 화면의 갱신 지연은 마지막 정상 수집이 5분 지났을 때 띄운다.

재시도는 하지 않는다. 로컬 서버를 실제 API에 붙여 돌린 횟수는 여기에 더해진다.

Cloudflare 무료 요금제: KV 쓰기는 수집 한 번에 2회라 하루 약 576회(한도 1,000회)다. `/api/flights` 요청마다 Worker 요청 1회와 KV 읽기 1회가 든다. 30초 폴링 화면 하나가 하루 2,880회이므로 상시 화면 약 34개에서 하루 100,000회 한도에 닿는다.

## 복구

- **코드 되돌리기:** `npx wrangler rollback`. Worker 코드만 되돌아가고 Cron 설정과 KV 내용은 그대로다.
- **수집 멈추기:** `wrangler.jsonc`의 `triggers.crons`를 `[]`로 바꿔 배포한다. 화면은 마지막 데이터를 보여 주다가 10분 뒤부터 갱신 지연을 표시한다.
- **상태 초기화:** 저장 형식이 맞지 않거나 상태가 꼬였으면 두 키를 지운다. 다음 Cron이 새로 수집한다. 게이트 변경 강조는 처음부터 다시 쌓인다.

  ```bash
  npx wrangler kv key delete --remote --namespace-id 7f50c01c560e4942a0c76ad7568c2dd1 "collector:v1"
  npx wrangler kv key delete --remote --namespace-id 7f50c01c560e4942a0c76ad7568c2dd1 "board:v1"
  ```

- **로컬로 되돌아가기:** 먼저 위 방법으로 Worker의 수집을 멈춘 뒤 `npm start`로 로컬 서버를 켠다.
- 저장 형식을 바꿀 때는 키 이름의 버전(`:v1`)을 올린다. 옛 코드로 되돌려도 옛 키가 남아 있어 그대로 읽는다.

## 자산 출처

항공사 로고는 gstatic, kiwi.com, avs.io에서 받은 것이다. 로고와 상표의 사용 권한은 따로 확인하지 않았다.
