// Render 전환 중에는 직전 인스턴스가 응답할 수도 있다.
export async function probe(origin, instance, request = fetch) {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  try {
    const res = await request(new URL('/healthz', origin), {
      signal: AbortSignal.timeout(30_000), redirect: 'manual', cache: 'no-store',
    });
    const responder = res.headers.get('x-fids-instance');
    const target = !responder ? 'unknown' : responder === instance ? 'self' : 'other';
    const ok = res.status === 204 && target === 'self';
    const message = `HTTP ${res.status} target=${target} durationMs=${elapsed()}`;
    await res.body?.cancel().catch(() => {});
    return { ok, message };
  } catch (err) {
    return { ok: false, message: `${err.name} code=${err.cause?.code ?? 'unknown'} durationMs=${elapsed()}` };
  }
}

export function startKeepAlive(origin, instance) {
  if (!origin) {
    console.log('[keep-alive] disabled: RENDER_EXTERNAL_URL missing');
    return;
  }
  console.log('[keep-alive] enabled interval=300s timeout=30s retry=60s');
  async function run(attempt = 1) {
    const { ok, message } = await probe(origin, instance);
    const log = ok ? console.log : console.error;
    log(`[keep-alive] ${ok ? 'ok' : 'failed'} attempt=${attempt} ${message}`);
    if (!ok && attempt === 1) setTimeout(() => run(2), 60_000);
  }
  run();
  setInterval(run, 300_000);
}
