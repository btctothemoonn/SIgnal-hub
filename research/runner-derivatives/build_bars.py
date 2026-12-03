# Combine downloaded hourly klines into one compact JSON per symbol: [t,o,h,l,c,qv,tbq]
import zipfile, glob, json, os, sys, collections
root = sys.argv[1]
os.makedirs(f"{root}/bars", exist_ok=True)
by = collections.defaultdict(list)
for f in glob.glob(f"{root}/klines/*.zip"):
    by[os.path.basename(f).split("-1h-")[0]].append(f)
for sym, files in by.items():
    rows = {}
    for f in files:
        try:
            text = zipfile.ZipFile(f).read(zipfile.ZipFile(f).namelist()[0]).decode()
        except Exception as e:
            print("bad", f, e); continue
        for line in text.splitlines():
            p = line.split(",")
            if not p[0].isdigit(): continue
            rows[int(p[0])] = [int(p[0]), float(p[1]), float(p[2]), float(p[3]), float(p[4]), float(p[7]), float(p[10])]
    out = [rows[k] for k in sorted(rows)]
    with open(f"{root}/bars/{sym}.json", "w") as fh: json.dump(out, fh, separators=(",", ":"))
print("symbols", len(by))
