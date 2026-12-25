import test from 'node:test';
import assert from 'node:assert/strict';
import { QaAuthSession } from '../qa-auth-session.mjs';

const error = code => Object.assign(new Error(code), { code });
test('authentication failure blocks every shared QA tool and concurrent failures notify once', async () => {
  let state = { state: 'ready' }, notices = 0, reads = 0;
  const auth = new QaAuthSession({ callTool: async () => { reads++; throw error('QA_AUTH_REQUIRED'); } });
  auth.bind({ getState: () => state, onRequired: async () => { notices++; state = { state: 'login_required' }; } });
  await Promise.all(['projects_list', 'issues_list', 'file_url'].map(name => assert.rejects(auth.callTool(name, {}), { code: 'QA_AUTH_REQUIRED' })));
  assert.equal(notices, 1); assert.equal(reads, 3);
  for (const name of ['projects_list', 'issues_list', 'issue_files', 'file_url']) await assert.rejects(auth.callTool(name, {}), { code: 'QA_AUTH_REQUIRED' });
  assert.equal(reads, 3); assert.equal(notices, 1);
});
test('network errors keep silent retry available and never request login', async () => {
  let reads = 0;
  const auth = new QaAuthSession({ callTool: async () => { if (!reads++) throw error('QA_AUTH_UNAVAILABLE'); return { ok: true }; } });
  auth.bind({ getState: () => ({ state: 'ready' }), onRequired: () => assert.fail('Network failure is not expired login') });
  await assert.rejects(auth.callTool('projects_list', {}), { code: 'QA_AUTH_UNAVAILABLE' });
  assert.deepEqual(await auth.callTool('projects_list', {}), { ok: true });
});
test('explicit concurrent login requests share one native call and reads stay blocked until ledger resumes', async () => {
  let resolve, count = 0, state = { state: 'login_required' };
  const auth = new QaAuthSession({ authenticate: () => { count++; return new Promise(done => { resolve = done; }); }, callTool: async () => 'fresh' });
  auth.bind({ getState: () => state, onRequired: () => {} });
  const first = auth.authenticate(), second = auth.authenticate(); assert.equal(first, second);
  await Promise.resolve(); assert.equal(count, 1); assert.equal(auth.loggingIn, true);
  await assert.rejects(auth.callTool('issues_list', {}), { code: 'QA_AUTH_REQUIRED' });
  resolve({ status: 'ready' }); await first; assert.equal(auth.loggingIn, false);
  await assert.rejects(auth.callTool('issues_list', {}), { code: 'QA_AUTH_REQUIRED' });
  state = { state: 'ready' }; assert.equal(await auth.callTool('issues_list', {}), 'fresh');
});
