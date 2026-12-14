#!/usr/bin/env python3
"""
Build local SQLite database (data/rail.db) from:
  - data/raw/output_gtfs.zip (wensimehrp/chinese-railway-gtfs, CC BY 4.0)
  - data/raw/station_name.js (12306 station <-> city dictionary)
  - public/vendor/china.json (province polygons for accurate province tagging)
"""

import csv
import io
import json
import math
import re
import sqlite3
import time
import zipfile
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT_DIR / "data" / "raw"
GTFS_ZIP = RAW_DIR / "output_gtfs.zip"
GTFS_META = RAW_DIR / "gtfs_meta.json"
STATION_JS = RAW_DIR / "station_name.js"
CHINA_GEO = ROOT_DIR / "public" / "vendor" / "china.json"
DB_PATH = ROOT_DIR / "data" / "rail.db"

SUFFIX_RE = re.compile(r"(国际机场|机场|高铁|新区|新城|开发区|高新|园区|港|站|[东西南北中])$")

# 2026 China Railway train numbering classification:
# High-speed / EMU: X, G, D, C, S (and future 2026-12-28 T/K EMU slots)
# Conventional: Z (160km/h), N (140km/h, former T), V (120km/h, former K/local), Y (tourist)
HIGHSPEED_PREFIXES = {"X", "G", "D", "C", "S", "T", "K"}
KNOWN_DISPLAY_TYPES = {"G", "D", "C", "S", "Z", "N", "V"}

MUNICIPALITY_CITY = {
    "北京": "北京",
    "上海": "上海",
    "天津": "天津",
    "重庆": "重庆",
}


def shorten_province(name: str) -> str:
    if not name:
        return ""
    for suffix in (
        "维吾尔自治区",
        "回族自治区",
        "壮族自治区",
        "特别行政区",
        "自治区",
        "省",
        "市",
    ):
        if name.endswith(suffix):
            return name[: -len(suffix)]
    return name


def load_province_polygons(geo_path: Path) -> list[tuple[str, tuple[float, float, float, float], list]]:
    """Return list of (short_province_name, bbox, list_of_polygon_rings)."""
    if not geo_path.exists():
        return []
    geo = json.loads(geo_path.read_text("utf-8"))
    result = []
    for feat in geo.get("features", []):
        raw_name = feat.get("properties", {}).get("name", "")
        prov = shorten_province(raw_name)
        geom = feat.get("geometry") or {}
        gtype = geom.get("type")
        coords = geom.get("coordinates") or []
        if not prov or not coords:
            continue

        polygons = []
        if gtype == "Polygon":
            polygons.append(coords)
        elif gtype == "MultiPolygon":
            polygons.extend(coords)
        else:
            continue

        min_x = min_y = float("inf")
        max_x = max_y = float("-inf")
        for poly in polygons:
            for ring in poly:
                for pt in ring:
                    x, y = pt[0], pt[1]
                    if x < min_x:
                        min_x = x
                    if x > max_x:
                        max_x = x
                    if y < min_y:
                        min_y = y
                    if y > max_y:
                        max_y = y
        if min_x <= max_x:
            result.append((prov, (min_x, min_y, max_x, max_y), polygons))
    return result


def point_in_ring(x: float, y: float, ring: list) -> bool:
    inside = False
    n = len(ring)
    if n < 3:
        return False
    j = n - 1
    for i in range(n):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi + 1e-15) + xi):
            inside = not inside
        j = i
    return inside


def find_province(lng: float | None, lat: float | None, prov_polys: list) -> str:
    if lng is None or lat is None:
        return ""
    for prov, (min_x, min_y, max_x, max_y), polygons in prov_polys:
        if not (min_x <= lng <= max_x and min_y <= lat <= max_y):
            continue
        for poly in polygons:
            if not poly:
                continue
            # Exterior ring match and not inside any interior hole
            if point_in_ring(lng, lat, poly[0]):
                in_hole = any(point_in_ring(lng, lat, hole) for hole in poly[1:])
                if not in_hole:
                    return prov
    return ""


def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return r * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def parse_station_name_js(path: Path) -> tuple[dict, dict, dict]:
    tele_info: dict[str, dict] = {}
    name_info: dict[str, dict] = {}
    city_pinyin: dict[str, tuple[str, str]] = {}

    if not path.exists():
        return tele_info, name_info, city_pinyin

    raw = path.read_text("utf-8")
    for item in raw.split("@")[1:]:
        parts = item.split("|")
        if len(parts) < 8:
            continue
        st_name = parts[1].strip()
        tele = parts[2].strip()
        pinyin = parts[3].strip().lower()
        initials = parts[4].strip().lower()
        city = parts[7].strip()
        rec = {
            "name": st_name,
            "telecode": tele,
            "pinyin": pinyin,
            "initials": initials,
            "city": city,
        }
        if tele:
            tele_info[tele] = rec
        if st_name and st_name not in name_info:
            name_info[st_name] = rec
        if city:
            # Prefer exact city-name station pinyin
            if st_name == city or city not in city_pinyin:
                city_pinyin[city] = (pinyin, initials)

    return tele_info, name_info, city_pinyin


def parse_gtfs_time_min(val: str) -> int | None:
    if not val or ":" not in val:
        return None
    parts = val.strip().split(":")
    try:
        h = int(parts[0])
        m = int(parts[1])
        return h * 60 + m
    except ValueError:
        return None


def fmt_tod(minutes: int) -> str:
    tod = minutes % 1440
    return f"{tod // 60:02d}:{tod % 60:02d}"


def classify_train(train_code: str) -> tuple[str, str]:
    code = (train_code or "").strip().upper()
    prefix = code[0] if code and code[0].isalpha() else ""
    if prefix in HIGHSPEED_PREFIXES:
        display_type = prefix if prefix in KNOWN_DISPLAY_TYPES else "G"
        return display_type, "highspeed"
    if prefix in ("Z", "N", "V"):
        return prefix, "regular"
    return "O", "regular"


def build_database() -> None:
    t0 = time.perf_counter()
    if not GTFS_ZIP.exists():
        raise FileNotFoundError(f"Missing {GTFS_ZIP}. Run scripts/fetch_sources.py first.")

    print("[1/6] Loading 12306 station dictionary & province boundaries...")
    tele_info, name_info, city_pinyin = parse_station_name_js(STATION_JS)
    known_cities = set(city_pinyin.keys())
    prov_polys = load_province_polygons(CHINA_GEO)

    zf = zipfile.ZipFile(GTFS_ZIP)

    print("[2/6] Parsing GTFS stops, trips & stop_times...")
    stop_usage = Counter()
    stop_times_by_trip: dict[str, list[tuple[int, str, int, int]]] = defaultdict(list)

    with zf.open("stop_times.txt") as f:
        reader = csv.DictReader(io.TextIOWrapper(f, "utf-8"))
        for row in reader:
            trip_id = row["trip_id"].strip()
            stop_id = row["stop_id"].strip()
            seq = int(row["stop_sequence"])
            arr_min = parse_gtfs_time_min(row["arrival_time"])
            dep_min = parse_gtfs_time_min(row["departure_time"])
            if arr_min is None and dep_min is None:
                continue
            if arr_min is None:
                arr_min = dep_min
            if dep_min is None:
                dep_min = arr_min
            stop_times_by_trip[trip_id].append((seq, stop_id, arr_min, dep_min))
            stop_usage[stop_id] += 1

    # Load pinyin translations from GTFS as fallback for unmatched stops
    gtfs_pinyin: dict[str, str] = {}
    if "translations.txt" in zf.namelist():
        with zf.open("translations.txt") as f:
            reader = csv.DictReader(io.TextIOWrapper(f, "utf-8"))
            for row in reader:
                if row.get("table_name") == "stops" and row.get("language") == "zh-Latn-pinyin":
                    gtfs_pinyin[row["record_id"].strip()] = row["translation"].strip().lower()

    # Load stops (two-pass so fallback matching can verify geographic proximity)
    raw_stops = []
    with zf.open("stops.txt") as f:
        reader = csv.DictReader(io.TextIOWrapper(f, "utf-8"))
        for row in reader:
            sid = row["stop_id"].strip()
            sname = row["stop_name"].strip()
            try:
                lat = float(row["stop_lat"]) if row["stop_lat"] else None
                lng = float(row["stop_lon"]) if row["stop_lon"] else None
                if lat == 0.0 and lng == 0.0:
                    lat = lng = None
            except ValueError:
                lat = lng = None
            raw_stops.append((sid, sname, lat, lng))

    # First pass: direct telecode / exact station name matches to anchor city provinces & coords
    city_anchors: dict[str, list[tuple[float, float, str]]] = defaultdict(list)
    for sid, sname, lat, lng in raw_stops:
        info = tele_info.get(sid) or name_info.get(sname)
        if info and info.get("city") and lat is not None and lng is not None:
            prov = find_province(lng, lat, prov_polys)
            city_anchors[info["city"]].append((lat, lng, prov))

    city_anchor_center: dict[str, tuple[float, float]] = {}
    for c_name, pts in city_anchors.items():
        lats = sorted(p[0] for p in pts)
        lngs = sorted(p[1] for p in pts)
        city_anchor_center[c_name] = (lats[len(lats) // 2], lngs[len(lngs) // 2])

    def is_near_city(c_name: str, lat: float | None, lng: float | None, max_km: float = 120.0) -> bool:
        if lat is None or lng is None:
            return True
        anchor = city_anchor_center.get(c_name)
        if not anchor:
            return True
        return haversine_km(lat, lng, anchor[0], anchor[1]) <= max_km

    # Second pass: resolve every stop cleanly
    stations: dict[str, dict] = {}
    for sid, sname, lat, lng in raw_stops:
        prov = find_province(lng, lat, prov_polys)

        info = tele_info.get(sid) or name_info.get(sname)
        city = info["city"] if info and info.get("city") else ""
        pinyin = info["pinyin"] if info else gtfs_pinyin.get(sid, "")
        initials = info["initials"] if info else ""

        if not city:
            # Prefer municipality polygon match before fuzzy suffix matching
            if prov in MUNICIPALITY_CITY:
                city = MUNICIPALITY_CITY[prov]
            else:
                base = SUFFIX_RE.sub("", sname)
                if base in known_cities and is_near_city(base, lat, lng):
                    city = base
                elif (
                    base in name_info
                    and name_info[base].get("city")
                    and is_near_city(name_info[base]["city"], lat, lng)
                ):
                    city = name_info[base]["city"]
                else:
                    city = sname

        stations[sid] = {
            "station_id": sid,
            "name": sname,
            "city_name": city,
            "telecode": info["telecode"] if info else sid,
            "pinyin": pinyin,
            "initials": initials,
            "lat": lat,
            "lng": lng,
            "province": prov,
            "usage": stop_usage.get(sid, 0),
        }

    print(f"    Loaded {len(stations):,} stops and {len(stop_times_by_trip):,} trip timetables.")

    # Parse trips
    trips_rows = []
    trips_meta: dict[str, tuple[str, str, str]] = {}
    with zf.open("trips.txt") as f:
        reader = csv.DictReader(io.TextIOWrapper(f, "utf-8"))
        for row in reader:
            trip_id = row["trip_id"].strip()
            code = (row["trip_short_name"] or row["route_id"] or trip_id).strip()
            stops_seq = stop_times_by_trip.get(trip_id)
            if not stops_seq or len(stops_seq) < 2:
                continue
            stops_seq.sort(key=lambda x: x[0])
            train_type, category = classify_train(code)
            origin_st = stations.get(stops_seq[0][1], {}).get("name", stops_seq[0][1])
            dest_st = stations.get(stops_seq[-1][1], {}).get("name", stops_seq[-1][1])
            trips_meta[trip_id] = (code, train_type, category)
            trips_rows.append((trip_id, code, train_type, category, origin_st, dest_st, len(stops_seq)))

    print("[3/6] Computing direct city-to-city train segments...")
    trip_stops_rows = []
    segment_rows = []
    city_direct_dests: dict[str, set[str]] = defaultdict(set)
    city_hs_dests: dict[str, set[str]] = defaultdict(set)
    city_pairs: set[tuple[str, str]] = set()
    active_cities: set[str] = set()

    for trip_id, (code, train_type, category) in trips_meta.items():
        seq_list = stop_times_by_trip[trip_id]
        # Build resolved stop records
        resolved = []
        for idx, (orig_seq, sid, arr_min, dep_min) in enumerate(seq_list, start=1):
            st = stations.get(sid)
            if not st:
                continue
            stay = max(0, dep_min - arr_min)
            day_diff = arr_min // 1440
            resolved.append((idx, st, arr_min, dep_min))
            trip_stops_rows.append(
                (
                    trip_id,
                    idx,
                    sid,
                    st["name"],
                    st["city_name"],
                    arr_min,
                    dep_min,
                    fmt_tod(arr_min),
                    fmt_tod(dep_min),
                    stay,
                    day_diff,
                    st["lat"],
                    st["lng"],
                )
            )
            active_cities.add(st["city_name"])

        n = len(resolved)
        for i in range(n - 1):
            from_seq, from_st, _, from_dep = resolved[i]
            from_city = from_st["city_name"]
            from_day = from_dep // 1440
            from_tod = from_dep % 1440
            from_time_str = fmt_tod(from_dep)

            for j in range(i + 1, n):
                to_seq, to_st, to_arr, _ = resolved[j]
                to_city = to_st["city_name"]
                if to_city == from_city:
                    continue
                dur = to_arr - from_dep
                if dur <= 0:
                    continue
                to_day = to_arr // 1440
                to_tod = to_arr % 1440
                day_diff = max(0, to_day - from_day)
                stops_between = max(0, to_seq - from_seq - 1)

                segment_rows.append(
                    (
                        from_city,
                        to_city,
                        trip_id,
                        code,
                        train_type,
                        category,
                        from_seq,
                        to_seq,
                        from_st["name"],
                        to_st["name"],
                        from_tod,
                        to_tod,
                        from_time_str,
                        fmt_tod(to_arr),
                        dur,
                        day_diff,
                        stops_between,
                    )
                )
                city_direct_dests[from_city].add(to_city)
                if category == "highspeed":
                    city_hs_dests[from_city].add(to_city)
                city_pairs.add((from_city, to_city))

    print(
        f"    Generated {len(segment_rows):,} direct segments across {len(city_pairs):,} city pairs."
    )

    print("[4/6] Aggregating city metadata & representative coordinates...")
    stations_by_city: dict[str, list[dict]] = defaultdict(list)
    for st in stations.values():
        if st["usage"] > 0 or st["city_name"] in active_cities:
            stations_by_city[st["city_name"]].append(st)

    city_rows = []
    for city_name, st_list in stations_by_city.items():
        if city_name not in active_cities:
            continue
        # Sort by usage descending
        st_list.sort(key=lambda s: (-s["usage"], s["name"]))

        # Choose representative coordinate: exact city-name station if it has coords, else busiest with coords
        rep = None
        for s in st_list:
            if s["name"] == city_name and s["lat"] is not None and s["lng"] is not None:
                rep = s
                break
        if rep is None:
            for s in st_list:
                if s["lat"] is not None and s["lng"] is not None:
                    rep = s
                    break

        lat = rep["lat"] if rep else None
        lng = rep["lng"] if rep else None

        # Determine province by majority vote across stations in this city (avoids border-station misclassification)
        prov_votes = Counter(s["province"] for s in st_list if s["province"])
        if prov_votes:
            prov = prov_votes.most_common(1)[0][0]
        else:
            prov = ""
        if not prov and city_name in ("香港", "澳门"):
            prov = city_name
        elif not prov and lat is not None and lat < 21.5 and lng is not None and 99.0 <= lng <= 105.0:
            prov = "老挝"

        py, ini = city_pinyin.get(city_name, ("", ""))
        if not py and rep:
            py = rep["pinyin"]
            ini = rep["initials"]

        station_names_csv = ",".join(s["name"] for s in st_list)
        city_rows.append(
            (
                city_name,
                prov,
                py,
                ini,
                lat,
                lng,
                len(st_list),
                station_names_csv,
                len(city_direct_dests.get(city_name, set())),
                len(city_hs_dests.get(city_name, set())),
            )
        )

    print(f"    Prepared {len(city_rows):,} active cities.")

    print("[5/6] Writing SQLite database & building indexes...")
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp_db = DB_PATH.with_suffix(".db.tmp")
    if tmp_db.exists():
        tmp_db.unlink()

    conn = sqlite3.connect(tmp_db)
    conn.execute("PRAGMA journal_mode = OFF")
    conn.execute("PRAGMA synchronous = OFF")
    conn.execute("PRAGMA temp_store = MEMORY")
    conn.execute("PRAGMA cache_size = -64000")

    conn.executescript(
        """
        CREATE TABLE meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE cities (
            name TEXT PRIMARY KEY,
            province TEXT,
            pinyin TEXT,
            initials TEXT,
            lat REAL,
            lng REAL,
            station_count INTEGER NOT NULL,
            station_names TEXT,
            direct_cities INTEGER NOT NULL,
            hs_direct_cities INTEGER NOT NULL
        );

        CREATE TABLE stations (
            station_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            city_name TEXT NOT NULL,
            telecode TEXT,
            pinyin TEXT,
            initials TEXT,
            lat REAL,
            lng REAL,
            usage INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE trips (
            trip_id TEXT PRIMARY KEY,
            train_code TEXT NOT NULL,
            train_type TEXT NOT NULL,
            category TEXT NOT NULL,
            origin_station TEXT,
            dest_station TEXT,
            stop_count INTEGER NOT NULL
        );

        CREATE TABLE trip_stops (
            trip_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            station_id TEXT NOT NULL,
            station_name TEXT NOT NULL,
            city_name TEXT NOT NULL,
            arrive_min INTEGER NOT NULL,
            depart_min INTEGER NOT NULL,
            arrive_time TEXT NOT NULL,
            depart_time TEXT NOT NULL,
            stay_minutes INTEGER NOT NULL,
            day_diff INTEGER NOT NULL,
            lat REAL,
            lng REAL,
            PRIMARY KEY (trip_id, seq)
        );

        CREATE TABLE direct_segments (
            from_city TEXT NOT NULL,
            to_city TEXT NOT NULL,
            trip_id TEXT NOT NULL,
            train_code TEXT NOT NULL,
            train_type TEXT NOT NULL,
            category TEXT NOT NULL,
            from_seq INTEGER NOT NULL,
            to_seq INTEGER NOT NULL,
            from_station TEXT NOT NULL,
            to_station TEXT NOT NULL,
            depart_tod INTEGER NOT NULL,
            arrive_tod INTEGER NOT NULL,
            depart_time TEXT NOT NULL,
            arrive_time TEXT NOT NULL,
            duration_min INTEGER NOT NULL,
            day_diff INTEGER NOT NULL,
            stops_between INTEGER NOT NULL
        );
        """
    )

    conn.executemany(
        """
        INSERT INTO cities (name, province, pinyin, initials, lat, lng,
                            station_count, station_names, direct_cities, hs_direct_cities)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        city_rows,
    )

    station_rows = [
        (
            s["station_id"],
            s["name"],
            s["city_name"],
            s["telecode"],
            s["pinyin"],
            s["initials"],
            s["lat"],
            s["lng"],
            s["usage"],
        )
        for s in stations.values()
        if s["usage"] > 0 or s["city_name"] in active_cities
    ]
    conn.executemany(
        """
        INSERT INTO stations (station_id, name, city_name, telecode, pinyin, initials, lat, lng, usage)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        station_rows,
    )

    conn.executemany(
        """
        INSERT INTO trips (trip_id, train_code, train_type, category, origin_station, dest_station, stop_count)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        trips_rows,
    )

    conn.executemany(
        """
        INSERT INTO trip_stops (trip_id, seq, station_id, station_name, city_name,
                                arrive_min, depart_min, arrive_time, depart_time,
                                stay_minutes, day_diff, lat, lng)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        trip_stops_rows,
    )

    conn.executemany(
        """
        INSERT INTO direct_segments (
            from_city, to_city, trip_id, train_code, train_type, category,
            from_seq, to_seq, from_station, to_station,
            depart_tod, arrive_tod, depart_time, arrive_time,
            duration_min, day_diff, stops_between
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        segment_rows,
    )

    print("[6/6] Creating indexes & saving metadata...")
    conn.executescript(
        """
        CREATE INDEX idx_stations_city ON stations(city_name);
        CREATE INDEX idx_seg_from_dur ON direct_segments(from_city, duration_min);
        CREATE INDEX idx_seg_from_to_dur ON direct_segments(from_city, to_city, duration_min);
        CREATE INDEX idx_seg_from_cat_dur ON direct_segments(from_city, category, duration_min);
        """
    )

    # Read GTFS release metadata
    gtfs_meta_data = {}
    if GTFS_META.exists():
        try:
            gtfs_meta_data = json.loads(GTFS_META.read_text("utf-8"))
        except Exception:
            pass

    meta_pairs = [
        ("source", gtfs_meta_data.get("source", "wensimehrp/chinese-railway-gtfs")),
        ("license", gtfs_meta_data.get("license", "CC BY 4.0")),
        ("gtfs_tag", gtfs_meta_data.get("tag", "")),
        ("published_at", gtfs_meta_data.get("published_at", "")),
        ("built_at", datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")),
        ("city_count", str(len(city_rows))),
        ("station_count", str(len(station_rows))),
        ("train_count", str(len(trips_rows))),
        ("segment_count", str(len(segment_rows))),
        ("city_pair_count", str(len(city_pairs))),
    ]
    conn.executemany("INSERT INTO meta (key, value) VALUES (?, ?)", meta_pairs)

    conn.commit()
    conn.execute("ANALYZE")
    conn.close()

    tmp_db.replace(DB_PATH)
    elapsed = time.perf_counter() - t0
    size_mb = DB_PATH.stat().st_size / (1024 * 1024)
    print(f"[done] Built {DB_PATH} ({size_mb:.1f} MB) in {elapsed:.2f}s.")


if __name__ == "__main__":
    build_database()
