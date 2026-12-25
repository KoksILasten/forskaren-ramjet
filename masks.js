// Obstacle masks for the G.W × G.H lattice.
//
// A mask is { W, H, solid: Uint8Array, height: Uint8Array } where:
//   solid[i]  = 1 for building, 0 for air.
//   height[i] = building height in whole metres (0 in air). The solver derives the roof wind
//               U(h) = U10 * (h/10)^0.25 from it and the view shades taller buildings brighter.
//               OSM masks take it from building:levels (3.2 m per level, clamped 0.2..128 m);
//               masks with no height data (schematic, silhouette) get a flat placeholder.
// All masks share G.W × G.H, and X runs 0..2, Y runs 0..1 (G.H lattice cells tall).

// Lattice resolution: the one knob. 1024 × 512 → 3.5 m per cell on the extended OSM map
// (~7 m at 512 × 256, where buildings looked blocky). Cost is 4× the 512² solver per step.
// `?res=1.5` or `?res=2` in the URL raises it (the Geometry panel's resolution buttons
// reload the page with that parameter): 1.5× = 1536 × 768 (~2.3 m/cell), 2× = 2048 × 1024
// (~1.75 m/cell, 4× the pixels of the default). Everything below reads W/H from G, so the
// rest of the page just follows.
const G = (() => {
  const q = parseFloat(new URLSearchParams(location.search).get('res'));
  const res = (q === 1.5 || q === 2) ? q : 1;
  return { W: Math.round(1024 * res), H: Math.round(512 * res), res };
})();

function smoothstep(a, b, x) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

// ---------------------------------------------------------------------------
// Default layout: Torsplan / Hagastaden "ramjet" pinch, simplified.
//
//   X = 0 → 2 maps across the full width, Y = 0 → 1 maps across the full height (north up).
//
//   top wall  : from (X 0.10, Y 0.90) converges to the throat at (0.62, 0.75),
//               stays at Y 0.75 through the pinch, then diverges to (1.86, 0.87)
//   bottom    : mirror image,  bottom = 1 - top
//   Forskaren : disc, centre (X 0.88, Y 0.50), radius 0.135
//               (= 0.27 of the domain width, about 60 m in the real layout)
//
// The converging walls start with a 0.80-unit corridor and squeeze to 0.50 units at the
// throat, so the flow accelerates by mass conservation (Venturi).
// The smoothstep bands [0.56, 0.68] and [1.08, 1.20] hide grid stair-steps.
// A signed distance function Φ is evaluated per cell centre and then thresholded
// at 2 sub-levels per pixel, which is cheap anti-aliasing for a binary lattice mask.
// ---------------------------------------------------------------------------
function schematicPhi(X, Y) {
  const conv = 0.90 - (0.15 / 0.52) * (X - 0.10);        // (0.10, 0.90) → (0.62, 0.75)
  const throat = 0.75;
  const div = 0.75 + (0.12 / 0.72) * (X - 1.14);         // (1.14, 0.75) → (1.86, 0.87)
  const s1 = smoothstep(0.56, 0.68, X);
  const s2 = smoothstep(1.08, 1.20, X);
  const top = conv + (throat - conv) * s1 + (div - throat) * s2;

  // The blocks are finite: a bypass street runs along each outer edge (10 cells wide), so wind
  // from any angle flows around them instead of hitting a sealed wall.
  // Signed distance to the two blocks: positive in air, negative inside a block.
  const OUT = 0.965;
  const wall = Math.min(
    Math.max(top - Y, Y - OUT),              // top block: inner wall to outer street
    Math.max(Y + top - 1.0, 1 - OUT - Y)     // bottom block: mirror image
  );

  // Forskaren is solid inside the circle, so its fluid-side sdf is -disc.
  const dx = X - 0.88, dy = Y - 0.50;
  const disc = 0.135 - Math.sqrt(dx * dx + dy * dy);

  // Positive = air (inside the channel AND outside the circle), negative = building.
  return Math.min(wall, -disc);
}

function buildSchematicMask() {
  const { W, H } = G;
  const solid = new Uint8Array(W * H);
  const height = new Uint8Array(W * H);
  let fluid = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // Cell centre in domain units. Row 0 is the top (Y = 1) so the picture is north-up.
      const X = (x + 0.5) / W * 2;
      const Y = 1 - (y + 0.5) / H;
      const idx = y * W + x;
      if (schematicPhi(X, Y) < 0) {
        solid[idx] = 1;
        // Placeholder envelope: mid-rise blocks 48 m, Forskaren disc 24 m.
        height[idx] = Math.hypot(X - 0.88, Y - 0.50) < 0.135 ? 24 : 48;
      } else fluid++;
    }
  }
  return { W, H, solid, height, fluidFrac: fluid / (W * H) };
}

// Uniform all-air mask (Clear obstacles).
function buildEmptyMask() {
  const { W, H } = G;
  const solid = new Uint8Array(W * H);
  return { W, H, solid, height: new Uint8Array(W * H), fluidFrac: 1 };
}

// ---------------------------------------------------------------------------
// OSM footprints → mask
// Reads Polygon/MultiPolygon GeoJSON (e.g. geodata/torsplan.geojson from Overpass Turbo),
// projects lon/lat locally to metres, rasterizes each footprint with the height implied by
// building:levels (fallback 4 levels, 3.2 m per level) and samples the G.W × G.H grid.
// Optional win = { lon0, lat0, wm, hm } pins the window (centre lon/lat, metres) instead
// of deriving it from the features' own min/max bbox — used by the on-demand city tiles.
// ---------------------------------------------------------------------------
function buildOsmMask(geojson, win) {
  const feats = (geojson && geojson.features) || [];
  const polys = [];
  let lonMin = Infinity, lonMax = -Infinity, latMin = Infinity, latMax = -Infinity;

  for (const f of feats) {
    const p = f.properties || {};
    const geom = f.geometry || {};
    const coords = [];
    if (geom.type === 'Polygon') coords.push(geom.coordinates);
    else if (geom.type === 'MultiPolygon') coords.push(...geom.coordinates);
    for (const poly of coords) {
      if (!poly || !poly[0] || poly[0].length < 3) continue;
      const ring = poly[0];
      let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
      for (const [lon, lat] of ring) {
        if (lon < lonMin) lonMin = lon; if (lon > lonMax) lonMax = lon;
        if (lat < latMin) latMin = lat; if (lat > latMax) latMax = lat;
      }
      const lv = Number(p['building:levels']);
      const levels = Number.isFinite(lv) && lv > 0 ? Math.min(40, lv) : 4;
      // Store the height in decimetres (0.1 m) so 2 bytes per pixel are plenty.
      const hdm = Math.max(2, Math.min(1280, Math.round(levels * 3.2 * 10)));
      polys.push({ poly, hdm });
    }
  }
  if (!polys.length) throw new Error('No Polygon / MultiPolygon footprints in that GeoJSON');

  const fixed = !!win;
  if (fixed) {
    const ok = [win.lon0, win.lat0, win.wm, win.hm].every((v) => Number.isFinite(v));
    if (!ok || win.wm <= 0 || win.hm <= 0) throw new Error('Invalid GeoJSON window');
  }
  const lat0 = fixed ? win.lat0 : (latMin + latMax) / 2;
  const lon0 = fixed ? win.lon0 : (lonMin + lonMax) / 2;
  const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540; // metres per degree
  const bw = fixed ? win.wm : (lonMax - lonMin) * kx;
  const bh = fixed ? win.hm : (latMax - latMin) * ky;

  // Work on three canvases at 1.25 canvas px per cell (1280 × 640 at the default lattice,
  // 2560 × 1280 at 2× so the finer lattice really gets finer footprint edges): the coverage
  // channel and the two bytes of the packed height bands.
  const CAN_W = Math.max(1280, Math.ceil(G.W * 1.25)), CAN_H = CAN_W / 2;
  const mk = () => { const c = document.createElement('canvas'); c.width = CAN_W; c.height = CAN_H; return c; };
  const cvMask = mk(), cvHi = mk(), cvLo = mk();
  const cM = cvMask.getContext('2d', { willReadFrequently: true });
  const cH = cvHi.getContext('2d', { willReadFrequently: true });
  const cL = cvLo.getContext('2d', { willReadFrequently: true });

  const scale = Math.min(CAN_W / bw, CAN_H / bh); // isotropic, centred: east → right, north → up (canvas y down)
  function trace(ctx, poly) {
    ctx.beginPath();
    for (const ring of poly) {
      ring.forEach(([lon, lat], i) => {
        const px = (lon - lon0) * kx * scale + CAN_W / 2;
        const py = CAN_H / 2 - (lat - lat0) * ky * scale;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      });
      ctx.closePath();
    }
    ctx.fill('evenodd'); // even-odd so inner rings (courtyards) stay air
  }

  for (const { poly, hdm } of polys) {
    cM.fillStyle = '#fff';               trace(cM, poly);
    cH.fillStyle = `rgba(255,255,255,${(hdm >> 8) / 255})`; trace(cH, poly);
    cL.fillStyle = `rgba(255,255,255,${(hdm & 255) / 255})`; trace(cL, poly);
  }
  const pxM = cM.getImageData(0, 0, CAN_W, CAN_H).data;
  const pxH = cH.getImageData(0, 0, CAN_W, CAN_H).data;
  const pxL = cL.getImageData(0, 0, CAN_W, CAN_H).data;

  const { W, H } = G;
  const solid = new Uint8Array(W * H);
  const height = new Uint8Array(W * H);
  let fluid = 0;

  // 2×2 sub-samples per output cell, mapped 1.25 px/cell in both directions (isotropic).
  // Row y = 0 is the top of the lattice = north.
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let cov = 0, hMax = -Infinity;
      const cxp = (x + 0.5) / W * CAN_W, cyp = (y + 0.5) / H * CAN_H;
      for (const oy of [-0.35, 0.35]) {
        for (const ox of [-0.35, 0.35]) {
          const cx = Math.min(CAN_W - 1, Math.max(0, Math.floor(cxp + ox)));
          const cy = Math.min(CAN_H - 1, Math.max(0, Math.floor(cyp + oy)));
          const k = (cy * CAN_W + cx) * 4;
          const a = pxM[k + 3] / 255;
          cov += a;
          if (a > 0.15) {
            // alpha bytes are round(hdm >> 8) and hdm & 255 (stored as alpha/255)
            const h = pxH[k + 3] * 256 + pxL[k + 3];
            hMax = Math.max(hMax, h);
          }
        }
      }
      const idx = y * W + x;
      if (cov / 4 >= 0.45) {
        solid[idx] = 1;
        // Tallest building sample under the cell, in whole metres (hMax is decimetres).
        // A cell that straddles two footprints takes the taller one: that is what the
        // roof-wind entrainment near it feels.
        height[idx] = Math.max(1, Math.round((hMax === -Infinity ? 128 : hMax) / 10));
      } else fluid++;
    }
  }
  // window: geographic extent the canvas covers (metres), lets the app match a geo-referenced
  // base image (geodata/osm_map*.jpg) to this mask. An explicit win is echoed unchanged.
  const windowOut = fixed
    ? { lon0: win.lon0, lat0: win.lat0, wm: win.wm, hm: win.hm }
    : { lon0, lat0, wm: CAN_W / scale, hm: CAN_H / scale };
  return { W, H, solid, height, fluidFrac: fluid / (W * H), source: 'osm',
           window: windowOut };
}

// ---------------------------------------------------------------------------
// Black-and-white silhouette (PNG or SVG) → mask
// The image is drawn into a G.W × G.H canvas; dark pixels become solid.
// Works for alpha-style silhouettes too (transparent background, dark shapes).
// ---------------------------------------------------------------------------
function buildSilhouetteMask(img) {
  const { W, H } = G;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  // Stretch to the whole domain: the dropped picture IS the map.
  ctx.drawImage(img, 0, 0, W, H);
  const px = ctx.getImageData(0, 0, W, H).data;
  const solid = new Uint8Array(W * H);
  const height = new Uint8Array(W * H);
  let fluid = 0;
  for (let i = 0; i < W * H; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    // Perceived luminance → dark (silhouette) is solid. No height data: flat 20 m block.
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (lum < 128) { solid[i] = 1; height[i] = 20; }
    else fluid++;
  }
  return { W, H, solid, height, fluidFrac: fluid / (W * H), source: 'image' };
}

// ---------------------------------------------------------------------------
// Canvas pixel → lattice cell (both directions). Y is flipped: canvas row 0 is Y = 1.
// ---------------------------------------------------------------------------
function maskCellFromCanvasPixel(px, py, cw, ch) {
  return {
    x: Math.min(G.W - 1, Math.max(0, Math.floor(px / cw * G.W))),
    y: Math.min(G.H - 1, Math.max(0, Math.floor(py / ch * G.H))),
  };
}
function maskPixelFromCell(x, y) {
  return { px: (x + 0.5) / G.W, py: (y + 0.5) / G.H };
}
