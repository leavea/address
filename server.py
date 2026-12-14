#!/usr/bin/env python3
"""
Local web server for China Rail Reachability Map.
Zero external dependencies (Python 3 stdlib + SQLite).
"""

import argparse
import json
import math
import mimetypes
import sqlite3
import sys
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = ROOT_DIR / "public"
DB_PATH = ROOT_DIR / "data" / "rail.db"

VALID_TYPES = {"G", "D", "C", "S", "X", "T", "K", "Z", "N", "V", "Y", "O"}


def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return r * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def parse_hhmm_to_min(value: str) -> int | None:
    if not value:
        return None
    parts = value.strip().split(":")
    if len(parts) != 2:
        return None
    try:
        h, m = int(parts[0]), int(parts[1])
        if 0 <= h <= 24 and 0 <= m < 60:
            return h * 60 + m
    except ValueError:
        return None
    return None


def get_bucket(minutes: int) -> str:
    if minutes <= 60:
        return "<=1h"
    if minutes <= 120:
        return "1-2h"
    if minutes <= 180:
        return "2-3h"
    if minutes <= 300:
        return "3-5h"
    if minutes <= 480:
        return "5-8h"
    return "8h+"


class RailRepository:
    def __init__(self, db_path: Path):
        self.db_path = db_path
        if not db_path.exists():
            raise FileNotFoundError(
                f"Database not found at {db_path}. Run scripts/build_db.py first."
            )
        self._load_caches()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True, timeout=15)
        conn.row_factory = sqlite3.Row
        return conn

    def _load_caches(self) -> None:
        with self._connect() as conn:
            self.meta = {
                row["key"]: row["value"]
                for row in conn.execute("SELECT key, value FROM meta")
            }
            self.cities_list = []
            self.cities_by_name = {}
            for row in conn.execute(
                """
                SELECT name, province, pinyin, initials, lat, lng,
                       station_count, station_names, direct_cities, hs_direct_cities
                FROM cities
                ORDER BY direct_cities DESC, station_count DESC, name ASC
                """
            ):
                item = {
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
                self.cities_list.append(item)
                self.cities_by_name[item["name"]] = item

            self.stations_by_city: dict[str, list[dict]] = {}
            for row in conn.execute(
                """
                SELECT station_id, name, city_name, telecode, lat, lng
                FROM stations
                ORDER BY usage DESC, name ASC
                """
            ):
                self.stations_by_city.setdefault(row["city_name"], []).append(
                    {
                        "station_id": row["station_id"],
                        "name": row["name"],
                        "telecode": row["telecode"] or "",
                        "lat": row["lat"],
                        "lng": row["lng"],
                    }
                )

    def get_meta(self) -> dict:
        return {
            "source": self.meta.get("source", "wensimehrp/chinese-railway-gtfs"),
            "license": self.meta.get("license", "CC BY 4.0"),
            "gtfs_tag": self.meta.get("gtfs_tag", ""),
            "published_at": self.meta.get("published_at", ""),
            "built_at": self.meta.get("built_at", ""),
            "city_count": int(self.meta.get("city_count", len(self.cities_list))),
            "station_count": int(self.meta.get("station_count", 0)),
            "train_count": int(self.meta.get("train_count", 0)),
            "segment_count": int(self.meta.get("segment_count", 0)),
            "city_pair_count": int(self.meta.get("city_pair_count", 0)),
        }

    def get_cities(self, query: str = "") -> list[dict]:
        q = query.strip().lower()
        if not q:
            return self.cities_list
        return [
            c
            for c in self.cities_list
            if q in c["name"].lower()
            or q in c["pinyin"].lower()
            or q in c["initials"].lower()
            or q in c["province"].lower()
            or q in c["station_names_search"].lower()
        ]

    def _build_segment_filters(
        self,
        max_minutes: int | None,
        category: str | None,
        types_raw: str | None,
        dep_from: str | None,
        dep_to: str | None,
    ) -> tuple[list[str], list]:
        clauses = []
        params = []

        if max_minutes is not None and max_minutes > 0:
            clauses.append("duration_min <= ?")
            params.append(max_minutes)

        if types_raw:
            parsed = [t.strip().upper() for t in types_raw.split(",") if t.strip().upper() in VALID_TYPES]
            if parsed and len(parsed) < len(VALID_TYPES):
                placeholders = ",".join("?" for _ in parsed)
                clauses.append(f"train_type IN ({placeholders})")
                params.extend(parsed)
        elif category in ("highspeed", "regular"):
            clauses.append("category = ?")
            params.append(category)

        dep_from_min = parse_hhmm_to_min(dep_from or "")
        dep_to_min = parse_hhmm_to_min(dep_to or "")
        if dep_from_min is not None:
            clauses.append("depart_tod >= ?")
            params.append(dep_from_min)
        if dep_to_min is not None:
            clauses.append("depart_tod <= ?")
            params.append(dep_to_min)

        return clauses, params

    def get_reachable(
        self,
        city_name: str,
        max_minutes: int | None = None,
        category: str | None = None,
        types_raw: str | None = None,
        dep_from: str | None = None,
        dep_to: str | None = None,
    ) -> dict:
        origin = self.cities_by_name.get(city_name)
        if not origin:
            raise KeyError(f"未找到出发城市：{city_name}")

        extra_clauses, extra_params = self._build_segment_filters(
            max_minutes, category, types_raw, dep_from, dep_to
        )
        where_sql = " AND ".join(["from_city = ?"] + extra_clauses)
        sql = f"""
            SELECT to_city, trip_id, train_code, train_type, category,
                   from_station, to_station, depart_time, arrive_time,
                   duration_min, day_diff
            FROM direct_segments
            WHERE {where_sql}
        """

        agg: dict[str, dict] = {}
        with self._connect() as conn:
            for row in conn.execute(sql, [city_name] + extra_params):
                dest = row["to_city"]
                dur = row["duration_min"]
                cat = row["category"]
                trip_id = row["trip_id"]

                entry = agg.get(dest)
                if entry is None:
                    entry = {
                        "min_minutes": dur,
                        "hs_min_minutes": dur if cat == "highspeed" else None,
                        "reg_min_minutes": dur if cat == "regular" else None,
                        "trips_all": {trip_id},
                        "trips_hs": {trip_id} if cat == "highspeed" else set(),
                        "trips_reg": {trip_id} if cat == "regular" else set(),
                        "fastest_train": {
                            "train_code": row["train_code"],
                            "train_type": row["train_type"],
                            "category": cat,
                            "from_station": row["from_station"],
                            "to_station": row["to_station"],
                            "depart_time": row["depart_time"],
                            "arrive_time": row["arrive_time"],
                            "duration_minutes": dur,
                            "day_diff": row["day_diff"],
                        },
                    }
                    agg[dest] = entry
                else:
                    entry["trips_all"].add(trip_id)
                    if cat == "highspeed":
                        entry["trips_hs"].add(trip_id)
                        if entry["hs_min_minutes"] is None or dur < entry["hs_min_minutes"]:
                            entry["hs_min_minutes"] = dur
                    else:
                        entry["trips_reg"].add(trip_id)
                        if entry["reg_min_minutes"] is None or dur < entry["reg_min_minutes"]:
                            entry["reg_min_minutes"] = dur

                    if dur < entry["min_minutes"]:
                        entry["min_minutes"] = dur
                        entry["fastest_train"] = {
                            "train_code": row["train_code"],
                            "train_type": row["train_type"],
                            "category": cat,
                            "from_station": row["from_station"],
                            "to_station": row["to_station"],
                            "depart_time": row["depart_time"],
                            "arrive_time": row["arrive_time"],
                            "duration_minutes": dur,
                            "day_diff": row["day_diff"],
                        }

        destinations = []
        provinces = set()
        hs_dests = 0
        reg_dests = 0

        o_lat, o_lng = origin["lat"], origin["lng"]

        for dest_name, entry in agg.items():
            dest_info = self.cities_by_name.get(dest_name)
            if not dest_info:
                continue
            prov = dest_info["province"]
            if prov:
                provinces.add(prov)
            if entry["hs_min_minutes"] is not None:
                hs_dests += 1
            if entry["reg_min_minutes"] is not None:
                reg_dests += 1

            dist_km = None
            if (
                o_lat is not None
                and o_lng is not None
                and dest_info["lat"] is not None
                and dest_info["lng"] is not None
            ):
                dist_km = round(haversine_km(o_lat, o_lng, dest_info["lat"], dest_info["lng"]), 1)

            destinations.append(
                {
                    "city": dest_name,
                    "province": prov,
                    "pinyin": dest_info["pinyin"],
                    "lat": dest_info["lat"],
                    "lng": dest_info["lng"],
                    "distance_km": dist_km,
                    "min_minutes": entry["min_minutes"],
                    "hs_min_minutes": entry["hs_min_minutes"],
                    "reg_min_minutes": entry["reg_min_minutes"],
                    "train_count": len(entry["trips_all"]),
                    "hs_train_count": len(entry["trips_hs"]),
                    "reg_train_count": len(entry["trips_reg"]),
                    "time_bucket": get_bucket(entry["min_minutes"]),
                    "fastest_train": entry["fastest_train"],
                }
            )

        destinations.sort(key=lambda d: (d["min_minutes"], -d["train_count"], d["city"]))

        fastest = (
            {"city": destinations[0]["city"], "min_minutes": destinations[0]["min_minutes"]}
            if destinations
            else None
        )
        with_dist = [d for d in destinations if d["distance_km"] is not None]
        farthest_item = max(with_dist, key=lambda d: d["distance_km"]) if with_dist else None
        farthest = (
            {
                "city": farthest_item["city"],
                "distance_km": farthest_item["distance_km"],
                "min_minutes": farthest_item["min_minutes"],
            }
            if farthest_item
            else None
        )

        return {
            "origin": {
                "name": origin["name"],
                "province": origin["province"],
                "lat": origin["lat"],
                "lng": origin["lng"],
                "stations": self.stations_by_city.get(origin["name"], []),
            },
            "summary": {
                "total_destinations": len(destinations),
                "highspeed_destinations": hs_dests,
                "regular_destinations": reg_dests,
                "provinces_count": len(provinces),
                "fastest_destination": fastest,
                "farthest_destination": farthest,
            },
            "destinations": destinations,
        }

    def get_trains(
        self,
        from_city: str,
        to_city: str,
        max_minutes: int | None = None,
        category: str | None = None,
        types_raw: str | None = None,
        dep_from: str | None = None,
        dep_to: str | None = None,
    ) -> dict:
        origin = self.cities_by_name.get(from_city)
        dest = self.cities_by_name.get(to_city)
        if not origin or not dest:
            raise KeyError("出发或目的城市不存在")

        extra_clauses, extra_params = self._build_segment_filters(
            max_minutes, category, types_raw, dep_from, dep_to
        )
        where_sql = " AND ".join(["from_city = ?", "to_city = ?"] + extra_clauses)
        sql = f"""
            SELECT trip_id, train_code, train_type, category,
                   from_seq, to_seq, from_station, to_station,
                   depart_tod, arrive_tod, depart_time, arrive_time,
                   duration_min, day_diff, stops_between
            FROM direct_segments
            WHERE {where_sql}
            ORDER BY duration_min ASC, depart_tod ASC, train_code ASC
        """

        trains = []
        with self._connect() as conn:
            for row in conn.execute(sql, [from_city, to_city] + extra_params):
                trains.append(
                    {
                        "trip_id": row["trip_id"],
                        "train_code": row["train_code"],
                        "train_type": row["train_type"],
                        "category": row["category"],
                        "from_seq": row["from_seq"],
                        "to_seq": row["to_seq"],
                        "from_station": row["from_station"],
                        "to_station": row["to_station"],
                        "depart_minutes": row["depart_tod"],
                        "arrive_minutes": row["arrive_tod"],
                        "depart_time": row["depart_time"],
                        "arrive_time": row["arrive_time"],
                        "duration_minutes": row["duration_min"],
                        "day_diff": row["day_diff"],
                        "stops_between": row["stops_between"],
                    }
                )

        dist_km = None
        if (
            origin["lat"] is not None
            and origin["lng"] is not None
            and dest["lat"] is not None
            and dest["lng"] is not None
        ):
            dist_km = round(haversine_km(origin["lat"], origin["lng"], dest["lat"], dest["lng"]), 1)

        return {
            "from_city": from_city,
            "to_city": to_city,
            "distance_km": dist_km,
            "count": len(trains),
            "trains": trains,
        }

    def get_train_stops(self, trip_id: str) -> dict:
        with self._connect() as conn:
            trip = conn.execute(
                """
                SELECT trip_id, train_code, train_type, category, origin_station, dest_station
                FROM trips
                WHERE trip_id = ?
                """,
                (trip_id,),
            ).fetchone()
            if not trip:
                raise KeyError(f"未找到车次：{trip_id}")

            stops = [
                {
                    "seq": row["seq"],
                    "station_name": row["station_name"],
                    "city_name": row["city_name"],
                    "arrive_time": row["arrive_time"],
                    "depart_time": row["depart_time"],
                    "stay_minutes": row["stay_minutes"],
                    "day_diff": row["day_diff"],
                    "lat": row["lat"],
                    "lng": row["lng"],
                }
                for row in conn.execute(
                    """
                    SELECT seq, station_name, city_name, arrive_time, depart_time,
                           stay_minutes, day_diff, lat, lng
                    FROM trip_stops
                    WHERE trip_id = ?
                    ORDER BY seq ASC
                    """,
                    (trip_id,),
                )
            ]

        return {
            "trip_id": trip["trip_id"],
            "train_code": trip["train_code"],
            "train_type": trip["train_type"],
            "category": trip["category"],
            "origin_station": trip["origin_station"],
            "dest_station": trip["dest_station"],
            "stops": stops,
        }


def make_handler(repo: RailRepository):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            sys.stderr.write(f"[http] {self.address_string()} - {format % args}\n")

        def _send_json(self, payload: dict, status: int = HTTPStatus.OK) -> None:
            body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(body)

        def _send_static(self, rel_path: str) -> None:
            if rel_path in ("", "/"):
                rel_path = "/index.html"
            clean = Path(rel_path.lstrip("/"))
            try:
                target = (PUBLIC_DIR / clean).resolve()
                target.relative_to(PUBLIC_DIR.resolve())
            except Exception:
                self.send_error(HTTPStatus.FORBIDDEN, "Forbidden")
                return

            if not target.is_file():
                self.send_error(HTTPStatus.NOT_FOUND, "Not Found")
                return

            content = target.read_bytes()
            ctype, _ = mimetypes.guess_type(str(target))
            if not ctype:
                ctype = "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                ctype += "; charset=utf-8"

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(content)))
            if str(clean).startswith("vendor/"):
                self.send_header("Cache-Control", "public, max-age=86400")
            else:
                self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(content)

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            def q1(name: str, default: str = "") -> str:
                vals = qs.get(name)
                return vals[0] if vals else default

            def q_int(name: str) -> int | None:
                raw = q1(name)
                if not raw:
                    return None
                try:
                    return int(raw)
                except ValueError:
                    return None

            try:
                if path == "/api/meta":
                    self._send_json(repo.get_meta())
                elif path == "/api/cities":
                    self._send_json({"cities": repo.get_cities(q1("q"))})
                elif path == "/api/reachable":
                    city = q1("city")
                    if not city:
                        self._send_json({"error": "缺少参数 city"}, HTTPStatus.BAD_REQUEST)
                        return
                    data = repo.get_reachable(
                        city_name=city,
                        max_minutes=q_int("max_minutes"),
                        category=q1("category") or None,
                        types_raw=q1("types") or None,
                        dep_from=q1("dep_from") or None,
                        dep_to=q1("dep_to") or None,
                    )
                    self._send_json(data)
                elif path == "/api/trains":
                    from_city = q1("from_city")
                    to_city = q1("to_city")
                    if not from_city or not to_city:
                        self._send_json(
                            {"error": "缺少参数 from_city 或 to_city"}, HTTPStatus.BAD_REQUEST
                        )
                        return
                    data = repo.get_trains(
                        from_city=from_city,
                        to_city=to_city,
                        max_minutes=q_int("max_minutes"),
                        category=q1("category") or None,
                        types_raw=q1("types") or None,
                        dep_from=q1("dep_from") or None,
                        dep_to=q1("dep_to") or None,
                    )
                    self._send_json(data)
                elif path == "/api/train_stops":
                    trip_id = q1("trip_id")
                    if not trip_id:
                        self._send_json({"error": "缺少参数 trip_id"}, HTTPStatus.BAD_REQUEST)
                        return
                    self._send_json(repo.get_train_stops(trip_id))
                else:
                    self._send_static(path)
            except KeyError as exc:
                self._send_json({"error": str(exc.args[0])}, HTTPStatus.NOT_FOUND)
            except Exception as exc:
                sys.stderr.write(f"[error] {path}: {exc}\n")
                self._send_json({"error": "服务端内部错误"}, HTTPStatus.INTERNAL_SERVER_ERROR)

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser(description="Start China Rail Reachability Map web server.")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8080, help="Bind port (default: 8080)")
    args = parser.parse_args()

    repo = RailRepository(DB_PATH)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(repo))
    print(f"China Rail Reachability Map running at http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server...")
        server.server_close()


if __name__ == "__main__":
    main()
