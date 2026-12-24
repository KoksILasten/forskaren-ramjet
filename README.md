# Forskaren Ramjet

Real-time GPU 2D lattice-Boltzmann (D2Q9) wind-tunnel study of Stockholm street layouts
(Torsplan/Hagastaden, Norrtull, Kista). Self-contained page: HTML + inline JS, no external
libraries or CDN at runtime. The solver runs on WebGL2 fragment ping-pong passes.

## Run

```bash
python3 -m http.server 8765 --bind 127.0.0.1
```

Open <http://127.0.0.1:8765/> in a WebGL2-capable browser. Keep the `geodata/` folder next to
`index.html`; layouts and satellite overlays are loaded from the local server at runtime.

## Controls

- **Wheel** zooms around the cursor (1×–8×), **right/middle-drag** pans, the corner chip resets.
- **Probe** shows wind speed/heat/height under the cursor; **Draw**/**Erase** edit obstacles.
- **Isolate** restricts the solve to dragged street corridors (2 streets max).
- Pick a layout under *Geodata*; the satellite slider blends the baked Esri mosaic for that window.

## Files

- `index.html` — page, styles, HUD and canvas stage.
- `app.js` — UI, mask loading, overlays, zoom/pan, tracers, controls.
- `solver.js` — WebGL2 LBM D2Q9 solver, heat scalar, view shader.
- `masks.js` — GeoJSON projection and rasterisation, schematic masks, satellites.
- `geodata/` — OSM building footprints (`*.geojson`).
- Optional `geodata/satellite*.jpg` — local-only satellite mosaics for the overlay; not tracked
  in this repo (see below). The app runs without them.

## Data attribution

- Building footprints: © OpenStreetMap contributors, Open Database License (ODbL).
- Satellite imagery (if supplied locally): © Esri, Maxar, Earthstar Geographics. Esri's terms
  prohibit downloading, redistributing or self-hosting its basemap tiles, so no baked Esri
  mosaics are included in this repository.
