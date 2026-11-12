// 공공데이터 수집과 전광판 응답 생성. Node 서버와 Cloudflare Worker가 같이 쓰도록 fetch와 Web Crypto만 사용한다.
// 파일·KV 저장, 타이머, HTTP 서버는 각 플랫폼 어댑터(server.mjs, worker.mjs)가 맡는다.
import { allItems, buildBoard, flightIds, isDisplayed, mergeDays, pollDays, trackExitChanges, trackGateChanges } from './fids.mjs';

// 서비스 주소. 출발·도착은 이 뒤에 붙는 오퍼레이션 이름만 다르다. FIDS_ENDPOINT로 바꿀 때도 이 부분까지만 준다.
export const DEFAULT_ENDPOINT = 'https://apis.data.go.kr/B551177/StatusOfPassengerFlightsDeOdp';
const OPERATIONS = { departures: 'getPassengerDeparturesDeOdp', arrivals: 'getPassengerArrivalsDeOdp' };
// 공공데이터 API는 문서상 1분마다 갱신되지만, 30초 간격으로 재 보니 응답이 대부분 30초 사이에도 바뀌었다
// (2026-11-12, 출발 18번 중 15번·도착 18번 중 16번). 그래서 30초마다 수집한다. 바뀌지 않은 응답은 파싱하지 않는다.
export const POLL_MS = 30 * 1000;
// 마지막 정상 수집이 이만큼 지나면 화면에 갱신 지연을 띄운다. 한두 번 실패로는 띄우지 않도록 수집 주기와 따로 둔다.
export const STALE_AFTER_MS = 5 * 60 * 1000;
const SCHEMA_VERSION = 1;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_PAGES = 5; // 하루치는 한 페이지(3000행)에 들어온다. 건수가 잘못 와도 요청이 끝없이 이어지지 않게 한다

const isRow = (row) => typeof row?.flightId === 'string' && /^\d{12}$/.test(row?.scheduleDateTime);

const hex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

async function fetchPage(day, lang, pageNo, { endpoint = DEFAULT_ENDPOINT, operation = 'departures', serviceKey, signal }) {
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
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const res = await fetch(`${endpoint}/${OPERATIONS[operation]}?${params}`, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.arrayBuffer();
}

function parsePage(day, bytes) {
  const { response } = JSON.parse(new TextDecoder().decode(bytes));
  if (response?.header?.resultCode !== '00') throw new Error(response?.header?.resultMsg ?? '응답 형식 오류');
  // 정상인 빈 응답은 건수가 0으로 온다. 건수를 알 수 없거나 건수가 있는데 목록이 없으면 불완전한 응답이다.
  const count = String(response.body?.totalCount);
  const rows = response.body?.items;
  if (!/^\d+$/.test(count)) throw new Error(`${day}: 전체 건수 없음`);
  const total = Number(count);
  if (Array.isArray(rows)) return { rows, total };
  if (total === 0) return { rows: [], total };
  throw new Error(`${day}: ${total}건 중 목록 없음`);
}

// 일부만 받은 응답을 정상으로 치면 항공편이 사라지므로, 전부 받지 못하면 실패로 처리한다.
// known은 직전에 같은 날짜를 한 페이지로 받았을 때의 응답 지문이다. 지문이 같으면 내용도 같으므로 파싱하지 않고 unchanged로 알린다.
export async function fetchDay(day, { lang = 'E', known, ...options } = {}) {
  const first = await fetchPage(day, lang, 1, options);
  const digest = hex(await crypto.subtle.digest('SHA-1', first));
  if (known && digest === known) return { unchanged: true, digest };
  const { rows, total } = parsePage(day, first);
  let pages = 1;
  while (rows.length < total) {
    if (++pages > MAX_PAGES) throw new Error(`${day}: ${total}건이 ${MAX_PAGES}페이지를 넘음`);
    const page = parsePage(day, await fetchPage(day, lang, pages, options));
    if (!page.rows.length) throw new Error(`${day}: ${total}건 중 ${rows.length}건만 수신`);
    rows.push(...page.rows);
  }
  if (!rows.every(isRow)) throw new Error(`${day}: 편명이나 예정 일시가 없는 행`);
  return { rows, digest: pages === 1 ? digest : null };
}

// 전광판을 만드는 데 필요한 행과 값만 남긴다. 출발 처리된 편, 도착 처리 후 60분이 지난 편, 국내선,
// 표시할 편의 공동운항편 중 첫 편이 아닌 것은 버린다.
// buildBoard가 내는 결과는 전체 행을 넣었을 때와 같고, 보관 크기와 수집 때마다 드는 계산이 크게 준다.
export function compactRows(rows, nowMs) {
  const live = new Set();
  for (const row of rows) {
    if (isDisplayed(row, nowMs)) live.add(`${row.flightId}|${row.scheduleDateTime}`);
  }
  const labelled = new Set();
  const kept = [];
  for (const row of rows) {
    const master = row.codeshare === 'Master';
    const key = master ? `${row.flightId}|${row.scheduleDateTime}` : `${row.masterflightid}|${row.scheduleDateTime}`;
    if (!live.has(key) || (!master && (row.codeshare !== 'Slave' || labelled.has(key)))) continue;
    if (!master) labelled.add(key);
    kept.push({
      fid: row.fid,
      flightId: row.flightId,
      scheduleDateTime: row.scheduleDateTime,
      estimatedDateTime: row.estimatedDateTime,
      airport: row.airport,
      airportCode: row.airportCode,
      chkinrange: row.chkinrange,
      gatenumber: row.gatenumber,
      exitnumber: row.exitnumber, // 도착만
      codeshare: row.codeshare,
      masterflightid: row.masterflightid,
      remark: row.remark,
      terminalid: row.terminalid,
      typeOfFlight: row.typeOfFlight,
    });
  }
  return kept;
}

// 도착편 보관분. 출발과 같은 방식으로 날짜별 행, 응답 지문, 전날 조회 시각을 따로 두고, 출구 변경 이력을 함께 둔다.
// exitChanges는 항공편 ID → 바뀌기 직전 출구다.
const emptyArrivals = () => ({ updatedAt: null, pollFailed: false, lastPreviousDayPoll: 0, days: {}, digests: {}, exitChanges: {} });
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const emptyState = () => ({
  schemaVersion: SCHEMA_VERSION,
  runAt: 0, // 마지막으로 반영된 수집의 시작 시각. 늦게 도착한 옛 실행을 가려내고 복구할 때 세대를 확인하는 데 쓴다
  updatedAt: null, // 출발편의 마지막 정상 수집 시각. 도착편은 arrivals.updatedAt에 따로 둔다.
  pollFailed: false,
  lastPreviousDayPoll: 0,
  days: {}, // 조회 날짜(YYYYMMDD) → 그 날짜의 마지막 정상 응답에서 남긴 출발편 행
  digests: {}, // 조회 날짜 → 그 응답의 지문
  gateChanges: [],
  arrivals: emptyArrivals(),
});

const validDays = (days) => days && Object.values(days).every((rows) => Array.isArray(rows) && rows.every(isRow));

// 도착편을 수집하기 전에 저장된 파일에는 arrivals가 없다. 없거나 형식이 맞지 않으면 처음부터 모은다.
function restoreArrivals(saved, legacyUpdatedAt) {
  if (!validDays(saved?.days)) return emptyArrivals();
  return {
    updatedAt: saved.updatedAt === undefined ? legacyUpdatedAt : saved.updatedAt,
    pollFailed: Boolean(saved.pollFailed),
    lastPreviousDayPoll: saved.lastPreviousDayPoll ?? 0,
    days: { ...saved.days },
    digests: { ...saved.digests },
    exitChanges: isPlainObject(saved.exitChanges) ? { ...saved.exitChanges } : {},
  };
}

// 저장해 둔 상태를 읽는다. 날짜별로 나누기 전(items)이나 fid만으로 게이트 이력을 적던 때의 파일도 받아들인다.
export function restoreState(saved) {
  if (saved?.updatedAt !== null && !Number.isFinite(saved?.updatedAt)) throw new Error('형식 오류');
  const days = Array.isArray(saved.items)
    ? Object.groupBy(saved.items, (item) => String(item?.scheduleDateTime).slice(0, 8))
    : saved.days;
  if (!validDays(days)) throw new Error('형식 오류');
  const state = { ...emptyState(), updatedAt: saved.updatedAt, days: { ...days } };
  if (saved.schemaVersion === SCHEMA_VERSION) {
    state.runAt = saved.runAt ?? 0;
    state.pollFailed = Boolean(saved.pollFailed);
    state.lastPreviousDayPoll = saved.lastPreviousDayPoll ?? 0;
    state.digests = { ...saved.digests };
    state.gateChanges = saved.gateChanges ?? [];
    state.arrivals = restoreArrivals(saved.arrivals, saved.updatedAt);
    return state;
  }
  // 이전 형식: fid만으로 적힌 게이트 이력을 지금의 ID로 옮기고, 행은 필요한 것만 남긴다.
  const items = allItems(state.days);
  const ids = flightIds(items);
  const byFid = new Map(items.map((item, i) => [item.fid, ids[i]]));
  state.gateChanges = (saved.gateChanges ?? []).map((id) => byFid.get(id) ?? id);
  for (const day of Object.keys(state.days)) state.days[day] = compactRows(state.days[day]);
  return state;
}

// 출발이나 도착 한쪽의 수집. part는 { days, digests, lastPreviousDayPoll }이다.
async function collectPart(part, operation, now, options) {
  const { dates, polledYesterday } = pollDays(part.days, now, part.lastPreviousDayPoll);
  const results = await Promise.all(
    dates.map((date) => fetchDay(date, { ...options, operation, known: part.digests[date] })),
  );
  const fetched = {};
  const digests = {};
  dates.forEach((date, i) => {
    fetched[date] = results[i].unchanged ? part.days[date] : compactRows(results[i].rows, now);
    if (results[i].digest) digests[date] = results[i].digest;
  });
  const days = mergeDays(part.days, fetched, now);
  return {
    dates,
    lastPreviousDayPoll: polledYesterday ? now : part.lastPreviousDayPoll,
    days,
    // 이번에 조회하지 않은 날짜의 지문은 그대로 두고, 보관에서 빠진 날짜의 것은 버린다.
    digests: Object.fromEntries(
      Object.keys(days).map((day) => [day, day in fetched ? digests[day] : part.digests[day]]).filter(([, digest]) => digest),
    ),
  };
}

// 방향별로 성공한 결과만 반영한다. 각 방향 안에서는 날짜별 응답이 모두 완전해야 반영한다.
// 실패한 방향의 목록·이력·마지막 정상 시각은 보존하고, 다른 방향은 계속 갱신한다.
export async function collect(state, { now = Date.now(), ...options } = {}) {
  const previousArrivals = state.arrivals ?? emptyArrivals();
  const [departureResult, arrivalResult] = await Promise.allSettled([
    collectPart(state, 'departures', now, options),
    collectPart(previousArrivals, 'arrivals', now, options),
  ]);
  const next = { ...state, schemaVersion: SCHEMA_VERSION, runAt: now, arrivals: { ...previousArrivals } };
  const errors = {};
  let dates = [], arrivalDates = [];
  if (departureResult.status === 'fulfilled') {
    const departures = departureResult.value;
    dates = departures.dates;
    Object.assign(next, {
      updatedAt: Date.now(), pollFailed: false,
      lastPreviousDayPoll: departures.lastPreviousDayPoll, days: departures.days, digests: departures.digests,
      gateChanges: [...trackGateChanges(allItems(state.days), allItems(departures.days), now, new Set(state.gateChanges))],
    });
  } else {
    next.pollFailed = true;
    errors.departures = departureResult.reason;
  }
  if (arrivalResult.status === 'fulfilled') {
    const arrivals = arrivalResult.value;
    arrivalDates = arrivals.dates;
    next.arrivals = {
      updatedAt: Date.now(), pollFailed: false,
      lastPreviousDayPoll: arrivals.lastPreviousDayPoll, days: arrivals.days, digests: arrivals.digests,
      exitChanges: Object.fromEntries(trackExitChanges(
        allItems(previousArrivals.days), allItems(arrivals.days), new Map(Object.entries(previousArrivals.exitChanges ?? {})),
      )),
    };
  } else {
    next.arrivals.pollFailed = true;
    errors.arrivals = arrivalResult.reason;
  }
  return { dates, arrivalDates, state: next, errors };
}

// 공개 응답 본문과 ETag. ETag는 본문으로만 만들므로 수집 시각이 바뀌어도 내용이 같으면 같은 값이다.
// 도착 목록은 도착 후 60분이 지난 편을 빼야 해서 만드는 시각을 쓴다. 수집 때마다 다시 만든다.
export async function renderBoard(state, names = {}, now = Date.now()) {
  const flights = buildBoard(allItems(state.days), { ...names, gateChanges: new Set(state.gateChanges) });
  const arrivals = buildBoard(allItems(state.arrivals?.days ?? {}), {
    ...names,
    arrivals: true,
    now: state.arrivals?.pollFailed ? state.arrivals.updatedAt ?? now : now,
    exitChanges: new Map(Object.entries(state.arrivals?.exitChanges ?? {})),
  });
  const body = JSON.stringify({ flights, arrivals });
  const hash = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(body));
  const etag = `"${btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}"`;
  return { body, etag };
}

// 중간 서버가 약한 검증자(W/)로 바꿔 돌려보내도 같은 내용으로 본다.
export const etagMatches = (header, etag) =>
  (header ?? '').split(',').some((tag) => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag);

// Node 응답과 Worker KV 메타데이터가 같은 방향별 상태를 사용한다.
export function boardMetadata(state, etag) {
  const departures = { updatedAt: state.updatedAt, pollFailed: Boolean(state.pollFailed) };
  const arrivals = { updatedAt: state.arrivals?.updatedAt ?? null, pollFailed: Boolean(state.arrivals?.pollFailed) };
  return {
    etag, departures, arrivals,
    updatedAt: departures.updatedAt === null || arrivals.updatedAt === null ? null : Math.min(departures.updatedAt, arrivals.updatedAt),
    pollFailed: departures.pollFailed || arrivals.pollFailed,
  };
}

// 기존 공통 헤더는 유지하고, 200/304 모두 방향별 시각·실패 상태를 함께 보낸다.
export function boardHeaders(metadata, now = Date.now(), staleAfterMs = STALE_AFTER_MS) {
  const statusHeaders = ({ updatedAt, pollFailed }, prefix) => ({
    [`${prefix}-updated-at`]: updatedAt == null ? '' : String(updatedAt),
    [`${prefix}-stale`]: pollFailed || updatedAt == null || now - updatedAt > staleAfterMs ? '1' : '0',
  });
  return {
    etag: metadata.etag,
    'cache-control': 'no-cache',
    ...statusHeaders(metadata, 'x-fids'),
    ...statusHeaders(metadata.departures ?? metadata, 'x-fids-departures'),
    ...statusHeaders(metadata.arrivals ?? metadata, 'x-fids-arrivals'),
  };
}
