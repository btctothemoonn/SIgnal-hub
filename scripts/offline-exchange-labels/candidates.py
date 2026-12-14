import json, re, sys
S = sys.argv[1]
ll = json.load(open(f'{S}/llama/extracted.json'))
daws = json.load(open(f'{S}/daws.json'))
EXCH = {'okex': 'OKX', 'kucoin': 'KuCoin', 'gate-io': 'Gate.io', 'bitget': 'Bitget'}
cands = {}  # address -> {exchange, entries:[{chains, label, source}]}
def add(addr, exchange, label, kind, chains, source, explicit):
    a = addr.lower()
    c = cands.setdefault(a, {'address': a, 'exchange': exchange, 'refs': []})
    if c['exchange'] != exchange: c['conflict'] = sorted({c['exchange'], exchange})
    c['refs'].append({'label': label, 'kind': kind, 'chains': chains, 'source': source, 'explicit': explicit})
for proj, chains in ll.items():
    for chain, addrs in chains.items():
        for a in addrs:
            add(a, EXCH[proj], f'{EXCH[proj]} (DefiLlama CEX)', 'hot_or_cold', [chain], f'defillama:{proj}', True)
pat = re.compile(r'^(bybit|okx|okex|kucoin|gate(?:\.io)?|bitget)\b(.*)$', re.I)
NAMES = {'bybit': 'Bybit', 'okx': 'OKX', 'okex': 'OKX', 'kucoin': 'KuCoin', 'gate': 'Gate.io', 'gate.io': 'Gate.io', 'bitget': 'Bitget'}
for x in daws:
    if x.get('label') != 'exchange' or x['chainId'] not in (1, 56, 8453, 480, 43114): continue
    m = pat.match(x.get('nameTag') or '')
    if not m or not re.fullmatch(r'0x[0-9a-fA-F]{40}', x['address']): continue
    rest = m.group(2).strip().lstrip(':').strip().lower()
    if not re.fullmatch(r'(\d+|(hot|cold) wallet( \d+)?|wallet( \d+)?|)', rest): continue
    chain = {1: 'ethereum', 56: 'bsc', 8453: 'base'}.get(x['chainId'])
    add(x['address'], NAMES[m.group(1).lower()], x['nameTag'], 'cold' if 'cold' in rest else 'hot', [chain] if chain else [], f"dawsbot:{x['chainId']}", bool(chain))
conf = [c for c in cands.values() if 'conflict' in c]
print('candidates', len(cands), 'conflicts', len(conf), [ (c['address'], c['conflict']) for c in conf][:5])
from collections import Counter
print(Counter(c['exchange'] for c in cands.values()))
json.dump(list(cands.values()), open(f'{S}/candidates.json', 'w'), indent=1)
