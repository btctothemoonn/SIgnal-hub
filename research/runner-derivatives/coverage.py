# List data.binance.vision keys per symbol (metrics daily, klines 1h daily) for 2026-05-01..2026-11-30.
import subprocess, sys, re, json, os, datetime
from concurrent.futures import ThreadPoolExecutor
symbols_file, out_dir = sys.argv[1], sys.argv[2]
syms = [s.strip() for s in open(symbols_file) if s.strip() and s.strip() not in ("BTCUSDT", "ETHUSDT")]
BASE = "https://s3-ap-northeast-1.amazonaws.com/data.binance.vision?delimiter=/"
def keys(prefix, marker):
    out, m = [], marker
    while True:
        xml = subprocess.run(["curl", "-s", "--max-time", "60", f"{BASE}&prefix={prefix}&marker={m}"], capture_output=True, text=True).stdout
        if "<ListBucketResult" not in xml: return None
        ks = re.findall(r"<Key>([^<]+)</Key>", xml)
        out += ks
        if "<IsTruncated>true</IsTruncated>" not in xml or not ks: return out
        m = ks[-1]
def days(ks, pat):
    return sorted({m.group(1) for k in ks or [] if (m := re.search(pat, k)) and not k.endswith(".CHECKSUM")})
def one(s):
    path = f"{out_dir}/{s}.json"
    if os.path.exists(path): return
    met = keys(f"data/futures/um/daily/metrics/{s}/", f"data/futures/um/daily/metrics/{s}/{s}-metrics-2026-04-30.zip")
    kl = keys(f"data/futures/um/daily/klines/{s}/1h/", f"data/futures/um/daily/klines/{s}/1h/{s}-1h-2026-04-30.zip")
    if met is None or kl is None: print("fail", s, flush=True); return
    json.dump({"metrics": days(met, r"metrics-(2026-(?:0[5-9]|1[01])-\d\d)\.zip$"),
               "klines": days(kl, r"-1h-(2026-(?:0[5-9]|1[01])-\d\d)\.zip$")}, open(path, "w"))
with ThreadPoolExecutor(8) as ex: list(ex.map(one, syms))
print("done", len(syms))
