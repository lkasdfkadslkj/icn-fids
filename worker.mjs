// Cloudflare Worker 어댑터. 5분마다 Cron이 수집해 KV에 저장하고, 요청은 KV에 저장된 공개 응답만 읽는다.
// 방문, 새로고침, 304, KV에 값이 없는 경우 어느 것도 공공데이터 API를 호출하지 않는다.
import airportLanguageGroups from './airport-languages.json';
import airportsKo from './airports-ko.json';
import airportsLocal from './airports-local.json';
import { boardHeaders, boardMetadata, collect, emptyState, etagMatches, renderBoard, restoreState } from './collector.mjs';

// 수집 상태와 공개 응답을 따로 둔다. 요청 처리에서는 공개 응답 하나만 읽고, 큰 수집 상태는 건드리지 않는다.
const STATE_KEY = 'collector:v1';
// 값은 미리 직렬화한 본문이고, ETag·수집 시각·실패 여부는 같은 키의 메타데이터다.
// 한 번의 쓰기로 함께 바뀌므로 서로 다른 세대의 본문과 헤더가 섞이지 않는다.
const BOARD_KEY = 'board:v1';
const RUN_DEADLINE_MS = 90_000; // 다음 5분 주기와 겹치지 않게 수집 전체에 기한을 둔다

const languages = {};
for (const [lang, codes] of Object.entries(airportLanguageGroups)) {
  for (const code of codes) languages[code] = lang;
}
const names = { ko: airportsKo, local: airportsLocal, languages };

// 요청 주소에 인증키가 들어 있으므로 오류 문구에 섞여 나오지 않게 한다.
const safeMessage = (err) => String(err?.message ?? err).replace(/serviceKey=[^&\s]+/gi, 'serviceKey=…');

async function runCollector(env, scheduledTime) {
  const kv = env.FIDS_KV;
  try {
    if (!env.SERVICE_KEY) throw new Error('SERVICE_KEY가 등록되지 않음');
    const saved = await kv.get(STATE_KEY, 'json');
    const state = saved?.schemaVersion === 1 ? restoreState(saved) : emptyState();
    // KV는 정확히 한 번 실행을 보장하지 않는다. 같은 일정이 다시 오거나 옛 실행이 늦게 온 경우만 가려낸다.
    if (state.runAt >= scheduledTime) {
      console.log(`이미 반영된 일정이라 건너뜀: ${new Date(scheduledTime).toISOString()}`);
      return;
    }
    const result = await collect(state, {
      endpoint: env.FIDS_ENDPOINT, // 가상 응답 검증용. 운영에는 설정하지 않으며 요청으로는 바꿀 수 없다
      serviceKey: env.SERVICE_KEY,
      signal: AbortSignal.timeout(RUN_DEADLINE_MS),
    });
    const board = await renderBoard(result.state, names);
    const stateText = JSON.stringify(result.state);
    // 수집 상태를 먼저 쓴다. 공개 응답 쓰기가 실패하면 공개 응답은 직전 세대 그대로 남고, 다음 수집이 다시 만든다.
    await kv.put(STATE_KEY, stateText);
    await kv.put(BOARD_KEY, board.body, {
      metadata: { ...boardMetadata(result.state, board.etag), runAt: result.state.runAt },
    });
    for (const [direction, error] of Object.entries(result.errors)) console.error(`${direction} 갱신 실패: ${safeMessage(error)}`);
    const rows = Object.values(result.state.days).reduce((sum, day) => sum + day.length, 0);
    console.log(`${result.dates.join('·')} 조회, ${rows}행 보관, 상태 ${stateText.length}자, 본문 ${board.body.length}자, ${board.etag}`);
  } catch (err) {
    console.error(`갱신 실패: ${safeMessage(err)}`);
    await markFailed(kv);
  }
}

// 마지막 정상 본문과 수집 시각은 그대로 두고 실패 표시만 더한다.
// 이 쓰기마저 실패하면 수집 시각이 멈추므로 10분 뒤부터 시간 기준으로 지연이 드러난다.
async function markFailed(kv) {
  try {
    const { value, metadata } = await kv.getWithMetadata(BOARD_KEY, 'text');
    if (value === null || !metadata) return;
    await kv.put(BOARD_KEY, value, { metadata: {
      ...metadata, pollFailed: true, failedAt: Date.now(),
      departures: { updatedAt: metadata.departures?.updatedAt ?? metadata.updatedAt, pollFailed: true },
      arrivals: { updatedAt: metadata.arrivals?.updatedAt ?? metadata.updatedAt, pollFailed: true },
    } });
  } catch (err) {
    console.error(`실패 상태 저장 실패: ${safeMessage(err)}`);
  }
}

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });

async function flights(request, env) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json(405, { error: 'method not allowed' }, { allow: 'GET, HEAD' });
  }
  const { value, metadata } = await env.FIDS_KV.getWithMetadata(BOARD_KEY, 'stream');
  // 아직 한 번도 수집하지 못했으면 빈 목록을 정상 데이터처럼 내지 않는다. 화면은 이를 불러오기 실패로 표시한다.
  if (value === null || !metadata?.etag) {
    return json(503, { error: 'not collected yet' }, { 'cache-control': 'no-store', 'retry-after': '60' });
  }
  const headers = boardHeaders(metadata);
  if (etagMatches(request.headers.get('if-none-match'), metadata.etag)) {
    await value.cancel();
    return new Response(null, { status: 304, headers });
  }
  headers['content-type'] = 'application/json; charset=utf-8';
  if (request.method === 'HEAD') {
    await value.cancel();
    return new Response(null, { headers });
  }
  return new Response(value, { headers }); // 저장된 본문을 파싱하지 않고 그대로 흘려보낸다
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/flights') return flights(request, env);
    if (pathname.startsWith('/api/')) return json(404, { error: 'not found' });
    return new Response('Not found', { status: 404 }); // 정적 자산에 없는 경로
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runCollector(env, controller.scheduledTime));
  },
};
