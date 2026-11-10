// 공공데이터 API를 흉내 내는 가상 서버. 실제 API와 호출 한도를 건드리지 않고 화면을 확인할 때 쓴다.
// 서버는 FIDS_ENDPOINT=http://127.0.0.1:4193/api 로 여기에 붙인다(.claude/launch.json의 fids-test).
// 항공사와 공항은 저장소에 로고와 이름이 이미 있는 것만 써서, 서버가 로고나 공항명을 새로 받아 오지 않게 한다.
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_PORT ?? 4193);
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const INTERVAL_MIN = 8;
const AIRLINES = ['KE', 'OZ', '7C', 'LJ', 'TW', 'BX', 'RS', 'DL', 'AF', 'KL', 'JL', 'NH', 'CX', 'SQ', 'TG', 'VN', 'QR', 'TK', 'CA', 'MU'];
const PARTNERS = ['DL', 'AF', 'KL', 'JL', 'NH'];
const AIRPORTS = [
  ['DAD', 'DA NANG'], ['IST', 'ISTANBUL'], ['SGN', 'HO CHI MINH'], ['HAN', 'HANOI'], ['DOH', 'DOHA'],
  ['TPE', 'TAIPEI'], ['KUL', 'KUALA LUMPUR'], ['HKG', 'HONG KONG'], ['MNL', 'MANILA'], ['FUK', 'FUKUOKA'],
  ['KIX', 'OSAKA/KANSAI'], ['NRT', 'TOKYO/NARITA'], ['BKK', 'BANGKOK'], ['PVG', 'SHANGHAI/PUDONG'], ['PEK', 'BEIJING'],
  ['SIN', 'SINGAPORE'], ['JFK', 'NEW YORK'], ['ATL', 'ATLANTA'], ['SYD', 'SYDNEY'], ['CTS', 'SAPPORO'],
];
const DOMESTIC_AIRPORTS = [['PUS', 'BUSAN'], ['CJU', 'JEJU']];

const pad = (n, width = 2) => String(n).padStart(width, '0');
const stamp = (day, minutes) => `${day}${pad(Math.floor(minutes / 60))}${pad(minutes % 60)}`;

// 출발까지 남은 시간에 따라 탑승 단계가 진행되고, 출발 시각이 지나면 Departure가 되어 전광판에서 빠진다.
function remarkFor(i, minutesLeft) {
  // 결항편이 종일 쌓여 화면을 채우지 않도록, 가상 데이터에서는 한 시간 뒤에 뺀다.
  if (i % 23 === 7) return minutesLeft < -60 ? 'Departure' : 'Cancel';
  if (i % 11 === 3) return minutesLeft < -40 ? 'Departure' : 'Delay';
  if (minutesLeft < 0) return 'Departure';
  if (minutesLeft < 10) return 'Gate Closed';
  if (minutesLeft < 20) return 'Final call';
  if (minutesLeft < 40) return 'Boarding';
  if (minutesLeft < 90) return 'Gate Open';
  return '';
}

function rowsFor(day) {
  const now = new Date(Date.now() + KST_OFFSET_MS);
  const today = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const nowMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  const dayOffset = day < today ? -1440 : day > today ? 1440 : 0;
  const rows = [];
  for (let i = 0, minutes = 5; minutes < 1440; i++, minutes += INTERVAL_MIN) {
    // 국내선이 전광판에서 빠지는지 볼 수 있게 몇 편은 국내선으로 둔다.
    const domestic = i % 13 === 5;
    const [airportCode, airport] = domestic ? DOMESTIC_AIRPORTS[i % DOMESTIC_AIRPORTS.length] : AIRPORTS[i % AIRPORTS.length];
    const flightId = `${AIRLINES[i % AIRLINES.length]}${pad(100 + i, 3)}`;
    const scheduleDateTime = stamp(day, minutes);
    const remark = remarkFor(i, minutes + dayOffset - nowMinutes);
    const delayed = remark === 'Delay' && minutes + 40 < 1440;
    const row = {
      fid: `${day}${pad(i, 4)}`,
      flightId,
      scheduleDateTime,
      estimatedDateTime: delayed ? stamp(day, minutes + 40) : scheduleDateTime,
      airport,
      airportCode,
      chkinrange: `${'ABCDEFGHJKLMN'[i % 13]}${pad(1 + (i % 3) * 6)}-${'ABCDEFGHJKLMN'[i % 13]}${pad(6 + (i % 3) * 6)}`,
      gatenumber: String(i % 2 ? 230 + (i % 38) : 6 + (i % 44)),
      codeshare: 'Master',
      masterflightid: '',
      remark,
      terminalid: i % 2 ? 'P03' : i % 4 ? 'P02' : 'P01',
      typeOfFlight: domestic ? 'D' : 'I',
    };
    rows.push(row);
    if (i % 5 === 0) {
      rows.push({ ...row, fid: `${row.fid}S`, flightId: `${PARTNERS[i % PARTNERS.length]}${7000 + i}`, codeshare: 'Slave', masterflightid: flightId });
    }
  }
  return rows;
}

// 도착편. 실제 응답처럼 도착 처리(Arrived)된 편도 하루치에 그대로 남는다. 결항·회항은 한 시간 뒤 응답에서 뺀다.
// 결항·회항의 실제 영문 표기는 아직 보지 못해 화면이 받는 표기(Cancelled, Diverted)로 둔다.
function arrivalRemarkFor(i, minutesLeft) {
  if (i % 23 === 7) return minutesLeft < -60 ? null : 'Cancelled';
  if (i % 29 === 11) return minutesLeft < -60 ? null : 'Diverted';
  if (minutesLeft <= 0) return 'Arrived';
  if (minutesLeft <= 10) return 'Landing';
  if (i % 11 === 3) return 'Delayed';
  return '';
}

function arrivalRowsFor(day) {
  const now = new Date(Date.now() + KST_OFFSET_MS);
  const today = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const nowMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  const dayOffset = day < today ? -1440 : day > today ? 1440 : 0;
  const rows = [];
  for (let i = 0, minutes = 3; minutes < 1440; i++, minutes += INTERVAL_MIN) {
    const domestic = i % 13 === 5;
    const [airportCode, airport] = domestic ? DOMESTIC_AIRPORTS[i % DOMESTIC_AIRPORTS.length] : AIRPORTS[(i * 7) % AIRPORTS.length];
    const flightId = `${AIRLINES[(i * 3) % AIRLINES.length]}${pad(500 + i, 3)}`;
    const late = i % 11 === 3 && minutes + 35 < 1440;
    const arrival = late ? minutes + 35 : minutes;
    const remark = arrivalRemarkFor(i, arrival + dayOffset - nowMinutes);
    if (remark === null) continue;
    const row = {
      fid: `A${day}${pad(i, 4)}`,
      flightId,
      scheduleDateTime: stamp(day, minutes),
      estimatedDateTime: stamp(day, arrival),
      airport,
      airportCode,
      gatenumber: String(i % 2 ? 230 + (i % 38) : 6 + (i % 44)),
      carousel: String(1 + (i % 20)),
      // 출구 변경 표시를 볼 수 있게 일곱 편에 한 편은 2분마다 출구가 바뀐다.
      exitnumber: domestic ? 'Domestic Flight' : 'ABCDE'[(i + (i % 7 === 2 ? Math.floor(nowMinutes / 2) : 0)) % 5],
      codeshare: 'Master',
      masterflightid: '',
      remark,
      terminalid: i % 2 ? 'P03' : i % 4 ? 'P02' : 'P01',
      typeOfFlight: domestic ? 'D' : 'I',
    };
    rows.push(row);
    if (i % 4 === 0) {
      rows.push({ ...row, fid: `${row.fid}S`, flightId: `${PARTNERS[i % PARTNERS.length]}${8000 + i}`, codeshare: 'Slave', masterflightid: flightId });
    }
  }
  return rows;
}

// 서버는 FIDS_ENDPOINT 뒤에 오퍼레이션 이름을 붙여 부른다. 이름에 Arrivals가 있으면 도착편을 준다.
createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const day = url.searchParams.get('searchday') ?? '';
  const build = url.pathname.includes('Arrivals') ? arrivalRowsFor : rowsFor;
  const items = /^\d{8}$/.test(day) && url.searchParams.get('pageNo') === '1' ? build(day) : [];
  const totalCount = /^\d{8}$/.test(day) ? build(day).length : 0;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ response: { header: { resultCode: '00', resultMsg: 'NORMAL SERVICE.' }, body: { totalCount, items } } }));
}).listen(PORT, '127.0.0.1', () => console.log(`가상 API http://127.0.0.1:${PORT}/api`));
