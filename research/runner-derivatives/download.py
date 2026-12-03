# Download 1h klines, monthly funding and daily 5m metrics for the runner universe (2026-05..11).
import json, glob, os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
D = sys.argv[1]
PHASE = sys.argv[2]  # "base" = klines + funding; "metrics" = days listed in need.json
WORKERS = int(sys.argv[3]) if len(sys.argv) > 3 else 16
need = json.load(open(f"{D}/need.json")) if PHASE == "metrics" else {}
B = "https://data.binance.vision/data/futures/um"
jobs = []
for f in sorted(glob.glob(f"{D}/list/*.json")):
    s = os.path.basename(f)[:-5]; j = json.load(open(f))
    for m in (["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"] if PHASE == "base" else []):
        jobs.append((f"{B}/monthly/klines/{s}/1h/{s}-1h-{m}.zip", f"{D}/data/klines/{s}-1h-{m}.zip"))
    for d in (j["klines"] if PHASE == "base" else []):
        if d.startswith("2026-11"): jobs.append((f"{B}/daily/klines/{s}/1h/{s}-1h-{d}.zip", f"{D}/data/klines/{s}-1h-{d}.zip"))
    for m in (["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"] if PHASE == "base" else []):
        jobs.append((f"{B}/monthly/fundingRate/{s}/{s}-fundingRate-{m}.zip", f"{D}/data/funding/{s}-{m}.zip"))
    for d in (j["metrics"] if PHASE == "metrics" else []):
        if d not in need.get(s, []): continue
        jobs.append((f"{B}/daily/metrics/{s}/{s}-metrics-{d}.zip", f"{D}/data/metrics/{s}/{d}.zip"))
for sub in ("klines", "funding", "metrics"): os.makedirs(f"{D}/data/{sub}", exist_ok=True)
def get(job):
    url, path = job
    if os.path.exists(path) and os.path.getsize(path) > 0: return 0
    os.makedirs(os.path.dirname(path), exist_ok=True)
    for _ in range(3):
        r = subprocess.run(["curl", "-s", "--max-time", "60", "-o", path + ".tmp", "-w", "%{http_code}", url], capture_output=True, text=True)
        if r.stdout == "200": os.replace(path + ".tmp", path); return 1
        if r.stdout == "404": break
    if os.path.exists(path + ".tmp"): os.remove(path + ".tmp")
    with open(f"{D}/data/missing.txt", "a") as fh: fh.write(f"{r.stdout} {url}\n")
    return 0
print("jobs", len(jobs), flush=True)
done = 0
with ThreadPoolExecutor(WORKERS) as ex:
    for i, n in enumerate(ex.map(get, jobs)):
        done += n
        if i % 2000 == 0: print("progress", i, done, flush=True)
print("finished", len(jobs), "new", done, flush=True)
