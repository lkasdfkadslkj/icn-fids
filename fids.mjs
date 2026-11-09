// API 응답(lang=E)을 전광판 행으로 바꾸는 순수 로직. 서버 환경에 의존하지 않는다.

// P02는 탑승동 출발편으로, 체크인은 T1에서 한다.
export const TERMINALS = { T1: ['P01', 'P02'], T2: ['P03'] };

// 전광판 Status는 빈 값을 빼면 Delayed와 Go To Gate 두 가지만 쓴다.
const DELAYED_REMARKS = new Set(['Delay', 'Cancel']);
const statusLabel = (remark) => {
  if (!remark) return '';
  return DELAYED_REMARKS.has(remark) ? 'Delayed' : 'Go To Gate';
};

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const GRACE_MS = 60 * 60 * 1000; // 표시 시각이 이만큼 지난 편은 내린다

// 'YYYYMMDDHHmm' 형식의 KST 시각. API 일시와 문자열로 바로 비교할 수 있다.
export function kstStamp(ms) {
  return new Date(ms + KST_OFFSET_MS).toISOString().replace(/\D/g, '').slice(0, 12);
}

// 조회 일자는 예정일 기준이라 자정 전후에는 이틀치가 필요하다.
export function searchDays(nowMs) {
  const hour = Number(kstStamp(nowMs).slice(8, 10));
  const offsets = [0];
  if (hour < 3) offsets.unshift(-1); // 전날 편이 자정을 넘겨 지연된 경우
  if (hour >= 20) offsets.push(1); // 다음날 새벽 출발편
  return offsets.map((d) => kstStamp(nowMs + d * 24 * 60 * 60 * 1000).slice(0, 8));
}

const hhmm = (t) => (t ? `${t.slice(8, 10)}:${t.slice(10, 12)}` : '');
const spaced = (id) => id.replace(/^([A-Z0-9]{2})(?=\d)/, '$1 ');

// 편명 앞 두 글자가 항공사 코드다. 로고 파일명으로 쓰이므로 형식을 검사한다.
export const airlineCodes = (items) => [
  ...new Set(items.map((item) => item.flightId.slice(0, 2)).filter((c) => /^[A-Z0-9]{2}$/.test(c))),
];

const LOCAL_LANG_TAGS = { J: 'ja', C: 'zh' };

export function buildBoard(items, terminal, nowMs, { ko = {}, local = {}, languages = {} } = {}) {
  const codeshares = new Map();
  for (const item of items) {
    if (item.codeshare !== 'Slave') continue;
    const key = `${item.masterflightid}|${item.scheduleDateTime}`;
    if (!codeshares.has(key)) codeshares.set(key, spaced(item.flightId));
  }

  const cutoff = kstStamp(nowMs - GRACE_MS);
  return items
    .filter(
      (item) =>
        item.codeshare === 'Master' &&
        TERMINALS[terminal].includes(item.terminalid) &&
        item.remark !== 'Departure' &&
        (item.estimatedDateTime || item.scheduleDateTime) >= cutoff,
    )
    .sort((a, b) => a.scheduleDateTime.localeCompare(b.scheduleDateTime))
    .map((item) => ({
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
      toLocalLang: LOCAL_LANG_TAGS[languages[item.airportCode]] ?? '',
      counters: item.chkinrange ?? '',
      status: statusLabel(item.remark),
    }));
}
