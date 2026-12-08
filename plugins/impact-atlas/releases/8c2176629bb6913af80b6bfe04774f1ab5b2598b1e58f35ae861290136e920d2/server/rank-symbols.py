"""Rank a bounded list of Atlas symbols with the locally provisioned Needle 3."""
import array
import hashlib
import json
from importlib.metadata import version
import math
from pathlib import Path
import sqlite3
import sys
import time

import cactus


def main():
    if version("cactus-compute") != "4.2.6":
        raise ValueError("The Atlas runtime requires cactus-compute 4.2.6.")
    request = json.load(sys.stdin)
    # The cache contains only vectors and hashes of the indexed symbol descriptions.
    with sqlite3.connect(Path.cwd() / "symbol-vectors-v1.sqlite", timeout=10) as cache:
        cache.execute("CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, value BLOB, used INTEGER)")
        updates = []
        scores = []
        with cactus.Cactus(auto_date=False) as agent:
            query = agent.embed(request["query"])
            for index, text in enumerate(request["symbols"]):
                key = hashlib.sha256(("needle3-base-4.2.6\0" + text).encode()).hexdigest()
                row = cache.execute("SELECT value FROM vectors WHERE key = ?", (key,)).fetchone()
                vector = array.array("f")
                if row:
                    vector.frombytes(row[0])
                if len(vector) != len(query):
                    vector = array.array("f", agent.embed(text))
                score = sum(a * b for a, b in zip(query, vector, strict=True))
                if not math.isfinite(score):
                    raise ValueError("Invalid symbol embedding.")
                scores.append((score, index))
                updates.append((key, vector.tobytes(), time.time_ns()))
        with cache:
            cache.executemany("INSERT OR REPLACE INTO vectors VALUES (?, ?, ?)", updates)
            cache.execute("DELETE FROM vectors WHERE key IN (SELECT key FROM vectors ORDER BY used DESC LIMIT -1 OFFSET 2048)")
    ranked = sorted(scores, key=lambda item: (-item[0], item[1]))
    print(json.dumps([{"index": index, "similarity": score} for score, index in ranked]))


if __name__ == "__main__":
    main()
