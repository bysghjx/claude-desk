function createSystemProxy(session) {
  let ready;
  function getSession() {
    if (!ready) {
      const isolated = session.fromPartition('claude-desk-system-proxy', { cache: false });
      ready = isolated.setProxy({ mode: 'system' }).then(() => isolated);
      ready.catch(() => { ready = null; });
    }
    return ready;
  }
  return {
    async fetch(url, options) {
      return (await getSession()).fetch(url, { ...options, credentials: 'omit' });
    },
    async resolve(url) {
      return (await getSession()).resolveProxy(url);
    }
  };
}

async function claudeProxyEnv(systemProxy, baseUrl, env) {
  if (env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY) return null;
  const url = new URL(baseUrl);
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '') + '/v1/messages';
  let routes;
  try { routes = await systemProxy.resolve(url.href); }
  catch { throw Error('无法读取系统代理，请检查 Windows 代理设置'); }
  for (const route of routes.split(';').map(value => value.trim())) {
    if (route === 'DIRECT') return null;
    const [, protocol, address] = /^(PROXY|HTTPS)\s+([^\s/@?#\\]+)$/.exec(route) || [];
    if (!address) continue;
    const proxy = new URL(`${protocol === 'HTTPS' ? 'https' : 'http'}://${address}`).origin;
    const bypass = [env.no_proxy || env.NO_PROXY, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(',');
    return { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: bypass, no_proxy: bypass };
  }
  throw Error('Claude Code 需要 HTTP 或 HTTPS 系统代理');
}

module.exports = { createSystemProxy, claudeProxyEnv };
