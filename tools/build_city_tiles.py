#!/usr/bin/env python3
"""Build the city-wide tile set for the Stockholm wind lab.

Outputs a fixed-degree grid of building-footprint GeoJSON tiles plus an
index.json into geodata/city/ (generated data, git-ignored). The page then
loads only the tiles intersecting the requested 2:1 wind window.

Input: a Geofabrik PBF extract (download URL below) or an existing big
GeoJSON FeatureCollection. For PBF input this script needs pyosmium:

    python -m pip install osmium

Example (download Sweden extract, filter in one streaming pass):

    python tools/build_city_tiles.py --pbf sweden-latest.osm.pbf --download

Example (existing GeoJSON, e.g. output of osmium export):

    python tools/build_city_tiles.py --geojson buildings.geojson

Tile grid: 0.04 deg lon x 0.02 deg lat, file tile_<ix>_<iy>.geojson with
ix = floor(lon / 0.04), iy = floor(lat / 0.02). Buildings are assigned by
their largest outer-ring centroid and clipped to the Greater Stockholm bbox.
The script is deterministic and re-runnable: old tile_*.geojson files in the
output directory are replaced.
"""

import argparse
import json
import math
import sys
import urllib.request
from pathlib import Path

TILE_LON = 0.04
TILE_LAT = 0.02
DEFAULT_BBOX = (17.60, 59.15, 18.35, 59.50)  # lonMin, latMin, lonMax, latMax
GEOFABRIK_URL = "https://download.geofabrik.de/europe/sweden-latest.osm.pbf"
KEEP_PROPS = ("building:levels", "height")


def ring_area_centroid(ring):
    """Signed area and centroid of a lon/lat ring (shoelace; degrees)."""
    if len(ring) < 3:
        return 0.0, 0.0, 0.0
    area2 = 0.0
    cx = 0.0
    cy = 0.0
    for i in range(len(ring)):
        x0, y0 = ring[i][0], ring[i][1]
        x1, y1 = ring[(i + 1) % len(ring)][0], ring[(i + 1) % len(ring)][1]
        cross = x0 * y1 - x1 * y0
        area2 += cross
        cx += (x0 + x1) * cross
        cy += (y0 + y1) * cross
    if abs(area2) < 1e-18:
        xs = [p[0] for p in ring]
        ys = [p[1] for p in ring]
        return 0.0, sum(xs) / len(xs), sum(ys) / len(ys)
    return area2 / 2.0, cx / (3.0 * area2), cy / (3.0 * area2)


def normalize_ring(ring):
    """Ensure a GeoJSON ring has >= 4 positions and is closed."""
    out = []
    for p in ring:
        if not isinstance(p, (list, tuple)) or len(p) < 2:
            continue
        lon, lat = float(p[0]), float(p[1])
        if math.isfinite(lon) and math.isfinite(lat):
            out.append([lon, lat])
    if len(out) < 3:
        return None
    if out[0] != out[-1]:
        out.append([out[0][0], out[0][1]])
    return out if len(out) >= 4 else None


def normalize_polygons(polys):
    """Return valid Polygon coordinate arrays (outer ring + inner rings)."""
    out = []
    for poly in polys:
        if not poly:
            continue
        outer = normalize_ring(poly[0])
        if outer is None:
            continue
        rings = [outer]
        for hole in poly[1:]:
            ring = normalize_ring(hole)
            if ring is not None:
                rings.append(ring)
        out.append(rings)
    return out


def props_from(tags):
    return {k: tags[k] for k in KEEP_PROPS if k in tags}


def make_feature(polys, props):
    geometry = ({"type": "Polygon", "coordinates": polys[0]}
                if len(polys) == 1 else
                {"type": "MultiPolygon", "coordinates": polys})
    return {"type": "Feature", "properties": props, "geometry": geometry}


def centroid_of(polys):
    """Centroid of the largest outer ring; used for clipping and tiling."""
    best = None
    for poly in polys:
        if not poly:
            continue
        area, cx, cy = ring_area_centroid(poly[0])
        if best is None or abs(area) > best[0]:
            best = (abs(area), cx, cy)
    if best is None:
        return None
    return best[1], best[2]


def read_pbf(path, bbox, tiles, stats):
    """Stream building areas (ways + multipolygons) out of a PBF extract."""
    try:
        import osmium
        import osmium.filter as ofilter
    except ImportError:
        sys.exit("PBF input needs pyosmium: python -m pip install osmium")

    processor = osmium.FileProcessor(str(path))
    # Areas turn closed building ways and building multipolygon relations into
    # polygons with rings; the key filter limits the expensive first pass.
    processor = processor.with_locations().with_areas(ofilter.KeyFilter("building"))
    processor = processor.with_filter(ofilter.KeyFilter("building"))
    for obj in processor:
        if not isinstance(obj, osmium.osm.Area):
            continue
        tags = obj.tags
        if "building" not in tags:
            continue
        stats["features_read"] += 1
        try:
            polys = []
            for outer_ring in obj.outer_rings():
                outer = [[nr.location.lon, nr.location.lat] for nr in outer_ring]
                holes = [[[nr.location.lon, nr.location.lat] for nr in inner_ring]
                         for inner_ring in obj.inner_rings(outer_ring)]
                polys.append([outer] + holes)
        except Exception:
            stats["invalid"] += 1
            continue
        add_feature(polys, props_from(tags), bbox, tiles, stats)


def read_geojson(path, bbox, tiles, stats):
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    features = data.get("features", []) if isinstance(data, dict) else []
    for ft in features:
        stats["features_read"] += 1
        geom = (ft or {}).get("geometry") or {}
        gtype = geom.get("type")
        if gtype == "Polygon":
            polys = [geom.get("coordinates") or []]
        elif gtype == "MultiPolygon":
            polys = geom.get("coordinates") or []
        else:
            stats["invalid"] += 1
            continue
        add_feature(polys, props_from((ft or {}).get("properties") or {}),
                    bbox, tiles, stats)


def add_feature(raw_polys, props, bbox, tiles, stats):
    polys = normalize_polygons(raw_polys)
    if not polys:
        stats["invalid"] += 1
        return
    center = centroid_of(polys)
    if center is None:
        stats["invalid"] += 1
        return
    lon, lat = center
    lon_min, lat_min, lon_max, lat_max = bbox
    if not (lon_min <= lon <= lon_max and lat_min <= lat <= lat_max):
        stats["outside"] += 1
        return
    stats["inside"] += 1
    ix = math.floor(lon / TILE_LON)
    iy = math.floor(lat / TILE_LAT)
    tiles.setdefault((ix, iy), []).append(make_feature(polys, props))


def download_file(url, dest):
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    print(f"Downloading {url} -> {dest}")
    with urllib.request.urlopen(url) as resp, open(part, "wb") as out:
        total = int(resp.headers.get("Content-Length") or 0)
        got = 0
        while True:
            chunk = resp.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
            got += len(chunk)
            if total:
                print(f"\r  {got / 1048576:.1f} / {total / 1048576:.1f} MiB", end="")
    if total:
        print()
    part.replace(dest)
    print(f"Downloaded {dest} ({dest.stat().st_size / 1048576:.1f} MiB)")


def main():
    ap = argparse.ArgumentParser(description="Build geodata/city tile set")
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--pbf", help="OSM PBF extract (e.g. sweden-latest.osm.pbf)")
    src.add_argument("--geojson", help="existing big GeoJSON FeatureCollection")
    ap.add_argument("--download", action="store_true",
                    help=f"download {GEOFABRIK_URL} to the --pbf path first")
    ap.add_argument("--out", default="geodata/city", help="output directory (default: geodata/city)")
    ap.add_argument("--bbox", default="17.60,59.15,18.35,59.50",
                    help="clip bbox lonMin,latMin,lonMax,latMax")
    args = ap.parse_args()

    if args.pbf and args.download and not Path(args.pbf).exists():
        download_file(GEOFABRIK_URL, args.pbf)
    if args.pbf and not Path(args.pbf).exists():
        sys.exit(f"PBF not found: {args.pbf}")

    try:
        bbox = tuple(float(v) for v in args.bbox.split(","))
        if len(bbox) != 4:
            raise ValueError
    except ValueError:
        sys.exit("--bbox must be lonMin,latMin,lonMax,latMax")

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    tiles = {}
    stats = {"features_read": 0, "inside": 0, "outside": 0, "invalid": 0}
    if args.pbf:
        read_pbf(args.pbf, bbox, tiles, stats)
    else:
        read_geojson(args.geojson, bbox, tiles, stats)

    # Replace previous generated tiles so re-runs are exact.
    for old in out_dir.glob("tile_*_*.geojson"):
        old.unlink()

    index_tiles = []
    written_features = 0
    written_bytes = 0
    for (ix, iy) in sorted(tiles):
        feats = tiles[(ix, iy)]
        # Sort by geometry so output is deterministic regardless of input order.
        feats.sort(key=lambda ft: json.dumps(ft["geometry"], separators=(",", ":"), sort_keys=True))
        fname = f"tile_{ix}_{iy}.geojson"
        fc = {"type": "FeatureCollection", "features": feats}
        text = json.dumps(fc, separators=(",", ":"), ensure_ascii=False, sort_keys=True)
        path = out_dir / fname
        path.write_text(text + "\n", encoding="utf-8")
        written_bytes += path.stat().st_size
        written_features += len(feats)
        index_tiles.append({
            "ix": ix,
            "iy": iy,
            "file": fname,
            "bbox": [round(ix * TILE_LON, 8), round(iy * TILE_LAT, 8),
                     round((ix + 1) * TILE_LON, 8), round((iy + 1) * TILE_LAT, 8)],
            "count": len(feats),
        })

    index = {"tileLon": TILE_LON, "tileLat": TILE_LAT, "tiles": index_tiles}
    (out_dir / "index.json").write_text(
        json.dumps(index, separators=(",", ":"), sort_keys=True) + "\n", encoding="utf-8")

    print(f"Features read: {stats['features_read']}")
    print(f"Features inside bbox: {stats['inside']} (outside {stats['outside']}, invalid {stats['invalid']})")
    print(f"Tiles written: {len(index_tiles)} · files: {len(index_tiles) + 1} (incl. index.json)")
    print(f"Tile features written: {written_features} · tile bytes: {written_bytes}")
    print(f"Output: {out_dir}")


if __name__ == "__main__":
    main()
