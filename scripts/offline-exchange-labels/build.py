import json, sys
from collections import Counter
S, OUT = sys.argv[1], sys.argv[2]
cands = json.load(open(f'{S}/candidates.json')); ver = json.load(open(f'{S}/verify.json'))
rows = {}
reasons = Counter()
for c in cands:
    a = c['address']; v = ver[a]
    key_controlled = any(not v[ch]['contract'] and v[ch]['nonce'] > 0 for ch in v)
    for ch in ('ethereum', 'bsc', 'base'):
        explicit = [r for r in c['refs'] if r['explicit'] and ch in r['chains']]
        implied = [r for r in c['refs'] if not r['explicit'] or ch not in r['chains']]
        if explicit: ref, how = explicit[0], 'listed'
        elif implied and key_controlled and not v[ch]['contract']: ref, how = implied[0], 'eoa'
        else:
            reasons['skip ' + ('contract' if v[ch]['contract'] else 'not-key-controlled')] += 1; continue
        reasons[how] += 1
        src = ref['source'] + ('' if how == 'listed' else ':eoa')
        label = ref['label'] if not ref['label'].endswith('(DefiLlama CEX)') else f"{c['exchange']} 钱包"
        rows[(ch, a)] = [ch, a, c['exchange'], label, 'exchange_hot', src]
# Explorer-verified entries for the CAP sample (2026-12-14).
rows[('ethereum', '0xf89d7b9c864f589bbf53a82105107622b35eaa40')] = ['ethereum', '0xf89d7b9c864f589bbf53a82105107622b35eaa40', 'Bybit', 'Bybit: Hot Wallet', 'exchange_hot', 'etherscan']
rows[('base', '0xf89d7b9c864f589bbf53a82105107622b35eaa40')] = ['base', '0xf89d7b9c864f589bbf53a82105107622b35eaa40', 'Bybit', 'Bybit: Hot Wallet', 'exchange_hot', 'basescan']
rows[('ethereum', '0x5cbd15d48ac85035f57736dffd3f279f923d267d')] = ['ethereum', '0x5cbd15d48ac85035f57736dffd3f279f923d267d', 'Bybit', 'ByBit Deposit', 'exchange_deposit', 'etherscan']
print(reasons)
data = sorted(rows.values())
print('rows', len(data), Counter((r[0], r[2]) for r in data))
json.dump(data, open(OUT, 'w'), separators=(',', ':'))
