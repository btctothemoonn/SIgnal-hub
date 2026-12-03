# Per symbol: hourly OI (row at each hour boundary), hourly median taker ratio, and 8h-normalised funding.
import zipfile, csv, io, glob, json, os, sys, datetime, statistics, collections
D = sys.argv[1]
os.makedirs(f"{D}/deriv", exist_ok=True)
ms = lambda s: int(datetime.datetime.strptime(s, "%Y-%m-%d %H:%M:%S").replace(tzinfo=datetime.timezone.utc).timestamp() * 1000)
H = 3_600_000
syms = {os.path.basename(p) for p in glob.glob(f"{D}/data/metrics/*")} | {os.path.basename(p).rsplit("-", 2)[0] for p in glob.glob(f"{D}/data/funding/*.zip")}
for sym in sorted(syms):
    oi, tk = {}, collections.defaultdict(list)
    for p in glob.glob(f"{D}/data/metrics/{sym}/*.zip"):
        try:
            z = zipfile.ZipFile(p); rows = csv.reader(io.StringIO(z.read(z.namelist()[0]).decode()))
        except Exception as e:
            print("bad", p, e); continue
        for r in rows:
            if not r or not r[0][:1].isdigit(): continue
            t = ms(r[0])
            if t % H == 0 and r[2]: oi[t] = float(r[2])
            if r[7]: tk[((t - 1) // H + 1) * H].append(float(r[7]))  # 5-minute stamps in (h-1, h] belong to the hour ending at h
    fr = []
    for p in sorted(glob.glob(f"{D}/data/funding/{sym}-*.zip")):
        z = zipfile.ZipFile(p)
        for r in csv.reader(io.StringIO(z.read(z.namelist()[0]).decode())):
            if not r or not r[0][:1].isdigit(): continue
            interval = float(r[1]) if r[1] else 8.0
            fr.append([int(r[0]), float(r[2]) * 8 / interval])
    fr.sort()
    json.dump({"oi": oi, "tk": {t: statistics.median(v) for t, v in tk.items() if len(v) >= 6}, "fr": fr},
              open(f"{D}/deriv/{sym}.json", "w"), separators=(",", ":"))
print("symbols", len(syms))
