// 5분마다 API를 호출해 메모리에 저장하고, 화면에는 저장된 데이터만 내준다.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TERMINALS, airlineCodes, buildBoard, hasPreviousDayOnBoard, previousDay, searchDays, trackGateChanges } from './fids.mjs';

const PORT = Number(process.env.PORT ?? 4173);
const POLL_MS = 5 * 60 * 1000;
const STALE_AFTER_MS = 2 * POLL_MS;
// 03시 이후의 전날 조회는 하루 호출 한도를 넘지 않도록 15분에 한 번만 한다.
const PREVIOUS_DAY_POLL_MS = 15 * 60 * 1000;
const ENDPOINT =
  'https://apis.data.go.kr/B551177/StatusOfPassengerFlightsDeOdp/getPassengerDeparturesDeOdp';

const serviceKey =
  process.env.SERVICE_KEY ?? readFileSync(join(homedir(), '.config/icn-fids/key'), 'utf8').trim();
const page = readFileSync(new URL('./index.html', import.meta.url));
const brandIcon = readFileSync(new URL('./airplane-icon-white.svg', import.meta.url));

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
const SNAPSHOT_DIR = join(homedir(), '.config/icn-fids');
const SNAPSHOT_PATH = join(SNAPSHOT_DIR, 'last-flights.json');

let items = [];
let updatedAt = null;
let pollFailed = false;
let lastPreviousDayPoll = 0;
let gateChanges = new Set();
const failedLogos = new Set();

function restoreSnapshot() {
  if (!existsSync(SNAPSHOT_PATH)) return;
  try {
    const saved = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'));
    if (!Array.isArray(saved.items) || !Number.isFinite(saved.updatedAt)) throw new Error('형식 오류');
    items = saved.items;
    updatedAt = saved.updatedAt;
    gateChanges = new Set(saved.gateChanges ?? []);
  } catch (err) {
    console.error(`저장된 데이터 복원 실패: ${err.message}`);
  }
}

// 쓰는 도중 꺼져도 직전 파일이 남도록 임시 파일에 쓴 뒤 바꿔치기한다.
function saveSnapshot() {
  try {
    mkdirSync(SNAPSHOT_DIR, { recursive: true });
    writeFileSync(`${SNAPSHOT_PATH}.tmp`, JSON.stringify({ updatedAt, items, gateChanges: [...gateChanges] }));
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

async function fetchPage(day, lang, pageNo) {
  const params = new URLSearchParams({
    serviceKey,
    pageNo: String(pageNo),
    numOfRows: '3000',
    type: 'json',
    lang,
    searchday: day,
    from_time: '0000',
    to_time: '2400',
    inqtimechcd: 'S',
  });
  const res = await fetch(`${ENDPOINT}?${params}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { response } = await res.json();
  if (response.header.resultCode !== '00') throw new Error(response.header.resultMsg);
  return {
    rows: Array.isArray(response.body.items) ? response.body.items : [],
    total: Number(response.body.totalCount),
  };
}

// 일부만 받은 응답을 정상으로 치면 항공편이 사라지므로, 전부 받지 못하면 실패로 처리한다.
async function fetchDay(day, lang = 'E') {
  const { rows, total } = await fetchPage(day, lang, 1);
  for (let pageNo = 2; rows.length < total; pageNo++) {
    const page = await fetchPage(day, lang, pageNo);
    if (!page.rows.length) throw new Error(`${day}: ${total}건 중 ${rows.length}건만 수신`);
    rows.push(...page.rows);
  }
  return rows;
}

// 공항 이름은 거의 바뀌지 않으므로 호출 한도를 아끼려 처음 보는 공항이 있을 때만 해당 언어로 다시 조회한다.
async function updateAirportNames(dates) {
  for (const { lang, names, path, wanted } of NAME_SOURCES) {
    const hasUnknown = items.some((item) => item.airportCode && wanted(item.airportCode) && !names[item.airportCode]);
    if (!hasUnknown || Date.now() - (lastNameFetch[lang] ?? 0) < NAME_FETCH_INTERVAL_MS) continue;
    lastNameFetch[lang] = Date.now();
    try {
      const days = await Promise.all(dates.map((date) => fetchDay(date, lang)));
      for (const item of days.flat()) {
        if (item.airportCode && item.airport && wanted(item.airportCode)) names[item.airportCode] = item.airport;
      }
      writeFileSync(path, `${JSON.stringify(names, null, 2)}\n`);
    } catch (err) {
      console.error(`공항명(${lang}) 갱신 실패: ${err.message}`);
    }
  }
}

// 실패하면 직전 데이터를 유지하고 화면에 지연 표시만 한다.
async function poll() {
  const now = Date.now();
  const dates = searchDays(now);
  const yesterday = previousDay(now);
  let carried = [];
  let polledYesterday = false;
  if (!dates.includes(yesterday) && (!items.length || hasPreviousDayOnBoard(items, now))) {
    if (now - lastPreviousDayPoll >= PREVIOUS_DAY_POLL_MS) {
      dates.unshift(yesterday);
      polledYesterday = true;
    } else {
      carried = items.filter((item) => item.scheduleDateTime.startsWith(yesterday));
    }
  }
  try {
    const days = await Promise.all(dates.map((date) => fetchDay(date)));
    const next = [...carried, ...days.flat()];
    gateChanges = trackGateChanges(items, next, now, gateChanges);
    items = next;
    updatedAt = Date.now();
    pollFailed = false;
    if (polledYesterday) lastPreviousDayPoll = now;
    saveSnapshot();
    console.log(`${new Date(updatedAt).toISOString()} ${items.length}건 갱신`);
  } catch (err) {
    pollFailed = true;
    console.error(`갱신 실패: ${err.message}`);
    return;
  }
  await updateAirportNames(dates);
  await collectLogos(airlineCodes(items));
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const logo = url.pathname.match(/^\/logos\/([A-Z0-9]{2})\.png$/);
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page);
  } else if (url.pathname === '/airplane-icon-white.svg') {
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end(brandIcon);
  } else if (url.pathname === '/tiles.json') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(tilesJson);
  } else if (logo && existsSync(join(LOGO_DIR, `${logo[1]}.png`))) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400' });
    res.end(readFileSync(join(LOGO_DIR, `${logo[1]}.png`)));
  } else if (url.pathname === '/api/flights') {
    const terminal = url.searchParams.get('t');
    if (!Object.hasOwn(TERMINALS, terminal)) {
      res.writeHead(400).end();
      return;
    }
    const stale = pollFailed || (updatedAt !== null && Date.now() - updatedAt > STALE_AFTER_MS);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ flights: buildBoard(items, terminal, Date.now(), { ko: airportsKo, local: airportsLocal, languages: airportLanguages, gateChanges }), updatedAt, stale }));
  } else {
    res.writeHead(404).end();
  }
});

restoreSnapshot();
server.listen(PORT, '127.0.0.1', () => console.log(`http://localhost:${PORT}`));
poll();
setInterval(poll, POLL_MS);
