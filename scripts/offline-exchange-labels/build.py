# Usage: build.py <scratch dir> <out json> <generatedAt YYYY-MM-DD>
# Writes the object the runtime reads ({generatedAt, verifiedAtBlocks, sources, rows}), not a bare array.
import json, sys
from collections import Counter
S, OUT, GENERATED = sys.argv[1], sys.argv[2], sys.argv[3]
cands = json.load(open(f'{S}/candidates.json')); verify = json.load(open(f'{S}/verify.json'))
ver, blocks = verify['addresses'], verify['blocks']
CHECK = f'＋ {GENERATED} PublicNode 核对：该链无合约代码，且至少一条链上有出账 nonce（同一私钥控制）'
BASE = {
    'defillama:okex': 'DefiLlama-Adapters@59c2ae79 projects/okex（OKX 储备证明钱包，按链列出）',
    'defillama:kucoin': 'DefiLlama-Adapters@59c2ae79 projects/kucoin（按链列出）',
    'defillama:gate-io': 'DefiLlama-Adapters@59c2ae79 projects/gate-io（按链列出）',
    'defillama:bitget': 'DefiLlama-Adapters@59c2ae79 projects/bitget（evmOwners，适用 ethereum/bsc/base）',
    'dawsbot:480': 'dawsbot/eth-labels@d9b21aef（World Chain 与 Avalanche 浏览器上的交易所标签，MIT）',
    'etherscan': f'Etherscan 公开标签（{GENERATED} 核对）',
    'basescan': f'BaseScan 公开标签（{GENERATED} 核对）',
}
rows = {}
reasons = Counter()
known = lambda r: r is not None and r['contract'] is not None and r['nonce'] is not None
for c in cands:
    a = c['address']; v = ver.get(a, {})
    # Only chains with a complete RPC answer count as evidence; a missing answer is skipped, never read as "EOA".
    key_controlled = any(known(r) and not r['contract'] and r['nonce'] > 0 for r in v.values())
    for ch in ('ethereum', 'bsc', 'base'):
        explicit = [r for r in c['refs'] if r['explicit'] and ch in r['chains']]
        implied = [r for r in c['refs'] if not r['explicit'] or ch not in r['chains']]
        if explicit: ref, how = explicit[0], 'listed'
        elif implied and not known(v.get(ch)):
            reasons['skip missing-rpc-result'] += 1; continue
        elif implied and key_controlled and not v[ch]['contract']: ref, how = implied[0], 'eoa'
        else:
            reasons['skip ' + ('contract' if v.get(ch) and v[ch]['contract'] else 'not-key-controlled')] += 1; continue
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
sources = {}
for r in data:
    key = r[5]; base = key[:-4] if key.endswith(':eoa') else key
    sources[key] = BASE[base] + (' ' + CHECK if key.endswith(':eoa') else '')
json.dump({'generatedAt': GENERATED, 'verifiedAtBlocks': blocks, 'sources': sources, 'rows': data},
          open(OUT, 'w'), ensure_ascii=False, separators=(',', ':'))
