const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSystemProxy, claudeProxyEnv } = require('../system-proxy.cjs');

test('system proxy uses one isolated Chromium session for both requests and resolution', async () => {
  const calls = [];
  const system = createSystemProxy({ fromPartition(name, options) {
    calls.push([name, options]);
    return {
      async setProxy(config) { calls.push(config); },
      fetch(url, options) { calls.push([url, options]); return 'body'; },
      resolveProxy(url) { calls.push(url); return 'DIRECT'; }
    };
  } });
  const url = 'https://api.example.test/models';
  assert.deepEqual(await Promise.all([system.fetch(url, { method: 'GET' }), system.resolve(url)]), ['body', 'DIRECT']);
  assert.deepEqual(calls, [['claude-desk-system-proxy', { cache: false }], { mode: 'system' }, [url, { method: 'GET', credentials: 'omit' }], url]);
});

test('Claude uses HTTP and HTTPS proxy routes, honors direct and existing configuration, and keeps loopback local', async () => {
  let route = 'PROXY 127.0.0.1:7890; DIRECT';
  let lookups = 0;
  const system = { async resolve(url) { lookups++; assert.equal(url, 'https://api.example.test/custom/v1/messages'); return route; } };
  const base = 'https://user:password@api.example.test/custom/?key=secret';
  const env = await claudeProxyEnv(system, base, { NO_PROXY: 'internal.example.test' });
  assert.equal(env.https_proxy, 'http://127.0.0.1:7890');
  assert.equal(env.HTTP_PROXY, env.https_proxy);
  assert.equal(env.no_proxy, 'internal.example.test,localhost,127.0.0.1,::1');
  route = 'HTTPS proxy.example.test:9443';
  assert.equal((await claudeProxyEnv(system, base, {})).HTTPS_PROXY, 'https://proxy.example.test:9443');
  route = 'DIRECT';
  assert.equal(await claudeProxyEnv(system, base, {}), null);
  assert.equal(await claudeProxyEnv(system, base, { http_proxy: 'http://manual.example.test:3128' }), null);
  assert.equal(lookups, 3);
  route = 'SOCKS5 127.0.0.1:7891';
  await assert.rejects(claudeProxyEnv(system, base, {}), /HTTP 或 HTTPS/);
});
