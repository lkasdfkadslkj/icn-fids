import test from 'node:test';
import assert from 'node:assert/strict';
import { probe } from '../keep-alive.mjs';

test('only a fresh 204 from the same process confirms the self-request', async () => {
  for (const [status, id, expected] of [[204,'a',true], [204,'b',false], [204,'',false], [503,'a',false], [302,'a',false]]) {
    const result = await probe('https://example.org', 'a', async (url, options) => {
      assert.equal(url.pathname, '/healthz');
      assert.equal(options.redirect, 'manual');
      return new Response(null, { status, headers: { 'x-fids-instance': id } });
    });
    assert.equal(result.ok, expected);
    assert.match(result.message, new RegExp('HTTP ' + status + ' .*durationMs='));
  }
});

test('network errors omit sensitive URL details', async () => {
  const result = await probe('https://example.org', 'a', async () => {
    throw new DOMException('private details', 'TimeoutError');
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /^TimeoutError code=unknown durationMs=\d+$/);
});
