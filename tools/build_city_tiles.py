#!/usr/bin/env python3
"""Build the city-wide tile set for the Stockholm wind lab.

Outputs a fixed-degree grid of building-footprint GeoJSON tiles plus an
index.json into geodata/city/ (generated data, git-ignored). The page then
loads only the tiles intersecting the requested 2:1 wind window.

With PBF input it also draws overview.jpg, the small dark Stockholm map used
by the page's area picker (click to centre the 3.58 x 1.79 km wind window).

Input: a Geofabrik PBF extract (download URL below) or an existing big
GeoJSON FeatureCollection. PBF input needs pyosmium, and Pillow for the
overview map (without Pillow the tiles are still built):

    python -m pip install osmium pillow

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

# Picker map extent; must match CITY_MAP in app.js.
OVERVIEW_BBOX = (17.85, 59.25, 18.20, 59.42)  # lonMin, latMin, lonMax, latMax
OVERVIEW_NAME = "overview.jpg"
OVERVIEW_W = 2160  # 3× the 720 px CSS map so city-window overlay crops stay legible
OVERVIEW_WATER = (12, 45, 67)
OVERVIEW_LAND = (25, 30, 34)
OVERVIEW_GREEN = (18, 48, 40)
OVERVIEW_COAST = (86, 142, 170)
OVERVIEW_ROADS = {
    # highway: (rgb, width at 720 px, draw order; minor first)
    "motorway": ((176, 132, 84), 3.0, 80),
    "motorway_link": ((150, 118, 84), 1.6, 70),
    "trunk": ((164, 129, 91), 2.6, 75),
    "trunk_link": ((132, 108, 84), 1.4, 65),
    "primary": ((142, 123, 102), 2.2, 60),
    "primary_link": ((120, 106, 94), 1.2, 55),
    "secondary": ((94, 108, 121), 1.6, 50),
    "secondary_link": ((84, 98, 111), 1.0, 45),
    "tertiary": ((72, 86, 99), 1.2, 40),
    "tertiary_link": ((66, 80, 92), 0.8, 35),
    "residential": ((42, 56, 69), 0.9, 20),
    "unclassified": ((45, 59, 72), 0.9, 18),
    "living_street": ((48, 62, 75), 0.8, 16),
    "pedestrian": ((50, 68, 80), 0.8, 14),
    "service": ((34, 46, 58), 0.7, 10),
}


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


def write_overview(pbf_path, out_dir):
    """Draw the picker basemap from OSM roads/water/coastline (deterministic)."""
    try:
        import osmium
        import osmium.filter as ofilter
        from PIL import Image, ImageDraw, ImageFont
    except ImportError:
        print("Overview: skipped (needs pyosmium + Pillow: python -m pip install osmium pillow)")
        return

    lon_min, lat_min, lon_max, lat_max = OVERVIEW_BBOX
    kx = 111320.0 * math.cos(math.radians((lat_min + lat_max) / 2.0))
    ky = 110540.0
    wm = (lon_max - lon_min) * kx
    hm = (lat_max - lat_min) * ky
    w = OVERVIEW_W
    h = round(w * hm / wm)
    s = w / 720.0  # line widths were tuned at 720 px

    def xy(lon, lat):
        return ((lon - lon_min) / (lon_max - lon_min) * w,
                (lat_max - lat) / (lat_max - lat_min) * h)

    def in_bounds(lon, lat):
        return lon_min <= lon <= lon_max and lat_min <= lat <= lat_max

    def pts_of(way):
        # Clipped extracts can leave boundary ways with nodes that have no
        # location; skip those ways instead of aborting the whole overview.
        try:
            return [(n.location.lon, n.location.lat) for n in way.nodes]
        except Exception:
            return []

    roads = []
    greens = []
    coast = []
    water_polys = []
    seeds = []

    proc = osmium.FileProcessor(str(pbf_path)).with_locations()
    for obj in proc:
        if not isinstance(obj, osmium.osm.Way):
            continue
        tags = obj.tags
        if not tags:
            continue
        hw = tags.get("highway")
        if hw in OVERVIEW_ROADS:
            if tags.get("tunnel") in ("yes", "building_passage"):
                continue
            pts = pts_of(obj)
            if pts and any(in_bounds(lon, lat) for lon, lat in pts):
                col, width, order = OVERVIEW_ROADS[hw]
                roads.append((order, col, width, pts))
        if tags.get("natural") == "coastline":
            pts = pts_of(obj)
            if len(pts) >= 2:
                coast.append(pts)
                # OSM convention: land is on the left, water on the right.
                for i in range(len(pts) - 1):
                    x0, y0 = pts[i]
                    x1, y1 = pts[i + 1]
                    dx, dy = x1 - x0, y1 - y0
                    seg = math.hypot(dx, dy)
                    if seg < 0.004:
                        continue
                    mx, my = (x0 + x1) / 2.0, (y0 + y1) / 2.0
                    if not in_bounds(mx, my):
                        continue
                    nx, ny = dy / seg, -dx / seg
                    sx, sy = mx + nx * 0.0012, my + ny * 0.0012
                    if in_bounds(sx, sy):
                        seeds.append((sx, sy))
                    break
        closed = None
        if tags.get("natural") == "water" or tags.get("landuse") == "reservoir" or tags.get("waterway") == "riverbank":
            closed = pts_of(obj)
            if len(closed) >= 4 and closed[0] == closed[-1] and any(in_bounds(lon, lat) for lon, lat in closed):
                water_polys.append(closed)
        is_green = (tags.get("natural") in ("wood", "scrub", "grassland", "heath")
                    or tags.get("leisure") in ("park", "garden", "nature_reserve", "golf_course")
                    or tags.get("landuse") in ("forest", "grass", "meadow", "cemetery", "recreation_ground"))
        if is_green:
            pts = pts_of(obj)
            if len(pts) >= 4 and pts[0] == pts[-1] and any(in_bounds(lon, lat) for lon, lat in pts):
                greens.append(pts)

    # Multipolygon lakes (Mälaren etc.) and other water areas.
    aproc = osmium.FileProcessor(str(pbf_path)).with_locations().with_areas(ofilter.KeyFilter("natural"))
    for obj in aproc:
        if not isinstance(obj, osmium.osm.Area) or obj.tags.get("natural") != "water":
            continue
        try:
            for outer_ring in obj.outer_rings():
                ring = [(nr.location.lon, nr.location.lat) for nr in outer_ring]
                if len(ring) >= 3:
                    water_polys.append(ring)
        except Exception:
            pass

    # Water mask: rasterise coast + water outlines as barriers, then flood from
    # points on the water side of the coastline. Components larger than half
    # the map are the mainland (a seed missed the water), so they stay land.
    raw = Image.new("L", (w, h), 255)
    draw_raw = ImageDraw.Draw(raw)
    for pts in water_polys:
        draw_raw.line([xy(lon, lat) for lon, lat in pts], fill=0, width=max(2, int(round(2 * s))))
    for pts in coast:
        draw_raw.line([xy(lon, lat) for lon, lat in pts], fill=0, width=max(4, int(round(4 * s))))
    water_labels = []
    label = 100
    for lon, lat in seeds:
        px = xy(lon, lat)
        ix, iy = int(round(px[0])), int(round(px[1]))
        if not (0 <= ix < w and 0 <= iy < h) or raw.getpixel((ix, iy)) != 255:
            continue
        ImageDraw.floodfill(raw, (ix, iy), label)
        frac = raw.histogram()[label] / (w * h)
        if frac < 0.5:
            water_labels.append(label)
        label += 1
    mask = Image.new("L", (w, h), 255)
    rp, mp = raw.load(), mask.load()
    keep = set(water_labels)
    for y in range(h):
        for x in range(w):
            if rp[x, y] in keep:
                mp[x, y] = 128
    draw_mask = ImageDraw.Draw(mask)
    for pts in water_polys:
        draw_mask.polygon([xy(lon, lat) for lon, lat in pts], fill=128)

    im = Image.new("RGB", (w, h), OVERVIEW_LAND)
    pix, mp = im.load(), mask.load()
    for y in range(h):
        for x in range(w):
            if mp[x, y] == 128:
                pix[x, y] = OVERVIEW_WATER
    d = ImageDraw.Draw(im, "RGBA")
    for pts in greens:
        d.polygon([xy(lon, lat) for lon, lat in pts], fill=OVERVIEW_GREEN + (255,))
    for pts in water_polys:
        d.polygon([xy(lon, lat) for lon, lat in pts], fill=OVERVIEW_WATER + (255,))
    for pts in coast:
        d.line([xy(lon, lat) for lon, lat in pts], fill=OVERVIEW_COAST + (180,), width=max(1, int(round(s))))
    roads.sort(key=lambda r: r[0])
    for _, col, width, pts in roads:
        d.line([xy(lon, lat) for lon, lat in pts], fill=col + (255,),
               width=max(1, int(round(width * s))), joint="curve")

    # Visible attribution baked in, like the osm_map*.jpg overlays (ODbL Produced Work).
    try:
        font = ImageFont.load_default(size=max(10, int(round(15 * s))))
    except TypeError:
        font = ImageFont.load_default()
    attr = "© OpenStreetMap contributors"
    box = d.textbbox((0, 0), attr, font=font)
    tw, th = box[2] - box[0], box[3] - box[1]
    pad = round(5 * s)
    ax, ay = w - tw - round(17 * s), h - th - round(14 * s)
    d.rectangle((ax - pad, ay - round(3 * s), ax + tw + pad, ay + th + pad),
                fill=(255, 255, 255, 200))
    d.text((ax, ay - box[1]), attr, font=font, fill=(60, 60, 60))

    out_path = Path(out_dir) / OVERVIEW_NAME
    im.save(out_path, quality=88, optimize=True)
    print(f"Overview: {out_path} ({w}x{h}, {len(roads)} roads, {len(water_polys)} water polys, "
          f"{out_path.stat().st_size} bytes)")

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
        write_overview(args.pbf, out_dir)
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
