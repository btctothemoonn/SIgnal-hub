import re, json, sys
d = sys.argv[1]
ADDR = re.compile(r'0x[0-9a-fA-F]{40}\b')
def block(text, start):
    i = text.index('{', start); depth = 0
    for j in range(i, len(text)):
        if text[j] == '{': depth += 1
        elif text[j] == '}':
            depth -= 1
            if depth == 0: return text[i:j+1]
def owners_only(s):
    s = re.sub(r'//[^\n]*', '', s)
    m = re.search(r'"?owners"?\s*:\s*\[(.*?)\]', s, re.S)
    return m.group(1) if m else ''
out = {}
for name in ['okex', 'kucoin', 'gate-io', 'bitget']:
    text = open(f'{d}/{name}.js').read()
    res = {}
    m = re.search(r'\nconst config = \{', text)
    cfg = block(text, m.start())
    for chain in ['ethereum', 'bsc', 'base']:
        mm = re.search(r'\n  "?' + chain + r'"?: \{', cfg)
        if mm:
            res[chain] = sorted({a.lower() for a in ADDR.findall(owners_only(block(cfg, mm.start())))})
    if name == 'bitget':
        ev = re.search(r'const evmOwners = \[(.*?)\n\]', text, re.S).group(1)
        owners = sorted({a.lower() for a in ADDR.findall(re.sub(r'//[^\n]*', '', ev))})
        chains = re.search(r'const evmChains = \[(.*?)\]', text).group(1)
        for chain in ['ethereum', 'bsc', 'base']:
            if f'"{chain}"' in chains: res[chain] = owners
    out[name] = res
    print(name, {k: len(v) for k, v in res.items()})
json.dump(out, open(f'{d}/extracted.json', 'w'), indent=1)
