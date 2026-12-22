"""PM #98 test harness (not a test by itself; driven by src/lib/x-mutual-backup-bridge.test.mjs).

Runs one owned-reader task through the real bridge core: validate_task, scan_cycle, RequestGate
(request budget, audit/failover scopes, budget stops) and the bridge's pause rule. Only X is
simulated: every request still passes RequestGate.request, which counts it and enforces the 80-request
budget. The 2-second spacing is set to 0 so the test runs fast. No network, no session, no secrets.

stdin: the v1 task JSON. argv[1]: JSON options {"busy": [usernames whose posts need 2 pages],
"logPath": file to receive the [username, operation] request log}. stdout: v1 protocol JSONL.
"""
import asyncio
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent

def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / file)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module

core = load('owned_reader_core', 'x-owned-reader-bridge-core.py')
shapes = load('owned_reader_bridge_test_shapes', 'x-owned-reader-bridge.test.py')
# Older cores (before PM #98 round 1) have no helpers: fall back to the rule bridge.py used then.
required_owned = getattr(core, 'required_owned', None) or (lambda accounts: {a['username'].lower() for a in accounts if a.get('purpose') not in ('audit', 'failover', 'retry')})
budget_stop_is_pause = getattr(core, 'budget_stop_is_pause', None) or (lambda done, required, reason: done != len(required) or reason not in ('request_budget_reached', 'cycle_deadline_reached'))

class Response:
    def __init__(self, body): self.status_code = 200; self.headers = {}; self._body = body
    def json(self): return self._body

def user_id(name): return str(10**12 + int(hashlib.sha256(name.lower().encode()).hexdigest()[:8], 16))
def xdate(ms): return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime('%a %b %d %H:%M:%S +0000 %Y')

async def run(task, options, emit):
    gate = core.RequestGate(task['cooldownFilePath'], max_requests=task['maxRequests'], deadline_ms=task['deadlineMs'], min_interval_ms=task['minIntervalMs'])
    gate.min_interval = 0
    busy = {name.lower() for name in options.get('busy', [])}
    log = []; sequence = [0]
    async def call(operation, body, username):
        async def send(method, url, **kwargs): return Response(body)
        response = await gate.request(send, 'POST', 'https://x.com/i/api/graphql/sim/' + operation)
        log.append([username, operation])  # only requests the gate let through (and counted)
        return response.json()
    async def resolve(requested):
        account = {**requested}
        if not account.get('userId'):
            name = account['username']
            body = await call('UserByScreenName', {'data': {'user': {'result': {'__typename': 'User', 'rest_id': user_id(name), 'core': {'screen_name': name}}}}}, name)
            account['userId'] = core.nested(body, 'data', 'user', 'result', 'rest_id')
        return account
    def post(name, uid, ms):
        sequence[0] += 1
        ident = str(((int(ms) - 1288834974657) << 22) + sequence[0])
        return shapes.item(shapes.tweet(ident, date=xdate(ms), username=name, user_id=uid))
    async def fetch(account, kind, cursor):
        name = account['username']; uid = str(account['userId'])
        from_ms = core.instant(account['fromAt']) * 1000; through_ms = core.instant(account['throughAt']) * 1000
        old = post(name, uid, from_ms - 3600_000)  # older than the window: proves the time boundary
        if kind == 'replies':
            entries = [old, shapes.cursor('')]
        elif cursor is None:
            fresh = post(name, uid, (from_ms + through_ms) / 2)
            entries = [fresh, shapes.cursor('page2')] if name.lower() in busy else [fresh, old, shapes.cursor('')]
        else:
            entries = [old, shapes.cursor('')]
        return await call('UserTweets' if kind == 'posts' else 'UserTweetsAndReplies', shapes.page(entries), name)
    completed = 0; completed_owned = 0; required = required_owned(task['accounts'])
    def finish(result):
        nonlocal completed, completed_owned
        emit('account_complete', **{key: value for key, value in result.items() if key not in ('tweets', 'fromAt', 'deletedTweetIds') and not key.startswith('_')})
        completed += int(result['complete'])
        completed_owned += int((result['complete'] or result['reason'] == 'account_unavailable') and result['username'].lower() in required)
    try:
        await core.scan_cycle(task['accounts'], resolve, fetch, task['maxPages'], lambda event: emit('tweet', **event), finish, None,
                              lambda: gate.limit_requests(6), lambda: gate.limit_requests(12, 'failover_request_budget_reached'))
    except core.ReaderStop as stopped:
        if budget_stop_is_pause(completed_owned, required, stopped.reason):
            emit('paused', reason=stopped.reason, nextRetryAt=stopped.next_retry_at)
    finally:
        emit('cycle_complete', requests=gate.count, completedAccounts=completed, reason=gate.stopped)
        if options.get('logPath'): Path(options['logPath']).write_text(json.dumps(log), encoding='utf-8')

def main():
    task = {}
    def emit(kind, **fields):
        print(json.dumps({'version': 1, 'runId': task.get('runId', 'invalid'), 'type': kind, **fields}, ensure_ascii=False, separators=(',', ':')), flush=True)
    options = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    try:
        task = core.validate_task(json.loads(sys.stdin.buffer.read()))
    except (ValueError, TypeError, KeyError) as error:
        task = {}
        if options.get('logPath'): Path(options['logPath']).write_text(json.dumps([['invalid_task', str(error)]]), encoding='utf-8')
        emit('error', reason='invalid_task'); emit('cycle_complete', requests=0, completedAccounts=0, reason='invalid_task'); return 0
    asyncio.run(run(task, options, emit))
    return 0

if __name__ == '__main__': raise SystemExit(main())
