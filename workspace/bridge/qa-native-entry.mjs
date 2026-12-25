import { authenticateNative, createSilentQaClient, loadNativeQa } from './qa-native-auth.mjs';

const codes = new Set(['QA_AUTH_REQUIRED', 'QA_AUTH_UNAVAILABLE', 'QA_NATIVE_UNSUPPORTED', 'QA_AUTH_CALLBACK_INVALID', 'QA_AUTH_CALLBACK_BUSY', 'QA_AUTH_CONFIGURATION_REQUIRED',
  'QA_AUTH_URL_INVALID', 'QA_AUTH_TIMEOUT', 'QA_AUTH_CANCELLED', 'QA_AUTH_FAILED', 'QA_AUTH_EXCHANGE_FAILED', 'QA_AUTH_VERIFY_FAILED', 'QA_AUTH_CACHE_FAILED']);
const codeFor = cause => codes.has(cause?.code) ? cause.code : 'QA_AUTH_UNAVAILABLE';
async function main() {
  const args = process.argv.slice(2), index = args.indexOf('--native-package');
  if (index < 0 || !args[index + 1]) throw new Error('Missing trusted native package.');
  process.env.DOTENV_CONFIG_QUIET = 'true';
  const native = await loadNativeQa(args[index + 1]), config = native.loadConfig();
  if (args.includes('--login')) {
    try { const result = await authenticateNative(native, config, { onLoginUrl: url => process.stdout.write(JSON.stringify({ status: 'login_required', url }) + '\n') }); process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0)); }
    catch (cause) { process.stdout.write(JSON.stringify({ status: 'failed', code: codeFor(cause), ...(cause.phase ? { phase: cause.phase } : {}) }) + '\n', () => process.exit(1)); }
    return;
  }
  const Client = createSilentQaClient(native), client = new Client(config);
  const server = new native.McpServer({ name: 'teamplay-qa-passive', version: '0.5.6' });
  const registration = { registerTool(name, settings, handler) {
    server.registerTool(name, settings, async args => {
      const result = await handler(args);
      // Native file_url deliberately swallows metadata failures; authentication is shared.
      return client.authFailure ? { isError: true, content: [{ type: 'text', text: `Error: ${client.authFailure}` }] } : result;
    });
  } };
  native.registerIssueTools(registration, client); native.registerFileTools(registration, client, config); native.registerProjectTools(registration, client);
  await server.connect(new native.StdioServerTransport());
}
main().catch(cause => {
  const code = codeFor(cause);
  if (process.argv.includes('--login')) process.stdout.write(JSON.stringify({ status: 'failed', code }) + '\n', () => process.exit(1));
  else { process.stderr.write(code + '\n'); process.exitCode = 1; }
});
