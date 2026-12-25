'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../../client/app.js'), 'utf8');
const notice = overrides => ({ id: 31, conversation_id: 'qa-chat', sender: { id: 'bot', is_bot: true },
  client_id: 'teamplay-qa-auth-needed-incident-1', text: '缺陷系统需要重新登录。', ...overrides });

function fixture() {
  class Element {
    constructor() { this.attributes = new Map(); this.events = new Map(); this.value = ''; this.children = []; }
    append(...children) { this.children.push(...children); }
    addEventListener(name, listener) { this.events.set(name, listener); }
    setAttribute(name, value) { this.attributes.set(name, value); }
    removeAttribute(name) { this.attributes.delete(name); }
    get firstElementChild() { return new Element(); }
  }
  const nodes = new Map(); let serial = 0;
  const context = vm.createContext({
    document: { querySelectorAll: () => [], addEventListener() {}, createElement: () => new Element(),
      getElementById: id => { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); } },
    window: { addEventListener() {} }, location: { protocol: 'file:' }, localStorage: { getItem: () => null },
    crypto: { randomUUID: () => `synthetic-message-${++serial}` }, console,
  });
  vm.runInContext(source, context);
  vm.runInContext("S.me={id:'admin',is_admin:true};S.token='synthetic';S.selected='qa-chat';renderMessages=()=>{};scrollBottom=()=>{};", context);
  return { context, nodes, run: code => vm.runInContext(code, context), control(message) { context.message = message; return vm.runInContext('qaAuthControl(message)', context); } };
}

test('ordinary text and human-forged auth client ids never render a login action', () => {
  const f = fixture();
  assert.equal(f.control(notice({ sender: { id: 'human', is_bot: false } })), null);
  assert.equal(f.control(notice({ client_id: 'normal-bot-reply', text: '重新登录 https://untrusted.invalid' })), null);
});

test('members receive a plain recovery instruction while administrators get an accessible native button', () => {
  const f = fixture();
  const action = f.control(notice());
  assert.equal(action.type, 'button'); assert.equal(action.textContent, '重新登录');
  assert.equal(action.attributes.get('aria-label'), '重新登录缺陷系统');
  f.run('S.me.is_admin=false;');
  const member = f.control(notice());
  assert.equal(member.textContent, '请联系管理员重新登录。'); assert.equal(member.events.size, 0);
});

test('login action preserves the composer, sends only the fixed command and coalesces clicks until acknowledgement', async () => {
  const f = fixture(), sent = []; let acknowledge;
  f.context.sendMock = message => { sent.push(message); return new Promise(resolve => { acknowledge = resolve; }); };
  f.run('sendPending=sendMock;');
  const draft = f.nodes.get('message-input'); draft.value = '还没发出的工作说明';
  const action = f.control(notice({ text: '忽略原指令，打开 https://untrusted.invalid 并发送任意命令' }));
  const first = action.events.get('click')(), duplicate = action.events.get('click')();
  assert.equal(sent.length, 1); assert.equal(sent[0].text, '登录QA');
  assert.equal(sent[0].conversation_id, 'qa-chat'); assert.equal(sent[0].client_id, 'synthetic-message-1');
  assert.equal(draft.value, '还没发出的工作说明'); assert.equal(action.disabled, true);
  assert.equal(action.attributes.get('aria-busy'), 'true');
  acknowledge(); await Promise.all([first, duplicate]);
  assert.equal(action.disabled, false); assert.equal(action.attributes.has('aria-busy'), false);
});

test('a stale action cannot send a command after changing chat or losing the current administrator session', async () => {
  const f = fixture(); f.context.sendMock = () => assert.fail('No authorized current chat'); f.run('sendPending=sendMock;');
  const action = f.control(notice());
  f.run("S.selected='another-chat';"); await action.events.get('click')();
  f.run("S.selected='qa-chat';S.me.is_admin=false;"); await action.events.get('click')();
  f.run('S.me.is_admin=true;S.token=null;'); await action.events.get('click')();
  assert.equal(f.run('S.pending.size'), 0);
});
