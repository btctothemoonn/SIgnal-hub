"""Offline only. Supply shadow.py, JSON {hits:[...]}, and gzip 'm receipt_ms raw' records."""
import asyncio
import gzip
import importlib.util
import json
import sys
import tempfile
from pathlib import Path
from mini_share import publisher, subscribe, URL


def detect(detector, rows, when, rapid):
    hits = []
    for row in rows:
        if row.get('e') != '24hrMiniTicker' or row.get('st') not in (1, 2):
            continue
        symbol = row['s'] if row['st'] == 1 else 'CM:' + row['s']
        if rapid and (row['st'] != 1 or not symbol.endswith('USDT') or symbol == 'PORTALUSDT'):
            continue
        hit = detector.tick(symbol, row['E'], row['c'], when)
        if hit:
            hits.append(hit)
    return hits


async def replay(module, path, sample):
    pairs = [(module.Detector(), module.Detector()) for _ in range(2)]
    frames = rows = 0
    async with publisher(URL, path) as send, subscribe(URL, path) as reader:
        await asyncio.sleep(0.01)
        with gzip.open(sample) as stream:
            for line in stream:
                if not line.startswith(b'm '):
                    continue
                _, when, raw = line.rstrip().split(b' ', 2)
                send(raw)
                copy = await asyncio.wait_for(reader.recv(), 2)
                assert copy == raw
                frames += 1
                rows += len(json.loads(raw))
                for rapid, (before, after) in enumerate(pairs):
                    assert detect(before, json.loads(raw), int(when), rapid) == detect(after, json.loads(copy), int(when), rapid)
    assert frames
    for before, after in pairs:
        assert before.count == after.count and before.h == after.h
    print(frames, rows, [dict(before.count) for before, _ in pairs])


if __name__ == '__main__':
    spec = importlib.util.spec_from_file_location('shadow', sys.argv[1])
    shadow = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(shadow)
    history = json.loads(Path(sys.argv[2]).read_text())['hits']
    for hit in history:
        detector = shadow.Detector()
        detector.tick(hit['symbol'], hit['ref_ms'], hit['ref'], hit['ref_ms'])
        assert detector.tick(hit['symbol'], hit['event_ms'], hit['last'], hit['event_ms']) == hit
    print("reconstructed anchors", len(history))
    with tempfile.TemporaryDirectory() as directory:
        asyncio.run(replay(shadow, Path(directory) / 'test.sock', sys.argv[3]))
