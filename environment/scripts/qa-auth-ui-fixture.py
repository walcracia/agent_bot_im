"""Setup-only isolated IM for Cua Driver; no GUI, browser, MCP or model is started."""
from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path
import time
import uuid

import httpx

ROOT = Path(__file__).resolve().parents[2]


def run(output: Path, stop_file: Path):
    if not output.is_relative_to(ROOT / 'environment/verification'):
        raise ValueError('Fixture credentials must stay in the ignored verification directory.')
    if not stop_file.is_relative_to(output) or stop_file.exists() or (output / 'fixture.json').exists():
        raise ValueError('Use a new private fixture directory and stop file.')
    output.mkdir(parents=True, exist_ok=True)
    spec = importlib.util.spec_from_file_location('qa_auth_isolated_server', ROOT / 'environment/scripts/verify-ui-v0.1.2.py')
    fixture = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fixture)
    # Importing this runner defines isolated_server; its browser exercises are never called.
    with fixture.isolated_server() as (base, all_accounts, _store):
        accounts = {key: all_accounts[key] for key in ['admin', 'alice', 'dsh']}
        with httpx.Client(base_url=base, timeout=20, trust_env=False) as api:
            tokens = {key: fixture.response_json(api.post('/api/login', json={
                field: account[field] for field in ['username', 'password']}))['token'] for key, account in accounts.items()}
            group = fixture.response_json(api.post('/api/conversations', headers={'Authorization': 'Bearer ' + tokens['admin']}, json={
                'title': '登录恢复验收', 'member_ids': [accounts[key]['user']['id'] for key in ['alice', 'dsh']], 'is_direct': False}))
            marker = 'teamplay-qa-auth-needed-' + uuid.uuid4().hex
            messages = {}
            for key, sender, text, client_id in [
                ('ordinaryBot', 'dsh', '合成普通助手消息：缺陷系统需要重新登录。', 'ordinary-qa-' + uuid.uuid4().hex),
                ('forgedHuman', 'alice', '合成人类消息：缺陷系统需要重新登录。', marker),
                ('authNotice', 'dsh', '缺陷系统需要重新登录，自动检查已暂停。', marker),
            ]:
                messages[key] = fixture.response_json(api.post('/api/conversations/' + group['id'] + '/messages',
                    headers={'Authorization': 'Bearer ' + tokens[sender]}, json={'text': text, 'client_id': client_id}))
        (output / 'profile').mkdir()
        data = {'base': base, 'accounts': accounts, 'tokens': tokens, 'conversationId': group['id'],
                'title': group['title'], 'messages': messages, 'profile': str(output / 'profile'), 'stopFile': str(stop_file)}
        pending = output / 'fixture.json.tmp'
        pending.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
        pending.replace(output / 'fixture.json')
        print('QA auth UI fixture ready; waiting for its stop file.', flush=True)
        while not stop_file.exists():
            time.sleep(0.25)
    (output / 'stopped.json').write_text(json.dumps({'stopped': True, 'temporaryServerAndDatabaseClosed': True}), encoding='utf-8')
    print('QA auth UI fixture stopped and temporary server closed.', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--stop-file', required=True, type=Path)
    args = parser.parse_args()
    run(args.output.resolve(), args.stop_file.resolve())
