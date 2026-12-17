import json, sys, time, urllib.request
from urllib.parse import urlsplit
S = sys.argv[1]
cands = json.load(open(f'{S}/candidates.json'))
RPC = {'ethereum': 'https://ethereum-rpc.publicnode.com', 'bsc': 'https://bsc-rpc.publicnode.com', 'base': 'https://base-rpc.publicnode.com'}
out = {}
def call(url, payload):
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers={'content-type': 'application/json'})
            return json.load(urllib.request.urlopen(req, timeout=60))
        except Exception as e:
            node = urlsplit(url)
            print('retry', f'{node.scheme}://{node.hostname}', type(e).__name__, getattr(e, 'code', ''), file=sys.stderr)
            time.sleep(3 * (attempt + 1))
    raise SystemExit('rpc failed')
blocks = {}
for chain, url in RPC.items():
    addrs = [c['address'] for c in cands]
    for i in range(0, len(addrs), 25):
        batch = addrs[i:i+25]
        # Pin each batch to one fresh height (pruned public nodes keep only recent state) and record it, so every
        # result names the block it was checked at and can be re-checked later.
        height = int(call(url, {'jsonrpc': '2.0', 'id': 1, 'method': 'eth_blockNumber', 'params': []})['result'], 16)
        tag = hex(height)
        lo, hi = blocks.get(chain, (height, height))
        blocks[chain] = (min(lo, height), max(hi, height))
        payload = []
        for j, a in enumerate(batch):
            payload.append({'jsonrpc': '2.0', 'id': 2*j, 'method': 'eth_getCode', 'params': [a, tag]})
            payload.append({'jsonrpc': '2.0', 'id': 2*j+1, 'method': 'eth_getTransactionCount', 'params': [a, tag]})
        res = {r['id']: r.get('result') for r in call(url, payload)}
        for j, a in enumerate(batch):
            code, nonce = res.get(2*j), res.get(2*j+1)
            # A missing result stays None; build.py skips it (never read as "no contract").
            out.setdefault(a, {})[chain] = {'contract': None if code is None else code not in ('0x', '0x0'), 'nonce': None if nonce is None else int(nonce, 16), 'block': height}
        time.sleep(0.3)
    print(chain, 'done', file=sys.stderr)
json.dump({'blocks': blocks, 'addresses': out}, open(f'{S}/verify.json', 'w'))
missing = sum(1 for a in out.values() for v in a.values() if v['contract'] is None or v['nonce'] is None)
print('addresses', len(out), 'missing results', missing)
