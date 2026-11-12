// API 응답(lang=E)을 전광판 행으로 바꾸는 순수 로직. 서버 환경에 의존하지 않는다.

// P02는 탑승동 출발편으로, 체크인은 T1에서 한다.
export const TERMINALS = { T1: ['P01', 'P02'], T2: ['P03'] };
const TERMINAL_OF = Object.fromEntries(
  Object.entries(TERMINALS).flatMap(([terminal, ids]) => ids.map((id) => [id, terminal])),
);

// 탑승구가 열리면(Gate Open) Go To Gate이고, 그 뒤의 탑승 단계는 단계 이름을 그대로 보여 준다.
// 여기에 없는 값은 Go To Gate로 둔다.
const STATUS_LABELS = {
  Boarding: 'Boarding',
  'Final call': 'Final Call',
  'Gate Closed': 'Gate Closed',
  Delay: 'Delayed',
  Cancel: 'Cancelled',
};
const statusLabel = (remark) => {
  if (!remark) return '';
  return STATUS_LABELS[remark] ?? 'Go To Gate';
};

// 도착 현황. 결항·회항은 영문 표기를 아직 응답에서 보지 못해 나올 법한 두 표기를 모두 받는다.
// 여기에 없는 값은 받은 그대로 보여 준다.
const ARRIVAL_STATUS_LABELS = {
  Arrived: 'Arrived',
  Landing: 'Landed',
  Landed: 'Landed',
  Delayed: 'Delayed',
  Delay: 'Delayed',
  Cancelled: 'Cancelled',
  Cancel: 'Cancelled',
  Diverted: 'Diverted',
  Divert: 'Diverted',
};
const arrivalStatusLabel = (remark) => (remark ? ARRIVAL_STATUS_LABELS[remark] ?? remark : '');

// 날짜와 일시는 자릿수가 같은 숫자 문자열이라 그대로 비교하면 된다.
// localeCompare는 처음 부를 때 정렬 규칙을 준비하느라 수 ms를 쓰는데, Workers는 실행마다 CPU 한도가 10ms다.
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// 03시 이후의 전날 조회 간격. 개발 계정(하루 500회) 때는 15분이었고, 운영 계정에서는 수집 주기(30초)와 같게 둔다.
const PREVIOUS_DAY_POLL_MS = 30 * 1000;
// 예정 출발 3시간 전부터 바뀐 게이트만 변경으로 본다. 그 전의 재배정은 승객이 공항에 오기 전이라 알릴 필요가 없다.
const GATE_WATCH_MS = 3 * 60 * 60 * 1000;

// 'YYYYMMDDHHmm' 형식의 KST 시각. API 일시와 문자열로 바로 비교할 수 있다.
export function kstStamp(ms) {
  return new Date(ms + KST_OFFSET_MS).toISOString().replace(/\D/g, '').slice(0, 12);
}

// 조회 일자는 예정일 기준이라 자정 전후에는 이틀치가 필요하다.
export function searchDays(nowMs) {
  const hour = Number(kstStamp(nowMs).slice(8, 10));
  const offsets = [0];
  if (hour < 3) offsets.unshift(-1); // 전날 편이 자정을 넘겨 지연된 경우
  if (hour >= 18) offsets.push(1); // 오후 6시부터 다음날 출발편도 조회한다
  return offsets.map((d) => kstStamp(nowMs + d * DAY_MS).slice(0, 8));
}

export const previousDay = (nowMs) => kstStamp(nowMs - DAY_MS).slice(0, 8);

// 도착 처리(Arrived)된 편은 도착 시각(변경 시각, 없으면 예정 시각)에서 60분 동안만 남긴다.
// 도착에는 출발의 Departure처럼 목록에서 빠지는 상태가 없고, API가 하루치를 통째로 주기 때문이다.
const ARRIVED_SHOWN_MS = 60 * 60 * 1000;

// 출발편은 시각이 지났다는 이유로는 내리지 않는다. 출발 처리되거나 정상 응답에서 빠질 때까지 남는다.
// 국제선 전광판이라 국내선(typeOfFlight 'D')은 싣지 않는다. 값이 없는 행은 국제선으로 본다.
// Departure는 출발 응답에만, Arrived는 도착 응답에만 오므로 한 조건으로 두 목록을 다 거른다.
export const isDisplayed = (item, nowMs) =>
  item.codeshare === 'Master' &&
  item.typeOfFlight !== 'D' &&
  item.remark !== 'Departure' &&
  !(item.remark === 'Arrived' && nowMs !== undefined &&
    (item.estimatedDateTime || item.scheduleDateTime) <= kstStamp(nowMs - ARRIVED_SHOWN_MS));

// 전광판에 남아 있는 편이 있는지 본다. 남아 있는 동안은 그 날짜를 계속 조회해, 응답에서 빠지면 따라 내린다.
export const hasPending = (items, nowMs) => items.some((item) => isDisplayed(item, nowMs));

// 이번 수집에서 조회할 날짜. 전날은 아직 본 적이 없거나 전광판에 남은 편이 있을 때만 덧붙인다.
export function pollDays(days, nowMs, lastPreviousDayPollMs = 0) {
  const dates = searchDays(nowMs);
  const yesterday = previousDay(nowMs);
  const unresolved = !days[yesterday] || hasPending(days[yesterday], nowMs);
  const polledYesterday =
    !dates.includes(yesterday) && unresolved && nowMs - lastPreviousDayPollMs >= PREVIOUS_DAY_POLL_MS;
  return { dates: polledYesterday ? [yesterday, ...dates] : dates, polledYesterday };
}

// 항공편은 조회 날짜별로 보관한다. 이번에 정상 조회한 날짜만 통째로 바꾸므로, 조회하지 않은 날짜의 편은
// 응답에 없다는 이유로 사라지지 않는다. 전날보다 오래된 날짜는 다시 확인할 방법이 없어 내린다.
export function mergeDays(days, fetched, nowMs) {
  const oldest = previousDay(nowMs);
  return Object.fromEntries(
    Object.entries({ ...days, ...fetched }).filter(([day]) => day >= oldest).sort(([a], [b]) => byText(a, b)),
  );
}

export const allItems = (days) => Object.values(days).flat();

// 항공편 ID는 언제나 'fid:편명@예정 운항일' 모양이다. fid는 사흘치 응답 3,469건에 빠짐없이 있었고 겹치지 않았지만,
// 겹칠 때만 모양을 바꾸면 한 편이 빠지는 순간 남은 편의 ID가 달라지므로 다른 편과 상관없이 같은 값이 나오게 한다.
// fid가 없으면 편명과 예정 일시로 구분한다. 변경 시각·게이트·상태처럼 운항 중에 바뀌는 값은 넣지 않는다.
export function flightIds(items) {
  const seen = new Map();
  return items.map(({ fid, flightId, scheduleDateTime }) => {
    const id = fid ? `${fid}:${flightId}@${scheduleDateTime.slice(0, 8)}` : `${flightId}@${scheduleDateTime}`;
    const nth = (seen.get(id) ?? 0) + 1;
    seen.set(id, nth);
    return nth === 1 ? id : `${id}#${nth}`; // 구분할 값이 모두 같은 행이 되풀이된 경우
  });
}

// 직전 목록과 새 목록의 게이트를 항공편 ID로 비교해, 변경으로 기록된 편의 ID 집합을 돌려준다.
// 한 번 기록된 편은 출발해 목록에서 빠질 때까지 유지한다. 비어 있다가 처음 배정된 것은 변경이 아니다.
export function trackGateChanges(previous, next, nowMs, changed = new Set()) {
  const previousIds = flightIds(previous);
  const before = new Map(previous.map((item, i) => [previousIds[i], item.gatenumber]));
  const watchFrom = kstStamp(nowMs + GATE_WATCH_MS); // 예정 시각이 이보다 이르면 3시간 안에 들어온 편
  const nextIds = flightIds(next);
  const result = new Set();
  next.forEach(({ gatenumber, scheduleDateTime }, i) => {
    const id = nextIds[i];
    const old = before.get(id);
    const movedInWindow = old && gatenumber && old !== gatenumber && scheduleDateTime <= watchFrom;
    if (changed.has(id) || movedInWindow) result.add(id);
  });
  return result;
}

// 도착 출구는 시간 제한 없이 바뀐 것을 모두 센다. 화면에 "이전 → 지금"으로 보여 줄 수 있게
// 항공편 ID → 바뀌기 직전 출구를 돌려준다. 여러 번 바뀌면 마지막으로 바뀌기 직전 값이 남는다.
// 한 번 기록된 편은 목록에서 빠질 때까지 유지한다. 비어 있다가 처음 배정된 것은 변경이 아니다.
export function trackExitChanges(previous, next, changed = new Map()) {
  const previousIds = flightIds(previous);
  const before = new Map(previous.map((item, i) => [previousIds[i], item.exitnumber]));
  const nextIds = flightIds(next);
  const result = new Map();
  next.forEach(({ exitnumber }, i) => {
    const id = nextIds[i];
    const old = before.get(id);
    if (old && exitnumber && old !== exitnumber) result.set(id, old);
    else if (changed.has(id)) result.set(id, changed.get(id));
  });
  return result;
}

const hhmm = (t) => (t ? `${t.slice(8, 10)}:${t.slice(10, 12)}` : '');
const spaced = (id) => id.replace(/^([A-Z0-9]{2})(?=\d)/, '$1 ');

// 편명 앞 두 글자가 항공사 코드다. 로고 파일명으로 쓰이므로 형식을 검사한다.
export const airlineCodes = (items) => [
  ...new Set(items.map((item) => item.flightId.slice(0, 2)).filter((c) => /^[A-Z0-9]{2}$/.test(c))),
];

// airport-languages.json의 언어 묶음 → 화면의 lang 값. J·C는 API(lang=J/C) 코드라 태그로 바꾸고,
// 나머지 묶음(zh-Hant, th, vi, ru 등)은 이름이 곧 태그다. J·C는 API에서 공항명을 받고,
// 나머지는 API가 주지 않는 언어라 airports-local.json에 직접 적는다.
const LOCAL_LANG_TAGS = { J: 'ja', C: 'zh' };
const localLangTag = (group) => (group ? LOCAL_LANG_TAGS[group] ?? group : '');

// T1·T2를 가리지 않고 표시 대상 전체를 예정 일시 순으로 돌려준다. 터미널은 화면에서 고른다.
// 출발과 도착은 같은 모양의 행이다. 도착에서 to·toKo·toLocal은 출발지이고, exit(출구)가 더 붙는다.
// 현재 시각은 도착 처리된 편을 내릴 때만 쓴다. 출발 목록은 같은 입력에 언제나 같은 결과가 나온다.
export function buildBoard(
  items,
  { ko = {}, local = {}, languages = {}, gateChanges = new Set(), exitChanges = new Map(), arrivals = false, now } = {},
) {
  const codeshares = new Map();
  for (const item of items) {
    if (item.codeshare !== 'Slave') continue;
    const key = `${item.masterflightid}|${item.scheduleDateTime}`;
    if (!codeshares.has(key)) codeshares.set(key, spaced(item.flightId));
  }

  const ids = flightIds(items);
  return items
    .map((item, i) => ({ item, id: ids[i], terminal: TERMINAL_OF[item.terminalid] }))
    .filter(({ item, terminal }) => terminal && isDisplayed(item, now))
    .sort((a, b) => byText(a.item.scheduleDateTime, b.item.scheduleDateTime))
    .map(({ item, id, terminal }) => ({
      id,
      terminal,
      scheduled: item.scheduleDateTime,
      time: hhmm(item.scheduleDateTime),
      new:
        item.estimatedDateTime && item.estimatedDateTime !== item.scheduleDateTime
          ? hhmm(item.estimatedDateTime)
          : '',
      flight: spaced(item.flightId),
      codeshare: codeshares.get(`${item.flightId}|${item.scheduleDateTime}`) ?? '',
      to: item.airport ?? '',
      toKo: ko[item.airportCode] ?? item.airport ?? '',
      toLocal: local[item.airportCode] ?? '',
      toLocalLang: localLangTag(languages[item.airportCode]),
      counters: item.chkinrange ?? '',
      gate: item.gatenumber ?? '',
      gateChanged: gateChanges.has(id),
      ...(arrivals && {
        exit: item.exitnumber ?? '',
        exitChanged: exitChanges.has(id),
        exitFrom: exitChanges.get(id) ?? '', // 바뀌기 직전 출구
      }),
      status: arrivals ? arrivalStatusLabel(item.remark) : statusLabel(item.remark),
    }));
}
