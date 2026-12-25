# Forskaren Ramjet

Real-time GPU 2D lattice-Boltzmann (D2Q9) wind-tunnel study of Stockholm street layouts
(Torsplan/Hagastaden, Norrtull, Kista) plus a Jönköping layout. Self-contained page: HTML + inline JS, no external
libraries or CDN at runtime. The solver runs on WebGL2 fragment ping-pong passes.

<img width="1659" height="1038" alt="image" src="https://github.com/user-attachments/assets/1fcce9c9-5b84-4db7-8d44-bff04ae5528f" />


## Run

```bash
python3 -m http.server 8765 --bind 127.0.0.1
```

Open <http://127.0.0.1:8765/> in a WebGL2-capable browser. Keep the `geodata/` folder next to
`index.html`; layouts and map overlays are loaded from the local server at runtime.

## Controls

- **Wheel** zooms around the cursor (1×–8×), **right/middle-drag** pans, the corner chip resets.
- **Probe** shows wind speed/heat/height under the cursor; **Draw**/**Erase** edit obstacles.
- **Isolate** restricts the solve to dragged street corridors (2 streets max).
- Pick a layout under *Geodata*; the **Map overlay** slider blends the baked OpenStreetMap-data
  street map for that window (north up, aligned to the mask).
- **City** (under *Geodata*) loads any Stockholm location on demand: click or drag on the
  overview map to place the 3.58 × 1.79 km (2:1) window (or type lat/lon and press *Load area*).
  Only the intersecting `geodata/city/` tiles are fetched, with a small in-memory LRU cache.

## Files

- `index.html` — page, styles, HUD and canvas stage.
- `app.js` — UI, mask loading, overlays, zoom/pan, tracers, controls.
- `solver.js` — WebGL2 LBM D2Q9 solver, heat scalar, view shader.
- `masks.js` — GeoJSON projection and rasterisation, schematic masks, map-window helpers.
- `tools/build_city_tiles.py` — offline tiler for the city-wide on-demand mode (needs
  `python -m pip install osmium` for PBF input, and Pillow to draw the picker's `overview.jpg`).
- `geodata/` — OSM building footprints (`*.geojson`) and the baked OSM-data map overlays
  (`osm_map*.jpg`, 2048×1024, one per layout window).
- `geodata/city/` — generated tile set and `index.json` for city mode (ignored by git; see *City
  tiles* below), plus `overview.jpg` (committed: the picker map and the source for the city-mode
  map overlay). The page shows a toast if tiles are missing and a placeholder if the overview
  image is missing.
- `geodata/satellite*.jpg` are optional local-only aerial mosaics (ignored by git); the app runs
  without them and the repo ships no third-party aerial imagery.

## City tiles

City mode tiles the Greater Stockholm building footprints on a fixed degree grid:
0.04° lon × 0.02° lat, file `tile_<ix>_<iy>.geojson` with `ix = floor(lon / 0.04)`,
`iy = floor(lat / 0.02)`. Each tile is a GeoJSON FeatureCollection of Polygon/MultiPolygon
features carrying `building:levels` and `height` when present. `geodata/city/index.json`:

```json
{ "tileLon": 0.04, "tileLat": 0.02,
  "tiles": [ { "ix": 450, "iy": 2967, "file": "tile_450_2967.geojson",
               "bbox": [18.0, 59.34, 18.04, 59.36], "count": 956 } ] }
```

Regenerate (deterministic and re-runnable; old tiles are replaced):

```bash
python -m pip install osmium
python tools/build_city_tiles.py --pbf sweden-latest.osm.pbf --download
# or from an existing GeoJSON collection:
python tools/build_city_tiles.py --geojson buildings.geojson
```

The script clips to bbox `17.60,59.15,18.35,59.50` (override with `--bbox`), writes to
`geodata/city` (override with `--out`) and prints tile/file/feature counts. The generated tiles
are not committed; `geodata/city/overview.jpg` (2160×2043, picker basemap and overlay source) is.
The GitHub Pages workflow (`.github/workflows/pages.yml`) downloads a Stockholm PBF extract,
runs this script and deploys the generated tiles with the site, so city mode works on the live
page without committing the generated data.
The equivalent osmium CLI shortcut is `osmium tags-filter sweden-latest.osm.pbf
w/building -o buildings.osm.pbf`, then `osmium extract -b 17.6,59.15,18.35,59.5`, then
`osmium export -f geojson`.

## Data attribution

- Building footprints, map overlays and the city picker's `overview.jpg`: © OpenStreetMap
  contributors, Open Database License (ODbL). The `osm_map*.jpg` files and `overview.jpg` are
  produced from OpenStreetMap data (buildings from the bundled GeoJSON, roads/water/land use via
  the Overpass API) — not tiles from any tile server. They are Produced Works under ODbL and may
  be published or shared with the "© OpenStreetMap contributors" attribution kept visible; do not
  redistribute the ignored `satellite*.jpg` Esri mosaics.
