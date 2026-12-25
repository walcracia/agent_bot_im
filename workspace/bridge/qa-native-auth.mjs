import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const fail = code => Object.assign(new Error(code), { code });
const skew = 5 * 60 * 1000;
const defaults = { azureTenantId: 'ef3a21aa-4df9-4d4b-980f-a9f471ffe3d3', azureClientId: '1c89597b-ec5a-4022-a522-4d98151c3c71',
  azureRedirectUri: 'http://localhost:8401/callback', azureScopes: 'https://graph.microsoft.com/User.Read openid profile email offline_access' };
const required = cause => /^Microsoft token refresh failed: (?:invalid_grant|interaction_required|login_required|consent_required)\b/u.test(String(cause?.message));
const pins = {
  'dist/client.js': 'b68cb1fbc92c22c7f4a4b0b9d290879e396eaea13c530b59f00d11af7a1d324b',
  'dist/config.js': 'dc5a9712edcc3a5923f0fca367be752931bd9f976b871a9839282493c7643ed7',
  'dist/msal.js': '3575c7cb81bbb929298193320594d5aa8793b654cf78560b7132497025c51d1b',
  'dist/tools/register.js': 'e0284ded66f3940b9716479ef613d301a47c71f7fe6c47ca439de83c8575df57',
  'dist/tools/helpers.js': '03879e053dfbb397eed3f8beae1af30649ce6c4a22684550a601f5e06d5451da',
  'dist/tools/issues.js': '84f27f1ac9ee2302d5880e821f2d5e3e639e1aa9b2145be17e171d2caca5885e',
  'dist/tools/files.js': '4abcbf71d4efe107855f92b2c0dc045c0ed72778d72fb4b3cc7ed7c0835e86bb',
  'dist/tools/projects.js': '40a423c277278feeb205deaa5bb454950e4c53d71a91c802e06cde7d10206bc5',
};

/** The sole compatibility edit: preserve every native byte except its broken shell opener. */
export function withoutNativeBrowserLaunch(source) {
  const call = '    openBrowser(authUrl.toString());';
  if (source.split(call).length !== 2) throw fail('QA_NATIVE_UNSUPPORTED');
  return source.replace(call, '');
}

export function validateLoginUrl(value, expected = defaults) {
  let url;
  try { url = new URL(value); } catch { throw fail('QA_AUTH_URL_INVALID'); }
  const fields = ['client_id', 'response_type', 'redirect_uri', 'scope', 'code_challenge', 'code_challenge_method', 'state'];
  const scopes = text => String(text).trim().split(/\s+/u).sort().join(' ');
  if (url.origin !== 'https://login.microsoftonline.com' || url.pathname !== `/${expected.azureTenantId}/oauth2/v2.0/authorize`
    || url.username || url.password || url.hash || [...url.searchParams.keys()].length !== fields.length
    || fields.some(name => url.searchParams.getAll(name).length !== 1)
    || url.searchParams.get('client_id') !== expected.azureClientId || url.searchParams.get('response_type') !== 'code'
    || url.searchParams.get('redirect_uri') !== expected.azureRedirectUri || scopes(url.searchParams.get('scope')) !== scopes(expected.azureScopes)
    || !url.searchParams.get('scope') || url.searchParams.get('code_challenge_method') !== 'S256'
    || !/^[A-Za-z0-9_-]{43}$/u.test(url.searchParams.get('code_challenge')) || !/^[A-Za-z0-9_-]{22}$/u.test(url.searchParams.get('state'))) throw fail('QA_AUTH_URL_INVALID');
  return url.toString();
}

export function loginConfiguration(env) {
  return Object.fromEntries(Object.entries(defaults).map(([name, fallback]) => [name, env[({ azureTenantId: 'QA_AZURE_TENANT_ID', azureClientId: 'QA_AZURE_CLIENT_ID', azureRedirectUri: 'QA_AZURE_REDIRECT_URI', azureScopes: 'QA_AZURE_SCOPES' })[name]] || fallback]));
}

/** Only an explicit login calls this; URL stays out of a shell command string. */
export async function openLoginUrl(url, env = process.env) {
  url = validateLoginUrl(url, loginConfiguration(env));
  try {
    if (process.platform === 'win32') {
      const script = '$ErrorActionPreference="Stop"; Start-Process -FilePath $env:TEAMPLAY_QA_LOGIN_URL';
      const command = join(env.SYSTEMROOT || env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
      await promisify(execFile)(command, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { env: { ...env, TEAMPLAY_QA_LOGIN_URL: url }, windowsHide: true, timeout: 15000 });
    } else await promisify(execFile)(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { env, timeout: 15000 });
  } catch { throw fail('QA_AUTH_LAUNCH_FAILED'); }
}

/** Load only the supported trusted installation; never fall back to its interactive entry. */
export async function loadNativeQa(packagePath) {
  const root = resolve(packagePath), metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (metadata.name !== 'qa-server-mcp' || metadata.version !== '1.0.5') throw fail('QA_NATIVE_UNSUPPORTED');
  for (const [file, expected] of Object.entries(pins)) {
    if (createHash('sha256').update(await readFile(join(root, file))).digest('hex') !== expected) throw fail('QA_NATIVE_UNSUPPORTED');
  }
  const require = createRequire(join(root, 'package.json'));
  await import(pathToFileURL(require.resolve('dotenv/config')).href);
  const load = file => import(pathToFileURL(join(root, file)).href);
  const [client, msal, config, issues, files, projects, sdk, transport] = await Promise.all([
    load('dist/client.js'), load('dist/msal.js'), load('dist/config.js'), load('dist/tools/issues.js'), load('dist/tools/files.js'), load('dist/tools/projects.js'),
    import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/server/mcp.js')).href),
    import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/server/stdio.js')).href),
  ]);
  const source = await readFile(join(root, 'dist/msal.js'), 'utf8');
  if (createHash('sha256').update(source).digest('hex') !== pins['dist/msal.js']) throw fail('QA_NATIVE_UNSUPPORTED');
  const browserless = await import('data:text/javascript;base64,' + Buffer.from(withoutNativeBrowserLaunch(source)).toString('base64'));
  return { ...client, ...msal, ...config, ...issues, ...files, ...projects, ...sdk, ...transport, acquireTokenByCode: browserless.acquireTokenByCode };
}

export function authConfig(config) {
  return { tenantId: config.azureTenantId, clientId: config.azureClientId, scopes: config.azureScopes,
    redirectUri: config.azureRedirectUri, tokenCachePath: config.tokenCachePath };
}

/** Replace authentication policy, preserving native business HTTP behavior and tool recipes. */
export function createSilentQaClient(native) {
  return class SilentQaClient extends native.QaClient {
    async getToken() {
      if (this.config.jwtToken) return this.config.jwtToken;
      if (this.token) return this.token;
      if (this.tokenPromise) return this.tokenPromise;
      this.tokenPromise = (async () => {
        if (this.config.username) {
          if (!this.config.password) throw fail('QA_AUTH_REQUIRED');
          this.token = await this.loginWithPassword(); return this.token;
        }
        const config = authConfig(this.config), cache = await native.loadTokenCache(config);
        if (!this.forceRefresh && cache.qaJwt && Number.isFinite(cache.qaJwtExpiresAt) && cache.qaJwtExpiresAt - skew > Date.now()) {
          this.token = cache.qaJwt; return this.token;
        }
        if (!cache.refreshToken) throw fail('QA_AUTH_REQUIRED');
        const fresh = await native.refreshAccessToken(config, cache.refreshToken);
        this.token = await this.exchangeAccessToken(fresh.accessToken);
        await native.saveTokenCache(config, { ...cache, refreshToken: fresh.refreshToken ?? cache.refreshToken,
          qaJwt: this.token, qaJwtExpiresAt: native.decodeJwtExpires(this.token) ?? Date.now() + this.configJwtLifetime() });
        return this.token;
      })();
      try { const token = await this.tokenPromise; this.authFailure = null; return token; }
      catch (cause) {
        const code = cause?.code === 'QA_AUTH_REQUIRED' || required(cause) || cause?.status === 401 ? 'QA_AUTH_REQUIRED' : 'QA_AUTH_UNAVAILABLE';
        this.authFailure = code; throw fail(code);
      } finally { this.tokenPromise = null; this.forceRefresh = false; }
    }
    async request(method, path, query, retried = false) {
      try { return await super.request(method, path, query, retried); }
      catch (cause) {
        const authHttp = cause?.status === 401 || cause?.status >= 300 && cause?.status < 400;
        if (!authHttp) throw cause;
        if (this.config.jwtToken || this.recovering) { this.authFailure = 'QA_AUTH_REQUIRED'; throw fail('QA_AUTH_REQUIRED'); }
        this.recovering = true; this.forceRefresh = true; this.token = null;
        try { await this.getToken(); return await super.request(method, path, query, true); }
        catch (next) {
          if (next?.status === 401 || next?.status >= 300 && next?.status < 400) { this.authFailure = 'QA_AUTH_REQUIRED'; throw fail('QA_AUTH_REQUIRED'); }
          throw next;
        } finally { this.recovering = false; }
      }
    }
  };
}

export async function ensureCallbackPort(config) {
  let url;
  try { url = new URL(config.azureRedirectUri); } catch { throw fail('QA_AUTH_CALLBACK_INVALID'); }
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) || url.username || url.password) throw fail('QA_AUTH_CALLBACK_INVALID');
  const port = Number(url.port) || 8400;
  await new Promise((yes, no) => {
    const probe = createServer(); probe.once('error', () => no(fail('QA_AUTH_CALLBACK_BUSY')));
    probe.listen(port, '127.0.0.1', () => probe.close(yes));
  });
}

export async function authenticateNative(native, config, { onLoginUrl = () => {} } = {}) {
  if (config.jwtToken || config.username) throw fail('QA_AUTH_CONFIGURATION_REQUIRED');
  await ensureCallbackPort(config);
  const auth = authConfig(config);
  let fresh;
  try { fresh = await native.acquireTokenByCode(auth, prompt => onLoginUrl(validateLoginUrl(String(prompt).trim().split('\n').at(-1), config)), 15 * 60 * 1000); }
  catch (cause) {
    const code = /^Login timed out\./u.test(cause?.message ?? '') ? 'QA_AUTH_TIMEOUT' : /^Microsoft returned error during login: access_denied$/u.test(cause?.message ?? '') ? 'QA_AUTH_CANCELLED' : cause?.code === 'QA_AUTH_URL_INVALID' ? cause.code : 'QA_AUTH_FAILED';
    throw Object.assign(fail(code), { phase: 'authorize' });
  }
  const Client = createSilentQaClient(native), client = new Client(config);
  let token;
  try { token = await client.exchangeAccessToken(fresh.accessToken); } catch { throw Object.assign(fail('QA_AUTH_EXCHANGE_FAILED'), { phase: 'exchange' }); }
  client.token = token;
  try { await client.get('/projects/list', { pageIndex: 1, pageSize: 1 }); } catch { throw Object.assign(fail('QA_AUTH_VERIFY_FAILED'), { phase: 'verify' }); }
  try { await native.saveTokenCache(auth, { refreshToken: fresh.refreshToken, qaJwt: token,
    qaJwtExpiresAt: native.decodeJwtExpires(token) ?? Date.now() + client.configJwtLifetime() }); } catch { throw Object.assign(fail('QA_AUTH_CACHE_FAILED'), { phase: 'cache' }); }
  return { status: 'authenticated' };
}
