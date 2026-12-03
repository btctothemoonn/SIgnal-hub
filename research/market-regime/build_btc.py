# Combine BTCUSDT 1h monthly zips into [t,o,h,l,c,qv,tbq] rows.
import zipfile, glob, json, sys, os
src, out = sys.argv[1], sys.argv[2]
rows = {}
for f in sorted(glob.glob(os.path.join(src, "*.zip"))):
    z = zipfile.ZipFile(f); text = z.read(z.namelist()[0]).decode()
    n = 0
    for line in text.splitlines():
        p = line.split(",")
        if not p[0].isdigit(): continue
        rows[int(p[0])] = [int(p[0]), float(p[1]), float(p[2]), float(p[3]), float(p[4]), float(p[7]), float(p[10])]; n += 1
    print(os.path.basename(f), n)
keys = sorted(rows)
gaps = [(a, b) for a, b in zip(keys, keys[1:]) if b - a != 3600000]
print("rows", len(keys), "first", keys[0], "last", keys[-1], "gaps", gaps[:5])
json.dump([rows[k] for k in keys], open(out, "w"), separators=(",", ":"))
