# Forskaren Ramjet

Real-time GPU 2D lattice-Boltzmann (D2Q9) wind-tunnel study of Stockholm street layouts
(Torsplan/Hagastaden, Norrtull, Kista). Self-contained page: HTML + inline JS, no external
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

## Files

- `index.html` — page, styles, HUD and canvas stage.
- `app.js` — UI, mask loading, overlays, zoom/pan, tracers, controls.
- `solver.js` — WebGL2 LBM D2Q9 solver, heat scalar, view shader.
- `masks.js` — GeoJSON projection and rasterisation, schematic masks, map-window helpers.
- `geodata/` — OSM building footprints (`*.geojson`) and the baked OSM-data map overlays
  (`osm_map*.jpg`, 2048×1024, one per layout window).
- `geodata/satellite*.jpg` are optional local-only aerial mosaics (ignored by git); the app runs
  without them and the repo ships no third-party aerial imagery.

## Data attribution

- Building footprints and map overlays: © OpenStreetMap contributors, Open Database License
  (ODbL). The `osm_map*.jpg` files are produced from OpenStreetMap data (buildings from the
  bundled GeoJSON, roads/water/land use via the Overpass API) — not tiles from any tile server.
