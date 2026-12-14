#!/usr/bin/env python3
"""
Download public railway schedule & map assets for the local China Rail Reachability app.

Sources:
1. wensimehrp/chinese-railway-gtfs (CC BY 4.0) - National railway GTFS timetable & WGS84 station coords
2. 12306 public station_name.js - Official station <-> city mapping & telecodes/pinyin
3. ECharts 5.5.1 - Local offline chart/map visualization runtime
4. Aliyun DataV GeoAtlas 100000_full.json - China province boundaries GeoJSON
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT_DIR / "data" / "raw"
FALLBACK_DIR = ROOT_DIR / "data_fallback"
VENDOR_DIR = ROOT_DIR / "public" / "vendor"

GTFS_LATEST_API = "https://api.github.com/repos/wensimehrp/chinese-railway-gtfs/releases/latest"
GTFS_FALLBACK_TAG = "gtfs-20261124-112841"
GTFS_FALLBACK_URL = (
    f"https://github.com/wensimehrp/chinese-railway-gtfs/releases/download/"
    f"{GTFS_FALLBACK_TAG}/output_gtfs.zip"
)
STATION_NAME_URL = "https://kyfw.12306.cn/otn/resources/js/framework/station_name.js"
ECHARTS_URLS = [
    "https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js",
    "https://unpkg.com/echarts@5.5.1/dist/echarts.min.js",
    "https://registry.npmmirror.com/echarts/5.5.1/files/dist/echarts.min.js",
]
CHINA_GEO_URLS = [
    "https://geo.datav.aliyun.com/areas_v3/bound/100000_full.json",
    "https://geo.datav.aliyun.com/areas_v3/bound/geojson?code=100000_full",
]


def curl_fetch_text(url: str, timeout: int = 30, extra_headers: list[str] | None = None) -> str:
    cmd = ["curl", "-fsSL", "--max-time", str(timeout), "-A", "Mozilla/5.0"]
    for h in extra_headers or []:
        cmd.extend(["-H", h])
    cmd.append(url)
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return res.stdout


def curl_download(url: str, dest: Path, timeout: int = 300) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    try:
        subprocess.run(
            [
                "curl",
                "-fSL",
                "--retry",
                "2",
                "--connect-timeout",
                "20",
                "--max-time",
                str(timeout),
                "-A",
                "Mozilla/5.0",
                "-o",
                str(tmp),
                url,
            ],
            check=True,
        )
        tmp.replace(dest)
    except Exception:
        if tmp.exists():
            tmp.unlink()
        raise


def download_with_fallbacks(urls: list[str], dest: Path, label: str, force: bool = False) -> None:
    if dest.exists() and dest.stat().st_size > 1024 and not force:
        print(f"[skip] {label} already exists ({dest.stat().st_size:,} bytes): {dest}")
        return
    last_err = None
    for url in urls:
        print(f"[download] {label} <- {url}")
        try:
            curl_download(url, dest)
            print(f"[ok] {label} saved ({dest.stat().st_size:,} bytes)")
            return
        except Exception as exc:
            last_err = exc
            print(f"[warn] failed from {url}: {exc}", file=sys.stderr)
    raise RuntimeError(f"All mirrors failed for {label}: {last_err}")


def fetch_gtfs(force: bool = False) -> None:
    gtfs_zip = RAW_DIR / "output_gtfs.zip"
    meta_file = RAW_DIR / "gtfs_meta.json"

    tag = GTFS_FALLBACK_TAG
    published_at = ""
    download_url = GTFS_FALLBACK_URL
    expected_size = 0

    try:
        print(f"[check] querying latest release: {GTFS_LATEST_API}")
        headers = []
        gh_token = os.environ.get("GITHUB_TOKEN", "").strip()
        if gh_token:
            headers.append(f"Authorization: Bearer {gh_token}")
        payload = json.loads(curl_fetch_text(GTFS_LATEST_API, timeout=25, extra_headers=headers))
        tag = payload.get("tag_name") or tag
        published_at = payload.get("published_at") or ""
        for asset in payload.get("assets", []):
            if asset.get("name") == "output_gtfs.zip":
                download_url = asset.get("browser_download_url") or download_url
                expected_size = int(asset.get("size") or 0)
                break
        print(f"[info] latest GTFS release: {tag} (published {published_at}, {expected_size:,} bytes)")
    except Exception as exc:
        print(f"[warn] GitHub API check failed, falling back to {tag}: {exc}", file=sys.stderr)

    need_download = force or not gtfs_zip.exists()
    if not need_download and expected_size > 0 and gtfs_zip.stat().st_size != expected_size:
        need_download = True

    if need_download:
        print(f"[download] GTFS zip <- {download_url}")
        curl_download(download_url, gtfs_zip, timeout=600)
        print(f"[ok] GTFS zip saved ({gtfs_zip.stat().st_size:,} bytes)")
    else:
        print(f"[skip] GTFS zip already up-to-date ({gtfs_zip.stat().st_size:,} bytes)")

    meta = {
        "source": "wensimehrp/chinese-railway-gtfs",
        "license": "CC BY 4.0",
        "tag": tag,
        "published_at": published_at,
        "download_url": download_url,
        "zip_size": gtfs_zip.stat().st_size,
    }
    meta_file.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="Fetch railway GTFS and web assets.")
    parser.add_argument("--force", action="store_true", help="Re-download existing files")
    parser.add_argument("--data-only", action="store_true", help="Only refresh railway data (skip vendor JS/GeoJSON)")
    args = parser.parse_args()

    RAW_DIR.mkdir(parents=True, exist_ok=True)
    VENDOR_DIR.mkdir(parents=True, exist_ok=True)

    fetch_gtfs(force=args.force)
    station_dest = RAW_DIR / "station_name.js"
    try:
        download_with_fallbacks(
            [STATION_NAME_URL],
            station_dest,
            "12306 station_name.js",
            force=args.force,
        )
    except Exception as exc:
        fallback_station = FALLBACK_DIR / "station_name.js"
        if fallback_station.exists():
            print(f"[warn] Live station_name.js failed ({exc}); using fallback snapshot: {fallback_station}")
            shutil.copy2(fallback_station, station_dest)
        else:
            raise

    if not args.data_only:
        download_with_fallbacks(
            ECHARTS_URLS,
            VENDOR_DIR / "echarts.min.js",
            "ECharts 5.5.1",
            force=args.force,
        )
        download_with_fallbacks(
            CHINA_GEO_URLS,
            VENDOR_DIR / "china.json",
            "China GeoJSON",
            force=args.force,
        )

    print("[done] All assets fetched successfully.")


if __name__ == "__main__":
    main()
