#!/usr/bin/env python3
"""
Export static sharded JSON files + frontend assets into dist/ for pure static hosting
(GitHub Pages, Cloudflare Pages, OSS/COS, etc.).
"""

import argparse
import hashlib
import json
import shutil
import sqlite3
import time
from collections import defaultdict
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
PUBLIC_DIR = ROOT_DIR / "public"
DB_PATH = ROOT_DIR / "data" / "rail.db"

NUM_STOP_SHARDS = 32
TRAIN_TYPES = ["G", "D", "C", "S", "Z", "N", "V", "O"]
TYPE_TO_IDX = {t: i for i, t in enumerate(TRAIN_TYPES)}


def fnv1a_shard(trip_id: str, num_shards: int = NUM_STOP_SHARDS) -> int:
    h = 0x811C9DC5
    for b in trip_id.encode("utf-8"):
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h % num_shards


def city_file_key(name: str) -> str:
    return hashlib.sha1(name.encode("utf-8")).hexdigest()[:10]


def file_short_hash(path: Path) -> str:
    return hashlib.sha1(path.read_bytes()).hexdigest()[:8]


def inject_asset_versions(out_dir: Path) -> None:
    index_path = out_dir / "index.html"
    if not index_path.exists():
        return
    html = index_path.read_text(encoding="utf-8")
    for rel in ("styles.css", "app.js", "vendor/echarts.min.js"):
        target = out_dir / rel
        if target.exists():
            h = file_short_hash(target)
            html = html.replace(f'"{rel}"', f'"{rel}?v={h}"').replace(f'"./{rel}"', f'"./{rel}?v={h}"')
    index_path.write_text(html, encoding="utf-8")


def export_static(out_dir: Path, cname: str = "") -> None:
    t0 = time.perf_counter()
    if not DB_PATH.exists():
        raise FileNotFoundError(f"Database not found: {DB_PATH}. Run scripts/build_db.py first.")

    if out_dir.exists():
        shutil.rmtree(out_dir)
    shutil.copytree(PUBLIC_DIR, out_dir)
    (out_dir / ".nojekyll").write_text("", encoding="utf-8")

    cname_val = cname.strip()
    if not cname_val and (ROOT_DIR / "CNAME").exists():
        cname_val = (ROOT_DIR / "CNAME").read_text(encoding="utf-8").strip()
    if cname_val:
        (out_dir / "CNAME").write_text(cname_val + "\n", encoding="utf-8")

    static_dir = out_dir / "static-data"
    origins_dir = static_dir / "origins"
    stops_dir = static_dir / "stops"
    origins_dir.mkdir(parents=True, exist_ok=True)
    stops_dir.mkdir(parents=True, exist_ok=True)

    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row

    # 1. meta.json
    meta_rows = {row["key"]: row["value"] for row in conn.execute("SELECT key, value FROM meta")}
    meta_payload = {
        "source": meta_rows.get("source", "wensimehrp/chinese-railway-gtfs"),
        "license": meta_rows.get("license", "CC BY 4.0"),
        "gtfs_tag": meta_rows.get("gtfs_tag", ""),
        "published_at": meta_rows.get("published_at", ""),
        "built_at": meta_rows.get("built_at", ""),
        "city_count": int(meta_rows.get("city_count", 0)),
        "station_count": int(meta_rows.get("station_count", 0)),
        "train_count": int(meta_rows.get("train_count", 0)),
        "segment_count": int(meta_rows.get("segment_count", 0)),
        "city_pair_count": int(meta_rows.get("city_pair_count", 0)),
        "stop_shards": NUM_STOP_SHARDS,
    }
    (static_dir / "meta.json").write_text(
        json.dumps(meta_payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )

    # 2. cities.json
    cities = []
    city_idx_by_name = {}
    city_key_by_name = {}
    seen_keys = set()

    for idx, row in enumerate(
        conn.execute(
            """
            SELECT name, province, pinyin, initials, lat, lng,
                   station_count, station_names, direct_cities, hs_direct_cities
            FROM cities
            ORDER BY direct_cities DESC, station_count DESC, name ASC
            """
        )
    ):
        key = city_file_key(row["name"])
        if key in seen_keys:
            raise RuntimeError(f"Hash collision on city key {key} for {row['name']}")
        seen_keys.add(key)

        city_idx_by_name[row["name"]] = idx
        city_key_by_name[row["name"]] = key
        cities.append(
            {
                "idx": idx,
                "key": key,
                "name": row["name"],
                "province": row["province"] or "",
                "pinyin": row["pinyin"] or "",
                "initials": row["initials"] or "",
                "lat": row["lat"],
                "lng": row["lng"],
                "station_count": row["station_count"],
                "station_names_search": row["station_names"] or "",
                "direct_cities": row["direct_cities"],
                "hs_direct_cities": row["hs_direct_cities"],
            }
        )

    (static_dir / "cities.json").write_text(
        json.dumps({"cities": cities}, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )

    # 3. Group stations by city
    stations_by_city: dict[str, list[dict]] = defaultdict(list)
    for row in conn.execute(
        """
        SELECT station_id, name, city_name, telecode, lat, lng
        FROM stations
        ORDER BY usage DESC, name ASC
        """
    ):
        stations_by_city[row["city_name"]].append(
            {
                "station_id": row["station_id"],
                "name": row["name"],
                "telecode": row["telecode"] or "",
                "lat": row["lat"],
                "lng": row["lng"],
            }
        )

    # 4. Export compact sharded origin files (one per city)
    segs_by_origin: dict[str, list] = defaultdict(list)
    for row in conn.execute(
        """
        SELECT from_city, to_city, trip_id, train_code, train_type, category,
               from_seq, to_seq, from_station, to_station,
               depart_tod, arrive_tod, duration_min, day_diff, stops_between
        FROM direct_segments
        ORDER BY from_city, duration_min ASC, depart_tod ASC
        """
    ):
        segs_by_origin[row["from_city"]].append(row)

    max_origin_bytes = 0
    for city in cities:
        cname_item = city["name"]
        rows = segs_by_origin.get(cname_item, [])

        st_dict: dict[str, int] = {}
        st_list: list[str] = []
        trip_dict: dict[str, int] = {}
        trip_list: list[list[str]] = []
        compact_segs = []

        for r in rows:
            to_idx = city_idx_by_name.get(r["to_city"])
            if to_idx is None:
                continue

            fs = r["from_station"]
            if fs not in st_dict:
                st_dict[fs] = len(st_list)
                st_list.append(fs)
            ts = r["to_station"]
            if ts not in st_dict:
                st_dict[ts] = len(st_list)
                st_list.append(ts)

            tid = r["trip_id"]
            if tid not in trip_dict:
                trip_dict[tid] = len(trip_list)
                trip_list.append([tid, r["train_code"]])

            t_idx = TYPE_TO_IDX.get(r["train_type"], TYPE_TO_IDX["O"])
            is_hs = 1 if r["category"] == "highspeed" else 0

            compact_segs.append(
                [
                    to_idx,
                    trip_dict[tid],
                    st_dict[fs],
                    st_dict[ts],
                    t_idx,
                    is_hs,
                    r["from_seq"],
                    r["to_seq"],
                    r["depart_tod"],
                    r["arrive_tod"],
                    r["duration_min"],
                    r["day_diff"],
                    r["stops_between"],
                ]
            )

        payload = {
            "origin": {
                "name": cname_item,
                "province": city["province"],
                "lat": city["lat"],
                "lng": city["lng"],
                "stations": stations_by_city.get(cname_item, []),
            },
            "types": TRAIN_TYPES,
            "st": st_list,
            "tr": trip_list,
            "segs": compact_segs,
        }
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        out_file = origins_dir / f"{city['key']}.json"
        out_file.write_text(raw, encoding="utf-8")
        sz = len(raw.encode("utf-8"))
        if sz > max_origin_bytes:
            max_origin_bytes = sz

    # 5. Export sharded trip_stops (32 shards)
    trips_meta = {
        row["trip_id"]: {
            "c": row["train_code"],
            "t": row["train_type"],
            "cat": row["category"],
            "o": row["origin_station"],
            "d": row["dest_station"],
            "s": [],
        }
        for row in conn.execute(
            "SELECT trip_id, train_code, train_type, category, origin_station, dest_station FROM trips"
        )
    }

    for row in conn.execute(
        """
        SELECT trip_id, seq, station_name, city_name, arrive_time, depart_time,
               stay_minutes, day_diff, lat, lng
        FROM trip_stops
        ORDER BY trip_id, seq ASC
        """
    ):
        t_rec = trips_meta.get(row["trip_id"])
        if t_rec is not None:
            t_rec["s"].append(
                [
                    row["seq"],
                    row["station_name"],
                    row["city_name"],
                    row["arrive_time"],
                    row["depart_time"],
                    row["stay_minutes"],
                    row["day_diff"],
                    row["lat"],
                    row["lng"],
                ]
            )

    sharded_stops: list[dict] = [{} for _ in range(NUM_STOP_SHARDS)]
    for tid, rec in trips_meta.items():
        sharded_stops[fnv1a_shard(tid)][tid] = rec

    max_stop_bytes = 0
    for idx, shard_map in enumerate(sharded_stops):
        raw = json.dumps(shard_map, ensure_ascii=False, separators=(",", ":"))
        out_file = stops_dir / f"{idx:02d}.json"
        out_file.write_text(raw, encoding="utf-8")
        sz = len(raw.encode("utf-8"))
        if sz > max_stop_bytes:
            max_stop_bytes = sz

    conn.close()
    inject_asset_versions(out_dir)

    total_bytes = sum(p.stat().st_size for p in out_dir.rglob("*") if p.is_file())
    elapsed = time.perf_counter() - t0
    print(
        f"[done] Exported static site to {out_dir} "
        f"({total_bytes / (1024 * 1024):.1f} MB total, "
        f"max origin {max_origin_bytes / 1024:.1f} KB, "
        f"max stop shard {max_stop_bytes / 1024:.1f} KB) in {elapsed:.2f}s."
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Export static site bundle for GitHub Pages.")
    parser.add_argument("--out-dir", default=str(ROOT_DIR / "dist"), help="Output directory")
    parser.add_argument("--cname", default="", help="Optional custom domain for CNAME file")
    args = parser.parse_args()
    export_static(Path(args.out_dir), cname=args.cname)


if __name__ == "__main__":
    main()
