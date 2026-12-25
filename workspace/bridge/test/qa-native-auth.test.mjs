import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createSilentQaClient, authenticateNative, ensureCallbackPort, authConfig, loginConfiguration, validateLoginUrl, withoutNativeBrowserLaunch } from '../qa-native-auth.mjs';

const failure = (message, status) => Object.assign(new Error(message), { status });
function fixture(options = {}) {
  let cache = options.cache ?? {}, refreshCalls = 0, interactive = 0, writes = 0, requests = 0;
  class QaClient {
    constructor(config) { this.config = config; this.token = null; this.tokenPromise = null; }
    async getToken() { interactive++; throw new Error('Original interactive authentication must never be reached'); }
    async exchangeAccessToken(value) { assert.equal(value, 'fresh-access'); return 'fresh-qa'; }
    configJwtLifetime() { return 86400000; }
    async loginWithPassword() { return 'password-qa'; }
    async get(path, query) { return this.request('GET', path, query); }
    async request(method, path, query) {
      requests++; const token = await this.getToken();
      if (options.failFirstRequest && requests === 1) throw failure('redirect secret', 302);
      if (options.httpStatus) throw failure('private backend body', options.httpStatus);
      return { token, path, query };
    }
  }
  const native = { QaClient, loadTokenCache: async () => cache,
    saveTokenCache: async (_config, value) => { writes++; cache = value; }, decodeJwtExpires: () => null,
    refreshAccessToken: async () => { refreshCalls++; if (options.refreshFailure) throw options.refreshFailure; return { accessToken: 'fresh-access', refreshToken: 'rotated' }; },
    acquireTokenByCode: async () => { interactive++; return { accessToken: 'fresh-access', refreshToken: 'manual-refresh' }; } };
  const Client = createSilentQaClient(native), config = { azureRedirectUri: 'http://127.0.0.1:0/callback', ...options.config }, client = new Client(config);
  return { client, native, config, stats: () => ({ cache, refreshCalls, interactive, writes, requests }) };
}

test('cold or expired cache never invokes original interactive token acquisition', async () => {
  for (const cache of [{}, { qaJwt: 'expired', qaJwtExpiresAt: 1 }]) {
    const f = fixture({ cache });
    await assert.rejects(f.client.get('/projects/list'), { code: 'QA_AUTH_REQUIRED' });
    assert.equal(f.stats().interactive, 0); assert.equal(f.stats().refreshCalls, 0);
  }
});

test('valid cache is used without refreshing, and concurrent silent refresh rotates cache only once', async () => {
  const cached = fixture({ cache: { qaJwt: 'cached', qaJwtExpiresAt: Date.now() + 3600000 } });
  assert.equal(await cached.client.getToken(), 'cached'); assert.equal(cached.stats().refreshCalls, 0);
  const fresh = fixture({ cache: { refreshToken: 'old', qaJwt: 'expired', qaJwtExpiresAt: 1 } });
  assert.deepEqual(await Promise.all([fresh.client.getToken(), fresh.client.getToken()]), ['fresh-qa', 'fresh-qa']);
  assert.equal(fresh.stats().refreshCalls, 1); assert.equal(fresh.stats().writes, 1); assert.equal(fresh.stats().cache.refreshToken, 'rotated');
  assert.equal(fresh.stats().interactive, 0);
});

test('explicit refresh revocation needs login; VPN/network failures do not claim expiration', async () => {
  for (const [cause, code] of [[failure('Microsoft token refresh failed: invalid_grant secret'), 'QA_AUTH_REQUIRED'], [new TypeError('fetch failed private'), 'QA_AUTH_UNAVAILABLE']]) {
    const f = fixture({ cache: { refreshToken: 'old' }, refreshFailure: cause });
    await assert.rejects(f.client.getToken(), value => value.code === code && value.message === code);
    assert.equal(f.stats().interactive, 0); assert.equal(f.stats().writes, 0);
  }
});

test('QA rejecting a still-cached JWT gets one forced silent refresh and preserves the native GET', async () => {
  const f = fixture({ cache: { qaJwt: 'cached', qaJwtExpiresAt: Date.now() + 3600000, refreshToken: 'old' }, failFirstRequest: true });
  const result = await f.client.get('/issues/list', { pId: 7 });
  assert.equal(result.token, 'fresh-qa'); assert.deepEqual(result.query, { pId: 7 });
  assert.equal(f.stats().requests, 2); assert.equal(f.stats().refreshCalls, 1); assert.equal(f.stats().interactive, 0);
});

test('HTTP403 remains a permission failure, while revoked explicit JWT does not trigger interactive login', async () => {
  const forbidden = fixture({ cache: { qaJwt: 'cached', qaJwtExpiresAt: Date.now() + 3600000 }, httpStatus: 403 });
  await assert.rejects(forbidden.client.get('/issues/list'), { status: 403 }); assert.equal(forbidden.stats().refreshCalls, 0);
  const explicit = fixture({ config: { jwtToken: 'explicit' }, httpStatus: 401 });
  await assert.rejects(explicit.client.get('/issues/list'), { code: 'QA_AUTH_REQUIRED' }); assert.equal(explicit.stats().interactive, 0);
});

test('manual login checks callback availability before opening the browser', async () => {
  const server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const f = fixture({ config: { azureRedirectUri: `http://localhost:${server.address().port}/callback` } });
  try { await assert.rejects(authenticateNative(f.native, f.config), { code: 'QA_AUTH_CALLBACK_BUSY' }); }
  finally { await new Promise(resolve => server.close(resolve)); }
  assert.equal(f.stats().interactive, 0);
  await assert.rejects(ensureCallbackPort({ azureRedirectUri: 'https://example.invalid/callback' }), { code: 'QA_AUTH_CALLBACK_INVALID' });
});

test('only explicit manual login invokes one native flow and saves a cache after a real business GET', async () => {
  const port = createServer(); await new Promise(resolve => port.listen(0, '127.0.0.1', resolve)); const number = port.address().port; await new Promise(resolve => port.close(resolve));
  const f = fixture({ config: { azureRedirectUri: `http://localhost:${number}/callback` } });
  assert.deepEqual(await authenticateNative(f.native, f.config), { status: 'authenticated' });
  assert.equal(f.stats().interactive, 1); assert.equal(f.stats().requests, 1); assert.equal(f.stats().writes, 1);
  assert.equal(f.stats().cache.refreshToken, 'manual-refresh');
});

test('a failed manual post-login business check cannot fall back to another interactive window', async () => {
  const port = createServer(); await new Promise(resolve => port.listen(0, '127.0.0.1', resolve)); const number = port.address().port; await new Promise(resolve => port.close(resolve));
  const f = fixture({ config: { azureRedirectUri: `http://localhost:${number}/callback` }, httpStatus: 401 });
  await assert.rejects(authenticateNative(f.native, f.config), { code: 'QA_AUTH_VERIFY_FAILED', phase: 'verify' });
  assert.equal(f.stats().interactive, 1); assert.equal(f.stats().writes, 0);
});

test('compatibility removes exactly one native browser call and preserves every other source byte', () => {
  const source = 'before\n    openBrowser(authUrl.toString());\nafter';
  assert.equal(withoutNativeBrowserLaunch(source), 'before\n\nafter');
  for (const invalid of ['none', source + source]) assert.throws(() => withoutNativeBrowserLaunch(invalid), { code: 'QA_NATIVE_UNSUPPORTED' });
});

test('complete authorize URL preserves scopes and rejects the cmd-truncated client-only URL', () => {
  const config = loginConfiguration({}), auth = authConfig(config);
  const url = new URL(`https://login.microsoftonline.com/${auth.tenantId}/oauth2/v2.0/authorize`);
  for (const [name, value] of Object.entries({ client_id: auth.clientId, response_type: 'code', redirect_uri: auth.redirectUri,
    scope: auth.scopes, code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', state: 'b'.repeat(22) })) url.searchParams.set(name, value);
  assert.equal(new URL(validateLoginUrl(url.toString(), config)).searchParams.get('scope'), config.azureScopes);
  const truncated = new URL(url); truncated.search = ''; truncated.searchParams.set('client_id', auth.clientId);
  assert.throws(() => validateLoginUrl(truncated.toString(), config), { code: 'QA_AUTH_URL_INVALID' });
  for (const name of ['scope', 'redirect_uri', 'code_challenge', 'state']) {
    const missing = new URL(url); missing.searchParams.delete(name);
    assert.throws(() => validateLoginUrl(missing.toString(), config), { code: 'QA_AUTH_URL_INVALID' });
  }
});

test('manual failures retain a fixed phase/code without leaking native authorization details', async () => {
  const port = createServer(); await new Promise(resolve => port.listen(0, '127.0.0.1', resolve)); const number = port.address().port; await new Promise(resolve => port.close(resolve));
  for (const [message, code] of [['Login timed out. Please retry the authentication.', 'QA_AUTH_TIMEOUT'], ['Microsoft returned error during login: access_denied', 'QA_AUTH_CANCELLED'], ['secret token body', 'QA_AUTH_FAILED']]) {
    const f = fixture({ config: { azureRedirectUri: `http://localhost:${number}/callback` } });
    f.native.acquireTokenByCode = async () => { throw new Error(message); };
    await assert.rejects(authenticateNative(f.native, f.config), cause => cause.code === code && cause.phase === 'authorize' && cause.message === code);
  }
});
