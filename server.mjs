// 정기적으로 API를 호출해 메모리에 저장하고, 화면에는 저장된 데이터만 내준다.
// 공공데이터 API는 이 정기 수집만 호출한다. 브라우저 요청은 저장된 데이터를 읽기만 한다.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POLL_MS as DEFAULT_POLL_MS, STALE_AFTER_MS as DEFAULT_STALE_AFTER_MS, boardHeaders, boardMetadata, collect, emptyState, etagMatches, fetchDay, renderBoard, restoreState } from './collector.mjs';
import { airlineCodes, allItems } from './fids.mjs';

// 로컬에서 띄우는 Node 서버. 수집 로직은 collector.mjs에 있고, 여기서는 타이머·파일 저장·HTTP·공항명과 로고 수집을 맡는다.
// FIDS_로 시작하는 환경 변수는 실제 API를 호출하지 않고 가상 응답으로 검증할 때만 쓴다.
const PORT = Number(process.env.PORT ?? 4173);
const POLL_MS = Number(process.env.FIDS_POLL_MS ?? DEFAULT_POLL_MS);
// 수집 주기를 늘려 시험할 때(FIDS_POLL_MS)도 두 번은 기다린 뒤에 지연을 띄운다.
const STALE_AFTER_MS = Math.max(DEFAULT_STALE_AFTER_MS, 2 * POLL_MS);
const ENDPOINT = process.env.FIDS_ENDPOINT; // 지정하지 않으면 collector.mjs의 실제 주소를 쓴다
// Render에서는 밖에서 들어오는 요청을 받아야 한다. 내 컴퓨터에서는 지금처럼 로컬에서만 연다.
const HOST = process.env.HOST ?? (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
// Render 무료 인스턴스는 15분간 들어오는 요청이 없으면 꺼지고, 꺼지면 저장해 둔 목록과 게이트 변경 이력도 사라진다.
// 그래서 자기 공개 주소로 5분마다 빈 요청을 보내 켜진 상태를 유지한다. Render가 아닌 곳에서는 보내지 않는다.
const KEEP_ALIVE_URL = process.env.RENDER_EXTERNAL_URL;
const KEEP_ALIVE_MS = 5 * 60 * 1000;

const serviceKey =
  process.env.SERVICE_KEY ?? readFileSync(join(homedir(), '.config/icn-fids/key'), 'utf8').trim();
const page = readFileSync(new URL('./index.html', import.meta.url));
// 상단 바의 출발·도착 아이콘
const brandIcons = new Map(
  ['airplane-icon-white.svg', 'airplane-landing.svg'].map((name) => [
    `/${name}`,
    readFileSync(new URL(`./${name}`, import.meta.url)),
  ]),
);

const LOGO_DIR = fileURLToPath(new URL('./logos/', import.meta.url));
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const LOGO_SOURCES = {
  gstatic: (code) => `https://www.gstatic.com/flights/airline_logos/70px/${code}.png`,
  kiwi: (code) => `https://images.kiwi.com/airlines/64/${code}.png`,
  avs: (code) => `https://pics.avs.io/120/80/${code}.png`,
};
const tilesJson = readFileSync(new URL('./tiles.json', import.meta.url));
const tileConfig = JSON.parse(tilesJson);
// gstatic은 모르는 항공사 코드에도 200으로 이 기본 이미지를 돌려준다.
const PLACEHOLDER_MD5 = '37fcfa2fc5492b6bb183b5c8dea32ce0';
mkdirSync(LOGO_DIR, { recursive: true });

// 저장소 밖에 두어 커밋 대상에 섞이지 않게 한다.
const SNAPSHOT_DIR = process.env.FIDS_DATA_DIR ?? join(homedir(), '.config/icn-fids');
const SNAPSHOT_PATH = join(SNAPSHOT_DIR, 'last-flights.json');

let state = emptyState();
let board = { body: '{"flights":[]}', etag: '""' }; // 항공편 응답 본문과 ETag. 상태나 공항명이 바뀔 때마다 다시 만든다
const failedLogos = new Set();

function restoreSnapshot() {
  if (!existsSync(SNAPSHOT_PATH)) return;
  try {
    state = restoreState(JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')));
  } catch (err) {
    console.error(`저장된 데이터 복원 실패: ${err.message}`);
  }
}

// 쓰는 도중 꺼져도 직전 파일이 남도록 임시 파일에 쓴 뒤 바꿔치기한다.
function saveSnapshot() {
  try {
    mkdirSync(SNAPSHOT_DIR, { recursive: true });
    writeFileSync(`${SNAPSHOT_PATH}.tmp`, JSON.stringify(state));
    renameSync(`${SNAPSHOT_PATH}.tmp`, SNAPSHOT_PATH);
  } catch (err) {
    console.error(`데이터 저장 실패: ${err.message}`);
  }
}

const readNames = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});
const AIRPORTS_KO_PATH = fileURLToPath(new URL('./airports-ko.json', import.meta.url));
const AIRPORTS_LOCAL_PATH = fileURLToPath(new URL('./airports-local.json', import.meta.url));
const NAME_FETCH_INTERVAL_MS = 60 * 60 * 1000;
const airportsKo = readNames(AIRPORTS_KO_PATH);
const airportsLocal = readNames(AIRPORTS_LOCAL_PATH);
const airportLanguages = {};
for (const [lang, codes] of Object.entries(JSON.parse(readFileSync(new URL('./airport-languages.json', import.meta.url))))) {
  for (const code of codes) airportLanguages[code] = lang;
}
const NAME_SOURCES = [
  { lang: 'K', names: airportsKo, path: AIRPORTS_KO_PATH, wanted: () => true },
  { lang: 'J', names: airportsLocal, path: AIRPORTS_LOCAL_PATH, wanted: (code) => airportLanguages[code] === 'J' },
  { lang: 'C', names: airportsLocal, path: AIRPORTS_LOCAL_PATH, wanted: (code) => airportLanguages[code] === 'C' },
];
const lastNameFetch = {};
const airportNames = { ko: airportsKo, local: airportsLocal, languages: airportLanguages };

async function fetchLogo(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!res.ok || !bytes.subarray(0, 4).equals(PNG_MAGIC)) return null;
  return createHash('md5').update(bytes).digest('hex') === PLACEHOLDER_MD5 ? null : bytes;
}

// 처음 보는 항공사의 로고만 받아 저장한다. 실패한 코드는 서버를 다시 켤 때까지 재시도하지 않는다.
async function collectLogos(codes) {
  for (const code of codes) {
    const path = join(LOGO_DIR, `${code}.png`);
    if (existsSync(path) || failedLogos.has(code)) continue;
    try {
      let bytes = null;
      const sources = tileConfig[code]?.source ? [tileConfig[code].source] : ['gstatic', 'kiwi'];
      for (const source of sources) {
        bytes = await fetchLogo(LOGO_SOURCES[source](code));
        if (bytes) break;
      }
      if (!bytes) throw new Error('이미지 없음');
      writeFileSync(path, bytes);
    } catch (err) {
      failedLogos.add(code);
      console.error(`로고 수집 실패 ${code}: ${err.message}`);
    }
  }
}

// 공항 이름은 거의 바뀌지 않으므로 호출 한도를 아끼려 처음 보는 공항이 있을 때만 해당 언어로 다시 조회한다.
async function updateAirportNames(dates) {
  const items = allItems(state.days);
  for (const { lang, names, path, wanted } of NAME_SOURCES) {
    const hasUnknown = items.some((item) => item.airportCode && wanted(item.airportCode) && !names[item.airportCode]);
    if (!hasUnknown || Date.now() - (lastNameFetch[lang] ?? 0) < NAME_FETCH_INTERVAL_MS) continue;
    lastNameFetch[lang] = Date.now();
    try {
      const named = await Promise.all(dates.map((date) => fetchDay(date, { lang, endpoint: ENDPOINT, serviceKey })));
      for (const item of named.flatMap((day) => day.rows)) {
        if (item.airportCode && item.airport && wanted(item.airportCode)) names[item.airportCode] = item.airport;
      }
      writeFileSync(path, `${JSON.stringify(names, null, 2)}\n`);
      board = await renderBoard(state, airportNames);
    } catch (err) {
      console.error(`공항명(${lang}) 갱신 실패: ${err.message}`);
    }
  }
}

// 출발·도착 중 실패한 방향은 직전 목록과 시각을 유지하고, 성공한 방향은 갱신한다.
// 수집 간격이 30초라, 응답이 늦어 앞 수집이 끝나지 않았으면 이번 차례는 건너뛴다. 두 수집이 겹치면 늦게 끝난 옛 결과가 새 결과를 덮는다.
let polling = false;
async function poll() {
  if (polling) {
    console.error('앞 수집이 끝나지 않아 이번 수집을 건너뜀');
    return;
  }
  polling = true;
  try {
    await pollOnce();
  } finally {
    polling = false;
  }
}

async function pollOnce() {
  let dates;
  try {
    const result = await collect(state, { endpoint: ENDPOINT, serviceKey });
    const next = await renderBoard(result.state, airportNames);
    ({ dates, state } = result);
    board = next;
    saveSnapshot();
    for (const [direction, error] of Object.entries(result.errors)) {
      console.error(`${direction === 'departures' ? '출발' : '도착'} 갱신 실패: ${error?.message ?? error}`);
    }
    const items = allItems(state.days);
    const irregular = items.length - new Set(items.filter((item) => item.fid).map((item) => item.fid)).size;
    if (irregular) console.error(`fid가 없거나 겹치는 항공편 ${irregular}건`);
    const arrivalCount = allItems(state.arrivals.days).length;
    console.log(
      `${new Date().toISOString()} 출발 ${dates.join('·') || '실패'}, 도착 ${result.arrivalDates.join('·') || '실패'} 조회, ` +
        `출발 ${items.length}건·도착 ${arrivalCount}건 보관`,
    );
  } catch (err) {
    state = { ...state, pollFailed: true, arrivals: { ...state.arrivals, pollFailed: true } };
    console.error(`갱신 실패: ${err.message}`);
    return;
  }
  if (dates.length) await updateAirportNames(dates);
  await collectLogos(airlineCodes([...allItems(state.days), ...allItems(state.arrivals.days)]));
}

const server = createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('Bad Request');
    return;
  }
  const logo = url.pathname.match(/^\/logos\/([A-Z0-9]{2})\.png$/);
  if (url.pathname === '/healthz') {
    res.writeHead(204).end();
  } else if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page);
  } else if (brandIcons.has(url.pathname)) {
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end(brandIcons.get(url.pathname));
  } else if (url.pathname === '/tiles.json') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(tilesJson);
  } else if (logo && existsSync(join(LOGO_DIR, `${logo[1]}.png`))) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400' });
    res.end(readFileSync(join(LOGO_DIR, `${logo[1]}.png`)));
  } else if (url.pathname === '/api/flights') {
    const headers = boardHeaders(boardMetadata(state, board.etag), Date.now(), STALE_AFTER_MS);
    if (etagMatches(req.headers['if-none-match'], board.etag)) {
      res.writeHead(304, headers).end();
      return;
    }
    res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8' });
    res.end(board.body);
  } else {
    res.writeHead(404).end();
  }
});

restoreSnapshot();
board = await renderBoard(state, airportNames);
server.listen(PORT, HOST, () => console.log(`http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`));
poll();
setInterval(poll, POLL_MS);
if (KEEP_ALIVE_URL) {
  setInterval(() => {
    fetch(`${KEEP_ALIVE_URL}/healthz`, { signal: AbortSignal.timeout(30_000) }).catch((err) => console.error(`켜두기 요청 실패: ${err.message}`));
  }, KEEP_ALIVE_MS);
}
