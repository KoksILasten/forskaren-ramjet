// app.js — HUD wiring, render loop, tracers, probe and drag-and-drop for the wind lab.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);

  function showError(msg) {
    $('errorMsg').textContent = msg;
    $('errorBox').classList.remove('hidden');
  }

  // ---------------------------------------------------------------- solver
  const glCanvas = $('gl'), overlay = $('overlay'), viewport = $('viewport');
  let lbm = null;
  try { lbm = createLbm(glCanvas); } catch (err) { console.error(err); }
  if (!lbm) {
    showError('This browser or GPU does not provide WebGL2 with float render targets (EXT_color_buffer_float).');
    return;
  }

  const W = G.W, H = G.H;            // lattice (see G in masks.js)
  const FW = lbm.FW, FH = lbm.FH;    // velocity field at half lattice resolution, rows bottom-up
  const US = lbm.US, SS = lbm.SS;    // field encodings written by the field shader
  // Lattice steps per animation frame — scales with resolution so the on-screen flow speed
  // matches the 512-wide build (10 → 20 at 1024 → 40 at 2048).
  const SUBSTEPS = 10 * (W / 512);
  const U_PER_MPS = 0.003;           // 10 m/s = 0.03 cells/step; 16 m/s = 0.048, still stable at tau ≥ 0.53
  const D_CELLS = 0.135 * W;         // Forskaren diameter in lattice cells (0.27 domain units)

  const S = { speed: 10, angle: 0, tau: 0.56, mode: 0, tool: 'probe', brush: 28, tracers: true, paused: false, satMix: 0, satMatch: null, layoutBase: 'Schematic ramjet layout' };
  // URL state: resolution buttons reload the page with ?res=… and carry the flow settings,
  // current layout and zoom across that reload.
  const Q = new URLSearchParams(location.search);
  const qNum = (k, d, lo, hi) => {
    const v = parseFloat(Q.get(k));
    return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
  };
  S.speed = qNum('speed', S.speed, 2, 16);
  S.angle = qNum('angle', S.angle, 0, 360);
  S.tau = qNum('tau', S.tau, 0.53, 0.75);
  S.satMix = qNum('sat', 0, 0, 100) / 100;
  S.tracers = Q.get('tracers') !== '0';
  S.mode = Math.round(qNum('mode', 0, 0, 3));
  const fieldData = new Uint8Array(FW * FH * 4);

  const el = {
    ratio: $('ratioVal'), peak: $('peakMps'), re: $('reVal'), fps: $('fpsVal'),
    pause: $('pauseBtn'), pauseIcon: $('pauseIcon'), tip: $('probeTip'),
    dropMask: $('dropMask'), toast: $('toast'), layout: $('layoutLabel'),
    legendTitle: $('legendTitle'), legendNote: $('legendNote'),
    legendBar: $('legendBar'), legendLabels: $('legendLabels'),
    speed: $('speed'), speedVal: $('speedVal'), angle: $('angle'), angleVal: $('angleVal'),
    angleArrow: $('angleArrow'), angleHint: $('angleHint'), visc: $('visc'), tauVal: $('tauVal'),
    modeSeg: $('modeSeg'), modeTag: $('modeTag'), tracers: $('tracers'), fluidTag: $('fluidTag'),
    toolSeg: $('toolSeg'), brush: $('brush'), brushVal: $('brushVal'), toolHint: $('toolHint'),
    reset: $('resetBtn'), clear: $('clearBtn'), geoFiles: $('geoFiles'),
    resSeg: $('resSeg'), resVal: $('resVal'), resDims: $('resDims'),
    cityLat: $('cityLat'), cityLon: $('cityLon'), cityLoad: $('cityLoad'),
    cityMap: $('cityMap'), cityMapWin: $('cityMapWin'), cityMapImg: $('cityMapImg'),
    isoRow: $('isoRow'), isoClear: $('isoClear'), wallKey: $('wallKey'),
    brandSub: $('brandSub'), scenePlace: $('scenePlace'),
    zoomStage: $('zoomStage'), zoomChip: $('zoomChip'),
    sat: $('satMix'), satPct: $('satPct'), metaRes: $('metaRes'), metaSub: $('metaSub'),
  };

  // ------------------------------------------------------------------ modes
  const MODES = [
    {
      name: 'SPEED', title: 'SPEED · u / inlet', note: 'bright = accelerated gap flow',
      grad: 'linear-gradient(90deg,#0a1d33 0%,#15557a 25%,#2fb6a8 50%,#ffd166 75%,#ff5a3c 100%)',
      labels: ['0×', '0.75×', '1.5×', '2.25×', '3×+'],
    },
    {
      name: 'VORTICITY', title: 'CURL / VORTICITY · ω', note: 'warm = counter-clockwise spin · cool = clockwise',
      grad: 'linear-gradient(90deg,#2748ff 0%,#4f9dff 25%,#0b1622 50%,#ff9a4d 75%,#ff3b2f 100%)',
      labels: ['−0.5U', '', '0', '', '+0.5U'],
    },
    {
      name: 'PRESSURE', title: 'PRESSURE · ρ − 1', note: 'warm = high pressure at the windward face · cool = suction',
      grad: 'linear-gradient(90deg,#0a5f8a 0%,#2fa3b8 25%,#0b1620 50%,#ffb35c 75%,#ff4d2e 100%)',
      labels: ['suction', '', 'neutral', '', 'stagnation'],
    },
    {
      name: 'HEAT', title: 'HEAT · T (building exhaust)', note: 'bright = warm air carried downwind from the buildings',
      grad: 'linear-gradient(90deg,#05050a 0%,#3d0d47 25%,#b3241c 50%,#ff9a1f 75%,#fff3c4 100%)',
      labels: ['cold', '', '', '', 'hot'],
    },
  ];

  // ------------------------------------------------------------ flow params
  function inletVec() {
    const a = S.angle * Math.PI / 180;
    let cx = Math.cos(a), cy = Math.sin(a);
    if (Math.abs(cx) < 1e-6) cx = 0;    // snap so 90°/270° don't inject through a parallel edge
    if (Math.abs(cy) < 1e-6) cy = 0;
    const u = S.speed * U_PER_MPS;
    return [cx * u, cy * u];
  }
  function applyParams(reset) {
    const [ux, uy] = inletVec();
    lbm.setParams(ux, uy, S.tau);
    if (reset) lbm.resetFlow();
  }
  function angleHintText(a) {
    const ax = Math.cos(a * Math.PI / 180), ay = Math.sin(a * Math.PI / 180);
    if (Math.abs(ay) < 0.15) return ax > 0
      ? 'Head-on inflow from the west into the converging corridor.'
      : 'Reversed head-on inflow from the east.';
    if (Math.abs(ax) < 0.15) return 'Cross-corridor wind: it spills around the blocks via the outer bypass streets.';
    const from = ax > 0 ? (ay > 0 ? 'south-west' : 'north-west') : (ay > 0 ? 'south-east' : 'north-east');
    return `Oblique inflow from the ${from} — the jet deflects across the corridor.`;
  }

  // ------------------------------------------------------------------- mask
  let mask = buildSchematicMask();
  let maskDirty = false;
  let layoutMeta = { kind: 'schematic' };   // what to reload when resolution changes
  // Isolation bookkeeping (see the street-isolation block below): the untouched layout is
  // kept so corridors can be added or removed without losing buildings or brushed edits.
  mask.corridors = [];
  mask.baseSolid = mask.solid.slice();
  mask.baseHeight = mask.height.slice();
  mask.baseFluidFrac = mask.fluidFrac;

  function updateSolidTag() {
    el.fluidTag.textContent = `SOLID ${Math.round((1 - mask.fluidFrac) * 100)}%`;
  }
  function useMask(m, label, placeName, src) {
    layoutMeta = src || { kind: 'schematic' };
    mask = m;
    mask.corridors = [];
    mask.baseSolid = m.solid.slice();
    mask.baseHeight = m.height.slice();
    mask.baseFluidFrac = m.fluidFrac;
    if (label) S.layoutBase = label;
    // Place names in the header follow the loaded file; torsplan keeps its study title,
    // every other file (Kista, Norrtull, ex) uses the file name. Other sources reset to Torsplan.
    const placeFile = label && label.startsWith('OSM footprints · ') ? label.slice(17) : null;
    const isJonkoping = placeFile && /^jonkoping\.geojson$/i.test(placeFile);
    const place = placeFile && placeFile !== 'torsplan.geojson'
      ? (isJonkoping ? 'Jönköping' : placeFile.replace(/\.geojson$/i, '')) : 'Hagastaden · Torsplan';
    const placeOut = placeName || (place + ' wind-tunnel study');
    el.brandSub.textContent = placeOut;
    el.scenePlace.textContent = placeName
      ? placeName.replace(/ wind-tunnel study$/i, '')
      : (isJonkoping ? 'JÖNKÖPING' : place.toUpperCase() + ' · STOCKHOLM');
    resetZoom();
    applyPendingZoom();
    maskDirty = true;
    S.satMatch = satMatch(m);
    refreshIsolationUI();
    updateSolidTag();
    // The imagery is geo-registered per window (see SAT_IMAGES), so the overlay is hidden and
    // its slider reset whenever a layout without a matching mosaic becomes active; with a
    // match, the right image is (re)loaded while the slider value is kept.
    if (!S.satMatch && S.satMix > 0) {
      S.satMix = 0;
      el.sat.value = 0;
      el.satPct.textContent = '0';
      rangeFill(el.sat);
    }
    if (S.satMatch && S.satMix > 0) ensureSatellite(S.satMatch);
  }

  // Brush: paint or erase a disc of buildings. Coordinates are mask cells (row 0 = north),
  // the same indexing as mask.solid and the native lattice.
  function paintCell(cx, cy, on) {
    const r = S.brush;
    const x0 = Math.max(0, cx - r), x1 = Math.min(W - 1, cx + r);
    const y0 = Math.max(0, cy - r), y1 = Math.min(H - 1, cy + r);
    const val = on ? 1 : 0;
    let changed = false;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx, dy = y - cy;
        if (dx * dx + dy * dy > r * r) continue;
        const i = y * W + x;
        if (mask.solid[i] !== val) {
          mask.solid[i] = val;
          mask.height[i] = on ? 20 : 0;      // brushed blocks get a flat 20 m placeholder
          mask.baseSolid[i] = val;           // edits are part of the layout and survive isolation rebuilds
          mask.baseHeight[i] = on ? 20 : 0;
          mask.fluidFrac += (on ? -1 : 1) / (W * H);
          changed = true;
        }
      }
    }
    if (changed) {
      if (mask.corridors && mask.corridors.length) rebuildIsolation();
      else maskDirty = true;
      updateSolidTag();
    }
  }

  // ---------------------------------------------------------------- street isolation
  // "Isolate" mode: only the streets you select keep moving air. Dragging a box over a street
  // keeps all air that lies inside the box and extends it along the current wind direction
  // to the inlet and outlet edges, so the corridor behaves like a wind tunnel with walls on
  // both sides. Every other cell that was open air in the base layout is blanked into a
  // barrier: solid in the LBM mask (bounces the flow, see solver.js `solid()`) but 0 m tall
  // so the view shader draws it as a neutral hatch and `hotSolid()` never treats it as a
  // heat source. Base buildings (and anything brushed later) stay as they are.
  // Corridor geometry is frozen at creation: the band axis is the wind angle at drag time,
  // in mask-cell coordinates (x right/east, y down/south).

  // Wind direction in mask-cell coordinates for the HUD angle (HUD 0° = +x/east).
  function windDirMask() {
    const a = S.angle * Math.PI / 180;
    return { dx: Math.cos(a), dy: -Math.sin(a) };
  }

  // Range of the cross-wind coordinate s = -dy*x + dx*y over a cell box [x0..x1]×[y0..y1].
  function bandRange(x0, y0, x1, y1, dx, dy) {
    let s0 = Infinity, s1 = -Infinity;
    for (const [cx, cy] of [[x0, y0], [x1 + 1, y0], [x0, y1 + 1], [x1 + 1, y1 + 1]]) {
      const s = -dy * cx + dx * cy;
      if (s < s0) s0 = s;
      if (s > s1) s1 = s;
    }
    return [s0, s1];
  }

  // Clip the domain rectangle [0,W]×[0,H] to the band s0 ≤ -dy*x + dx*y ≤ s1 (Sutherland–Hodgman).
  function clipBandPoly(dx, dy, s0, s1) {
    const s = (p) => -dy * p.x + dx * p.y;
    const clip = (poly, val, ge) => {
      const out = [];
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        const sa = s(a) - val, sb = s(b) - val;
        const ia = ge ? sa >= 0 : sa <= 0, ib = ge ? sb >= 0 : sb <= 0;
        if (ia) out.push(a);
        if (ia !== ib) {
          const t = sa / (sa - sb);
          out.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
        }
      }
      return out;
    };
    let poly = [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }];
    poly = clip(poly, s0, true);
    poly = clip(poly, s1, false);
    return poly;
  }

  // Recompute the mask from the untouched base layout plus the corridor list.
  //   base building          -> solid, keeps its height (still a heat source)
  //   base open air           -> air if its centre lies in ANY corridor band, else barrier
  //   barrier (blank outside) -> solid, height 0: bounces flow, hatched in the view, no heat
  // This is the step that actually "isolates the wind": everything outside the selected
  // streets is walled off, so air can no longer sneak through missing buildings or the park.
  function rebuildIsolation() {
    const cs = mask.corridors;
    let fluid = 0;
    for (let y = 0; y < H; y++) {
      const yc = y + 0.5;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (mask.baseSolid[i]) {
          mask.solid[i] = 1;
          mask.height[i] = mask.baseHeight[i];
          continue;
        }
        let keep = cs.length === 0;
        if (!keep) {
          const xc = x + 0.5;
          for (const c of cs) {
            const s = -c.dy * xc + c.dx * yc;
            if (s >= c.s0 && s <= c.s1) { keep = true; break; }
          }
        }
        if (keep) {
          mask.solid[i] = 0;
          mask.height[i] = 0;
          fluid++;
        } else {
          mask.solid[i] = 1;
          mask.height[i] = 0;
        }
      }
    }
    mask.fluidFrac = fluid / (W * H);
    maskDirty = true;
  }

  // A corridor is stored as the street box the user dragged. Its band axis follows the current
  // wind angle, so turning the wind re-aims the wind tunnel through the same street.
  function aimCorridor(c) {
    const w = windDirMask();
    const [s0, s1] = bandRange(c.box.x0, c.box.y0, c.box.x1, c.box.y1, w.dx, w.dy);
    c.dx = w.dx; c.dy = w.dy; c.s0 = s0; c.s1 = s1;
  }

  function reaimCorridors() {
    if (!mask.corridors || !mask.corridors.length) return;
    mask.corridors.forEach(aimCorridor);
    rebuildIsolation();
    updateSolidTag();
  }

  function finalizeCorridor(box) {
    const x0 = Math.min(box.x0, box.x1), x1 = Math.max(box.x0, box.x1);
    const y0 = Math.min(box.y0, box.y1), y1 = Math.max(box.y0, box.y1);
    const w = windDirMask();
    const [s0, s1] = bandRange(x0, y0, x1, y1, w.dx, w.dy);
    if (s1 - s0 < 6) { toast('Drag a box across the street — at least 6 cells wide', true); return; }
    const c = { box: { x0, y0, x1, y1 }, label: 'STREET ' + (mask.corridors.length + 1),
                bx: (x0 + x1 + 1) / 2, by: (y0 + y1 + 1) / 2 };
    aimCorridor(c);
    mask.corridors.push(c);
    rebuildIsolation();
    updateSolidTag();
    refreshIsolationUI();
    toast(`${c.label} isolated — wind solved only inside the corridors · drag again for a second street`);
  }

  function clearIsolation() {
    if (!mask.corridors || !mask.corridors.length) return;
    mask.corridors.length = 0;
    rebuildIsolation();
    updateSolidTag();
    refreshIsolationUI();
    toast('Isolated streets cleared — full layout back');
  }

  function refreshIsolationUI() {
    const n = mask.corridors ? mask.corridors.length : 0;
    el.layout.textContent = S.layoutBase + (n ? ` · ${n} isolated street${n > 1 ? 's' : ''}` : '');
    el.isoRow.hidden = n === 0;
    el.wallKey.hidden = n === 0;
  }

  // ------------------------------------------------------------------ toast
  let toastTimer = 0;
  function toast(msg, error) {
    el.toast.textContent = msg;
    el.toast.className = 'toast show' + (error ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.className = 'toast'; }, 3400);
  }

  // ------------------------------------------------------ field sampling (JS)
  // Bilinear sample of the readback field at normalised canvas position (u right, v down).
  // Field rows are bottom-up (row 0 = south), so canvas v flips into the row index.
  function fieldAt(u, v) {
    const fx = Math.min(FW - 1.001, Math.max(0, u * FW - 0.5));
    const fy = Math.min(FH - 1.001, Math.max(0, (1 - v) * FH - 0.5));
    const x0 = fx | 0, y0 = fy | 0, x1 = x0 + 1, y1 = y0 + 1;
    const tx = fx - x0, ty = fy - y0;
    const d = fieldData;
    const i00 = (y0 * FW + x0) * 4, i10 = (y0 * FW + x1) * 4;
    const i01 = (y1 * FW + x0) * 4, i11 = (y1 * FW + x1) * 4;
    const lerp = (a, b, t) => a + (b - a) * t;
    const ch = (k) => lerp(lerp(d[i00 + k], d[i10 + k], tx), lerp(d[i01 + k], d[i11 + k], tx), ty);
    return {
      ux: (ch(0) / 255 - 0.5) * 2 * US,
      uy: (ch(1) / 255 - 0.5) * 2 * US,
      speed: ch(2) / 255 * SS,
    };
  }
  function isSolidUV(u, v) {
    const mx = Math.min(W - 1, Math.floor(u * W));
    const my = Math.min(H - 1, Math.floor(v * H));
    return mask.solid[my * W + mx] === 1;
  }

  // ---------------------------------------------------------------- tracers
  const N_TRACERS = 700 * (W / 512) * (W / 512);
  const TRACER_COLORS = ['#2c5f86', '#2782a0', '#2aa7a4', '#3fd0b6', '#7ff0c8', '#ffd166', '#ffa24d', '#ff5a3c'];
  const tracers = Array.from({ length: N_TRACERS }, () => ({ x: -1, y: -1, tx: 0, ty: 0, age: 0, life: 0, spd: 0 }));

  function respawn(p) {
    const [ux, uy] = inletVec();
    const ax = Math.abs(ux), ay = Math.abs(uy);
    for (let tries = 0; tries < 6; tries++) {
      let u, v;
      if (Math.random() * (ax + ay) < ax) {            // enter from the windward x edge
        u = ux > 0 ? 0.5 / W : 1 - 0.5 / W;
        v = Math.random();
      } else {                                         // enter from the windward y edge
        v = uy > 0 ? 1 - 0.5 / H : 0.5 / H;
        u = Math.random();
      }
      if (!isSolidUV(u, v)) {
        p.x = u * W; p.y = (1 - v) * H;
        p.tx = p.x; p.ty = p.y; p.age = 0;
        p.life = 220 + Math.random() * 620;
        return;
      }
    }
    p.x = -1; p.y = -1;                                // walled corner: retry next frame
  }

  function advectTracers() {
    const [ux, uy] = inletVec();
    const uin = Math.hypot(ux, uy) || 1e-9;
    for (const p of tracers) {
      if (p.x < 0) { respawn(p); continue; }
      const f = fieldAt(p.x / W, 1 - p.y / H);
      p.spd = f.speed;
      p.age++;
      const nx = p.x + f.ux * SUBSTEPS, ny = p.y + f.uy * SUBSTEPS;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) { respawn(p); continue; }
      const mx = nx | 0, my = H - 1 - (ny | 0);
      if (mask.solid[my * W + mx]) { respawn(p); continue; }
      if (p.age > p.life || f.speed < uin * 0.03) { respawn(p); continue; }
      p.x = nx; p.y = ny;
    }
  }

  // --------------------------------------------------------------- overlay 2D
  const ov = overlay.getContext('2d');
  let hover = null, pin = null, dragging = false, lastCell = null, isoDrag = null;
  let peakPos = null;
  let viewW = 1, viewH = 1;          // viewport CSS size cached for the zoom camera

  function fitOverlay() {
    // Overlay backing store follows the on-screen (zoomed) size so corridor outlines
    // and labels stay sharp when zoomed in; capped to keep memory and draw cost sane.
    // Uses viewport × zoom (not the transformed rect, which can lag a style change).
    const vr = viewport.getBoundingClientRect();
    viewW = vr.width; viewH = vr.height;
    const w = vr.width * Z.s, h = vr.height * Z.s;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cap = 4096 / Math.max(1, w);
    const f = Math.min(dpr, cap);
    overlay.width = Math.max(1, Math.round(w * f));
    overlay.height = Math.max(1, Math.round(h * f));
  }

  // -------------------------------------------------------------- view zoom
  // Wheel zooms around the cursor, right/middle-drag pans, chip resets.
  // Only the overlay canvas lives in #zoomStage and scales with the transform; the GPU
  // view stays at lattice size and samples the zoomed sub-rectangle (uViewS/uViewO), so
  // zooming shows native cell detail instead of upscaling the whole lattice. The
  // overlay's getBoundingClientRect() keeps pointerUV() / cellAtUV() exact.
  const ZMIN = 1, ZMAX = 8;
  const Z = { s: 1, x: 0, y: 0 };
  let panDrag = null;

  function clampZoom() {
    const vr = viewport.getBoundingClientRect();
    Z.x = Math.min(0, Math.max(vr.width - vr.width * Z.s, Z.x));
    Z.y = Math.min(0, Math.max(vr.height - vr.height * Z.s, Z.y));
  }
  function applyZoom(relayout = true) {
    clampZoom();
    el.zoomStage.style.transform = `translate(${Z.x}px, ${Z.y}px) scale(${Z.s})`;
    el.zoomChip.textContent = Z.s.toFixed(1) + '×';
    el.zoomChip.dataset.zoomed = Z.s > 1.001 ? '1' : '0';
    if (relayout) fitOverlay();
  }
  function resetZoom() { Z.s = 1; Z.x = 0; Z.y = 0; applyZoom(); }
  // Zoom carried across a resolution reload (zs scale + zu/zv centre fraction).
  let pendingZoom = null;
  {
    const zs = parseFloat(Q.get('zs')), zu = parseFloat(Q.get('zu')), zv = parseFloat(Q.get('zv'));
    if (Number.isFinite(zs) && Number.isFinite(zu) && Number.isFinite(zv)) {
      pendingZoom = {
        s: Math.min(ZMAX, Math.max(ZMIN, zs)),
        u: Math.min(1, Math.max(0, zu)),
        v: Math.min(1, Math.max(0, zv)),
      };
    }
  }
  function applyPendingZoom() {
    if (!pendingZoom) return;
    const { s, u, v } = pendingZoom;
    pendingZoom = null;
    const vr = viewport.getBoundingClientRect();
    if (!vr.width || !vr.height) return;
    Z.s = s;
    Z.x = vr.width / 2 - u * vr.width * s;
    Z.y = vr.height / 2 - v * vr.height * s;
    applyZoom();
  }

  viewport.addEventListener('wheel', (e) => {
    e.preventDefault();
    const vr = viewport.getBoundingClientRect();
    const cx = e.clientX - vr.left, cy = e.clientY - vr.top;
    const ns = Math.min(ZMAX, Math.max(ZMIN, Z.s * Math.exp(-e.deltaY * 0.0015)));
    if (Math.abs(ns - Z.s) < 1e-4) return;
    // Keep the point under the cursor fixed while scaling.
    Z.x = cx - (cx - Z.x) * ns / Z.s;
    Z.y = cy - (cy - Z.y) * ns / Z.s;
    Z.s = ns;
    applyZoom();
  }, { passive: false });
  viewport.addEventListener('contextmenu', (e) => e.preventDefault());
  el.zoomChip.addEventListener('click', resetZoom);
  window.addEventListener('resize', () => applyZoom());

  function drawTracers() {
    const ow = overlay.width, oh = overlay.height;
    const [ux, uy] = inletVec();
    const uin = Math.hypot(ux, uy) || 1e-9;
    const paths = TRACER_COLORS.map(() => new Path2D());
    for (const p of tracers) {
      if (p.x < 0) continue;
      p.tx += (p.x - p.tx) * 0.35;
      p.ty += (p.y - p.ty) * 0.35;
      const bin = Math.min(7, Math.max(0, Math.floor((p.spd / uin) / 0.45)));
      paths[bin].moveTo(p.tx / W * ow, (1 - p.ty / H) * oh);
      paths[bin].lineTo(p.x / W * ow, (1 - p.y / H) * oh);
    }
    ov.lineWidth = Math.max(1, ow / 880);
    ov.lineCap = 'round';
    TRACER_COLORS.forEach((c, i) => {
      ov.strokeStyle = c;
      ov.globalAlpha = 0.72;
      ov.stroke(paths[i]);
    });
    ov.globalAlpha = 1;
  }

  function drawOverlay() {
    const ow = overlay.width, oh = overlay.height;
    ov.clearRect(0, 0, ow, oh);
    if (S.tracers) drawTracers();
    if (hover && (S.tool === 'draw' || S.tool === 'erase')) {
      ov.beginPath();
      ov.arc(hover.u * ow, hover.v * oh, S.brush * ow / W, 0, Math.PI * 2);
      ov.strokeStyle = S.tool === 'draw' ? 'rgba(69,224,200,.85)' : 'rgba(255,179,92,.9)';
      ov.setLineDash([6, 5]);
      ov.lineWidth = Math.max(1.2, ow / 900);
      ov.stroke();
      ov.setLineDash([]);
    }
    // Isolated streets: outline the corridor band (where air is solved) and tag each one, so
    // the picture explains itself without the legend: outlined = modelled air, hatched = excluded.
    if (mask.corridors && mask.corridors.length) {
      const lw = Math.max(1.5, ow / 720);
      for (const c of mask.corridors) {
        const poly = clipBandPoly(c.dx, c.dy, c.s0, c.s1);
        if (poly.length >= 3) {
          ov.beginPath();
          poly.forEach((p, k) => {
            const x = p.x / W * ow, y = p.y / H * oh;
            if (k) ov.lineTo(x, y); else ov.moveTo(x, y);
          });
          ov.closePath();
          ov.fillStyle = 'rgba(138,180,255,.06)';
          ov.fill();
          ov.strokeStyle = 'rgba(170,205,255,.95)';
          ov.lineWidth = lw;
          ov.stroke();
        }
        // Label pill anchored on the centre of the box that defined the corridor.
        const fs = Math.max(10, Math.round(ow / 92));
        ov.font = `600 ${fs}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
        const tw = ov.measureText(c.label).width, padX = fs * 0.55, hh = fs * 1.65;
        const lx = Math.max(4, Math.min(ow - tw - 2 * padX - 4, c.bx / W * ow - tw / 2 - padX));
        const ly = Math.max(4, Math.min(oh - hh - 4, c.by / H * oh - hh / 2));
        ov.beginPath();
        if (ov.roundRect) ov.roundRect(lx, ly, tw + 2 * padX, hh, hh * 0.28);
        else ov.rect(lx, ly, tw + 2 * padX, hh);
        ov.fillStyle = 'rgba(5,12,20,.82)';
        ov.fill();
        ov.strokeStyle = 'rgba(170,205,255,.55)';
        ov.lineWidth = Math.max(1, lw * 0.7);
        ov.stroke();
        ov.fillStyle = '#dbe9ff';
        ov.textBaseline = 'middle';
        ov.fillText(c.label, lx + padX, ly + hh / 2 + 0.5);
      }
    }
    // Live preview while dragging a street box: dashed box + the band it will keep.
    if (isoDrag) {
      const x0 = Math.min(isoDrag.x0, isoDrag.x1), x1 = Math.max(isoDrag.x0, isoDrag.x1);
      const y0 = Math.min(isoDrag.y0, isoDrag.y1), y1 = Math.max(isoDrag.y0, isoDrag.y1);
      const w = windDirMask();
      const [s0, s1] = bandRange(x0, y0, x1, y1, w.dx, w.dy);
      const poly = clipBandPoly(w.dx, w.dy, s0, s1);
      if (poly.length >= 3) {
        ov.beginPath();
        poly.forEach((p, k) => {
          const x = p.x / W * ow, y = p.y / H * oh;
          if (k) ov.lineTo(x, y); else ov.moveTo(x, y);
        });
        ov.closePath();
        ov.fillStyle = 'rgba(138,180,255,.10)';
        ov.fill();
        ov.setLineDash([Math.max(5, ow / 160), Math.max(4, ow / 220)]);
        ov.strokeStyle = 'rgba(180,212,255,.85)';
        ov.lineWidth = Math.max(1.3, ow / 820);
        ov.stroke();
        ov.setLineDash([]);
      }
      ov.strokeStyle = 'rgba(255,255,255,.75)';
      ov.lineWidth = Math.max(1, ow / 950);
      ov.setLineDash([4, 4]);
      ov.strokeRect(x0 / W * ow, y0 / H * oh, (x1 + 1 - x0) / W * ow, (y1 + 1 - y0) / H * oh);
      ov.setLineDash([]);
    }
    if (peakPos) {
      const x = peakPos.u * ow, y = peakPos.v * oh;
      const r = Math.max(8, ow / 95), lw = Math.max(1.5, ow / 750);
      ov.strokeStyle = '#ffb35c';
      ov.lineWidth = lw;
      ov.beginPath(); ov.arc(x, y, r, 0, Math.PI * 2); ov.stroke();
      ov.beginPath();
      ov.moveTo(x - r * 1.7, y); ov.lineTo(x - r * 0.55, y);
      ov.moveTo(x + r * 0.55, y); ov.lineTo(x + r * 1.7, y);
      ov.moveTo(x, y - r * 1.7); ov.lineTo(x, y - r * 0.55);
      ov.moveTo(x, y + r * 0.55); ov.lineTo(x, y + r * 1.7);
      ov.stroke();
      ov.fillStyle = '#ffb35c';
      ov.beginPath(); ov.arc(x, y, Math.max(1.5, r * 0.18), 0, Math.PI * 2); ov.fill();
      const fs = Math.max(10, Math.round(ow / 92));
      ov.font = `600 ${fs}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      const label = `PEAK ${peakPos.ratio.toFixed(2)}×`;
      const tw = ov.measureText(label).width, padX = fs * 0.55, hh = fs * 1.65;
      let lx = x + r * 2.1, ly = y - hh * 1.15;
      if (lx + tw + 2 * padX > ow - 4) lx = x - r * 2.1 - tw - 2 * padX;
      lx = Math.max(4, Math.min(ow - tw - 2 * padX - 4, lx));
      ly = Math.max(4, Math.min(oh - hh - 4, ly));
      ov.beginPath();
      if (ov.roundRect) ov.roundRect(lx, ly, tw + 2 * padX, hh, hh * 0.28);
      else ov.rect(lx, ly, tw + 2 * padX, hh);
      ov.fillStyle = 'rgba(5,12,20,.82)';
      ov.fill();
      ov.strokeStyle = 'rgba(255,179,92,.6)';
      ov.lineWidth = Math.max(1, lw * 0.7);
      ov.stroke();
      ov.fillStyle = '#ffd7a6';
      ov.textBaseline = 'middle';
      ov.fillText(label, lx + padX, ly + hh / 2 + 0.5);
    }
    if (pin) {
      const x = pin.u * ow, y = pin.v * oh, r = Math.max(7, ow / 110);
      ov.strokeStyle = '#45e0c8';
      ov.lineWidth = Math.max(1.4, ow / 800);
      ov.beginPath(); ov.arc(x, y, r, 0, Math.PI * 2); ov.stroke();
      ov.beginPath();
      ov.moveTo(x - r * 1.6, y); ov.lineTo(x - r * 0.5, y);
      ov.moveTo(x + r * 0.5, y); ov.lineTo(x + r * 1.6, y);
      ov.moveTo(x, y - r * 1.6); ov.lineTo(x, y - r * 0.5);
      ov.moveTo(x, y + r * 0.5); ov.lineTo(x, y + r * 1.6);
      ov.stroke();
    }
  }

  // ------------------------------------------------------------------ probe tip
  function updateTip() {
    const pt = S.tool === 'probe' ? (hover || pin) : null;
    if (!pt) { el.tip.classList.remove('show'); return; }
    const r = viewport.getBoundingClientRect();
    const or = overlay.getBoundingClientRect();
    const uin = S.speed * U_PER_MPS;
    el.tip.classList.add('show');
    el.tip.classList.toggle('solid', isSolidUV(pt.u, pt.v));
    if (isSolidUV(pt.u, pt.v)) {
      // Solid is either a building (height > 0) or a blank barrier from isolated-street mode.
      const cx = Math.min(W - 1, Math.floor(pt.u * W)), cy = Math.min(H - 1, Math.floor(pt.v * H));
      const bh = mask.height[cy * W + cx];
      if (bh > 0) {
        el.tip.innerHTML = `<span class="tip-label">Probe</span><div class="tip-main"><b>BUILDING</b><span class="tip-sub">${bh} m</span></div>`;
      } else {
        el.tip.innerHTML = '<span class="tip-label">Probe · isolated-street mode</span><div class="tip-main"><b>EXCLUDED</b></div>';
      }
    } else {
      const f = fieldAt(pt.u, pt.v);
      const ratio = uin > 1e-9 ? f.speed / uin : 0;
      const mps = f.speed / U_PER_MPS;
      el.tip.innerHTML = `<span class="tip-label">Probe · wind speedup</span>` +
        `<div class="tip-main"><b>${ratio.toFixed(2)}×</b><span class="tip-sub">${mps.toFixed(1)} m/s</span></div>`;
    }
    const sx = (or.left - r.left) + pt.u * or.width, sy = (or.top - r.top) + pt.v * or.height;
    let px = sx + 16, py = sy + 16;
    if (px > r.width - 190) px = sx - 190;
    if (py > r.height - 70) py = sy - 70;
    el.tip.style.left = Math.max(6, px) + 'px';
    el.tip.style.top = Math.max(6, py) + 'px';
  }

  function pointerUV(e) {
    const r = overlay.getBoundingClientRect();
    return {
      u: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      v: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    };
  }

  // UV → mask cell (clamped), row 0 = north — same indexing as mask.solid.
  function cellAtUV(p) {
    return { x: Math.min(W - 1, Math.floor(p.u * W)), y: Math.min(H - 1, Math.floor(p.v * H)) };
  }

  function strokeTo(p) {
    const on = S.tool === 'draw';
    const cell = { x: Math.min(W - 1, Math.floor(p.u * W)), y: Math.min(H - 1, Math.floor(p.v * H)) };
    if (lastCell) {
      const dx = cell.x - lastCell.x, dy = cell.y - lastCell.y;
      const n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / Math.max(1, S.brush * 0.5)));
      for (let k = 1; k <= n; k++) {
        paintCell(Math.round(lastCell.x + dx * k / n), Math.round(lastCell.y + dy * k / n), on);
      }
    } else {
      paintCell(cell.x, cell.y, on);
    }
    lastCell = cell;
  }

  overlay.addEventListener('pointerdown', (e) => {
    if (e.button === 1 || e.button === 2) {
      if (Z.s <= 1) return;
      try { overlay.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointers */ }
      panDrag = { cx: e.clientX, cy: e.clientY, x: Z.x, y: Z.y };
      e.preventDefault();
      return;
    }
    if (e.button !== 0) return;
    try { overlay.setPointerCapture(e.pointerId); } catch (err) { /* synthetic pointers */ }
    const p = pointerUV(e);
    hover = p;
    if (S.tool === 'probe') {
      if (pin && Math.hypot((pin.u - p.u) * W, (pin.v - p.v) * H) < 3) pin = null;   // toggle off
      else pin = { u: p.u, v: p.v };
      updateTip();
      return;
    }
    if (S.tool === 'isolate') {
      const c = cellAtUV(p);
      isoDrag = { x0: c.x, y0: c.y, x1: c.x, y1: c.y };
      return;
    }
    dragging = true;
    lastCell = null;
    strokeTo(p);
  });
  overlay.addEventListener('pointermove', (e) => {
    if (panDrag) {
      Z.x = panDrag.x + (e.clientX - panDrag.cx);
      Z.y = panDrag.y + (e.clientY - panDrag.cy);
      applyZoom(false);
      return;
    }
    hover = pointerUV(e);
    if (S.tool === 'probe') { updateTip(); return; }
    if (S.tool === 'isolate') {
      if (isoDrag) { const c = cellAtUV(hover); isoDrag.x1 = c.x; isoDrag.y1 = c.y; }
      return;
    }
    if (dragging) strokeTo(hover);
  });
  overlay.addEventListener('pointerup', () => {
    if (panDrag) { panDrag = null; return; }
    if (isoDrag) { const b = isoDrag; isoDrag = null; finalizeCorridor(b); return; }
    dragging = false; lastCell = null;
  });
  overlay.addEventListener('pointercancel', () => { panDrag = null; isoDrag = null; dragging = false; lastCell = null; });
  overlay.addEventListener('pointerleave', () => { hover = null; updateTip(); });

  // -------------------------------------------------------------- readouts
  function updateReadouts() {
    const [ux, uy] = inletVec();
    const uin = Math.hypot(ux, uy) || 1e-9;
    let maxB = 0, maxI = -1;
    const d = fieldData;
    for (let k = 2, i = 0; k < d.length; k += 4, i++) if (d[k] > maxB) { maxB = d[k]; maxI = i; }
    const peak = maxB / 255 * SS;
    const ratio = peak / uin;
    // Field rows are bottom-up; mark the exact half-res cell that produced the readout max.
    peakPos = maxI < 0 ? null : {
      u: ((maxI % FW) + 0.5) / FW,
      v: 1 - (Math.floor(maxI / FW) + 0.5) / FH,
      ratio,
    };
    el.ratio.textContent = ratio.toFixed(2) + '×';
    el.ratio.classList.toggle('warn', ratio > 2.0);
    const mps = peak / U_PER_MPS;
    el.peak.textContent = `≈ ${mps.toFixed(1)} m/s (${(mps * 3.6).toFixed(0)} km/h) at the marked peak`;
    el.re.textContent = Math.round(uin * D_CELLS / ((S.tau - 0.5) / 3));
  }

  // ------------------------------------------------------------------- modes
  function setMode(m) {
    S.mode = m;
    [...el.modeSeg.querySelectorAll('button')].forEach((b) => b.classList.toggle('active', +b.dataset.mode === m));
    const md = MODES[m];
    el.modeTag.textContent = md.name;
    el.legendTitle.textContent = md.title;
    el.legendNote.textContent = md.note;
    el.legendBar.style.background = md.grad;
    el.legendLabels.innerHTML = md.labels.map((t) => `<span>${t}</span>`).join('');
  }
  el.modeSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (btn) setMode(+btn.dataset.mode);
  });

  // -------------------------------------------------------------------- HUD
  // The range track is filled via the --p CSS variable (see input[type=range] styles).
  function rangeFill(input) {
    const p = (input.value - input.min) / (input.max - input.min) * 100;
    input.style.setProperty('--p', p.toFixed(1) + '%');
  }
  for (const input of [el.speed, el.angle, el.visc, el.brush, el.sat]) rangeFill(input);
  el.metaRes.textContent = `${W} × ${H}`;
  el.metaSub.textContent = SUBSTEPS;

  // ---------------------------------------------------- OSM map overlay
  // Street-map backgrounds rendered from OpenStreetMap data (Overpass + footprints), each baked
  // for ONE exact mask window (north up, 2:1). Map images are Produced Works of ODbL data,
  // redistributable with "© OpenStreetMap contributors" attribution (baked into each JPEG):
  //   osm_map.jpg           ← torsplan.geojson     (1755 ×  878 m window)
  //   osm_map_ex.jpg        ← torsplan_ex.geojson  (3593 × 1796 m window)
  //   osm_map_norrtull.jpg  ← Norrtull.geojson     (1786 ×  893 m window)
  //   osm_map_kista.jpg     ← Kista.geojson        (3347 × 1674 m window)
  // A mask can show the map only if its projection window matches one of these entries.
  const DEFAULT_SAT_FILE = 'torsplan.geojson';
  const SAT_IMAGES = [
    { file: 'geodata/osm_map.jpg',          win: { lon0: 18.03584965, lat0: 59.3486607,  wm: 1755.5 } },
    { file: 'geodata/osm_map_ex.jpg',       win: { lon0: 18.03509820, lat0: 59.34924575, wm: 3592.9 } },
    { file: 'geodata/osm_map_norrtull.jpg', win: { lon0: 18.043762, lat0: 59.3463129, wm: 1785.7516 } },
    { file: 'geodata/osm_map_kista.jpg',    win: { lon0: 17.9551042, lat0: 59.4065648, wm: 3347.1512 } },
    { file: 'geodata/osm_map_jonkoping.jpg', win: { lon0: 14.16654145, lat0: 57.78012855, wm: 3481.589948 } },
  ];
  function satMatch(m) {
    if (m.cityWindow) return { city: true, win: m.cityWindow };
    const w = m.window;
    if (!w) return null;
    return SAT_IMAGES.find((s) => Math.abs(w.lon0 - s.win.lon0) < 1e-4 && Math.abs(w.lat0 - s.win.lat0) < 1e-4 && Math.abs(w.wm - s.win.wm) < 5) || null;
  }
  function satKey(m) {
    return m.city ? `city:${m.win.lon0.toFixed(6)},${m.win.lat0.toFixed(6)}` : m.file;
  }
  let satLoaded = null;           // image file currently uploaded into the view texture
  let satLoading = null;          // file being fetched right now
  let citySatCanvas = null;
  function citySatellite(match) {
    const img = el.cityMapImg;
    if (!img.naturalWidth) throw new Error('overview.jpg missing — run tools/build_city_tiles.py');
    citySatCanvas = citySatCanvas || Object.assign(document.createElement('canvas'), { width: W, height: H });
    const g = citySatCanvas.getContext('2d');
    const w = match.win, a = CITY_MAP;
    // Place the overview (full CITY_MAP extent) into the window; outside the map stays land.
    g.fillStyle = '#191e22';
    g.fillRect(0, 0, W, H);
    g.imageSmoothingQuality = 'high';
    g.drawImage(img,
      (a.lonMin - w.lonMin) / (w.lonMax - w.lonMin) * W,
      (w.latMax - a.latMax) / (w.latMax - w.latMin) * H,
      (a.lonMax - a.lonMin) / (w.lonMax - w.lonMin) * W,
      (a.latMax - a.latMin) / (w.latMax - w.latMin) * H);
    // Attribution baked onto the crop too (city windows are only a sub-rectangle of the map).
    g.font = '15px sans-serif';
    const attr = '© OpenStreetMap contributors';
    const tw = g.measureText(attr).width;
    g.fillStyle = 'rgba(255,255,255,0.8)';
    g.fillRect(W - tw - 16, H - 26, tw + 12, 22);
    g.fillStyle = 'rgb(60,60,60)';
    g.fillText(attr, W - tw - 10, H - 10);
    return citySatCanvas;
  }
  async function ensureSatellite(match) {
    const key = satKey(match);
    if (satLoaded === key) return true;
    if (satLoading === key) return false;
    satLoading = key;
    try {
      if (match.city) {
        const img = el.cityMapImg;
        if (!img.naturalWidth) {
          if (!img.complete) await new Promise((res) => {
            img.addEventListener('load', res, { once: true });
            img.addEventListener('error', res, { once: true });
          });
          if (!img.naturalWidth) throw new Error('overview.jpg missing — run tools/build_city_tiles.py');
        }
        const canvas = citySatellite(match);
        if (satLoading !== key) return false;
        lbm.setSatellite(canvas);
        satLoaded = key;
        return true;
      }
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error(`could not load ${match.file}`)); img.src = match.file; });
      if (satLoading !== key) return false;   // another layout took over meanwhile
      lbm.setSatellite(img);
      satLoaded = key;
      return true;
    } catch (err) {
      toast(match.city ? err.message : `${match.file} missing — serve the folder over http://`, true);
      return false;
    } finally { if (satLoading === key) satLoading = null; }
  }

  // ------------------------------------------------------------ geodata files
  // Static list: GitHub Pages and most static hosts do not list directories.
  const GEO_FILES = ['Kista.geojson', 'Norrtull.geojson', 'torsplan.geojson', 'torsplan_ex.geojson', 'Jonkoping.geojson'];
  function markGeoActive(file) {
    for (const b of el.geoFiles.querySelectorAll('button[data-file]')) b.classList.toggle('active', b.dataset.file === file);
  }
  async function loadOsmLayout(file) {
    const res = await fetch('geodata/' + file);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const gj = await res.json();
    useMask(buildOsmMask(gj), `OSM footprints · ${file}`, null, { kind: 'geo', file });
    markGeoActive(file);
    return (gj.features || []).length;
  }
  el.geoFiles.style.gridTemplateColumns = `repeat(${GEO_FILES.length}, 1fr)`;
  el.geoFiles.innerHTML = GEO_FILES.map((f) => `<button type="button" data-file="${f}" title="geodata/${f}">${f.replace(/\.geojson$/i, '')}</button>`).join('');
  el.geoFiles.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-file]');
    if (!btn) return;
    try {
      const n = await loadOsmLayout(btn.dataset.file);
      toast(`Loaded ${btn.dataset.file} · ${n} buildings`);
    } catch (err) {
      toast(`Could not load ${btn.dataset.file}: ${err.message}. Serve the folder over http://`, true);
    }
  });

  // ------------------------------------------------------------ city-wide tiles
  // On-demand 1024×512 windows anywhere in Stockholm. geodata/city/ holds small GeoJSON tiles
  // (0.04° lon × 0.02° lat) plus index.json; only tiles intersecting the 3.58 × 1.79 km window
  // are fetched. An LRU Map keeps recently used tiles for repeat loads nearby.
  const CITY_INDEX = 'geodata/city/index.json';
  const CITY_WM = 3584, CITY_HM = 1792;   // same 2:1 window as the OSM layouts (~3.5 m/cell)
  const CITY_TILE_CAP = 24, CITY_FETCH_PARALLEL = 4;
  // Picker map extent — must match OVERVIEW_BBOX in tools/build_city_tiles.py.
  const CITY_MAP = { lonMin: 17.85, lonMax: 18.20, latMin: 59.25, latMax: 59.42 };
  const cityTiles = new Map();            // file -> features[] (insertion order = LRU order)
  let cityIndex = null, cityIndexPromise = null, cityBusy = false;

  function cityTileGet(file) {
    const hit = cityTiles.get(file);
    if (!hit) return null;
    cityTiles.delete(file);               // refresh recency
    cityTiles.set(file, hit);
    return hit;
  }
  function cityTilePut(file, features) {
    cityTiles.delete(file);
    cityTiles.set(file, features);
    while (cityTiles.size > CITY_TILE_CAP) cityTiles.delete(cityTiles.keys().next().value);
  }
  async function loadCityIndex() {
    if (cityIndex) return cityIndex;
    if (!cityIndexPromise) {
      cityIndexPromise = (async () => {
        try {
          const res = await fetch(CITY_INDEX);
          if (!res.ok) throw new Error(res.status === 404 ? 'index.json missing — run tools/build_city_tiles.py' : `index.json HTTP ${res.status}`);
          const idx = await res.json();
          if (!idx || !Array.isArray(idx.tiles)) throw new Error('index.json has no tiles list');
          cityIndex = idx;
          return idx;
        } catch (err) {
          cityIndexPromise = null;        // allow a retry on the next click
          throw err;
        }
      })();
    }
    return cityIndexPromise;
  }
  async function fetchCityTile(tile) {
    const cached = cityTileGet(tile.file);
    if (cached) return cached;
    const res = await fetch('geodata/city/' + tile.file);
    if (!res.ok) throw new Error(`${tile.file} HTTP ${res.status}`);
    const fc = await res.json();
    const feats = Array.isArray(fc.features) ? fc.features : [];
    cityTilePut(tile.file, feats);
    return feats;
  }
  function cityWindow(lat, lon) {
    // Metres-per-degree constants match buildOsmMask so the window bbox and projection agree.
    const kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 110540;
    return {
      lon0: lon, lat0: lat, wm: CITY_WM, hm: CITY_HM,
      lonMin: lon - (CITY_WM / 2) / kx, lonMax: lon + (CITY_WM / 2) / kx,
      latMin: lat - (CITY_HM / 2) / ky, latMax: lat + (CITY_HM / 2) / ky,
    };
  }
  function cityMapPoint(ev) {
    const r = el.cityMap.getBoundingClientRect();
    const fx = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
    const fy = Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height));
    return {
      lat: CITY_MAP.latMax - fy * (CITY_MAP.latMax - CITY_MAP.latMin),
      lon: CITY_MAP.lonMin + fx * (CITY_MAP.lonMax - CITY_MAP.lonMin),
    };
  }
  function cityMapSync() {
    const lat = parseFloat(el.cityLat.value), lon = parseFloat(el.cityLon.value);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) { el.cityMapWin.style.display = 'none'; return; }
    const spanLon = CITY_MAP.lonMax - CITY_MAP.lonMin, spanLat = CITY_MAP.latMax - CITY_MAP.latMin;
    const win = cityWindow(lat, lon);
    const x0 = (win.lonMin - CITY_MAP.lonMin) / spanLon, x1 = (win.lonMax - CITY_MAP.lonMin) / spanLon;
    const y0 = (CITY_MAP.latMax - win.latMax) / spanLat, y1 = (CITY_MAP.latMax - win.latMin) / spanLat;
    if (x1 < 0 || x0 > 1 || y1 < 0 || y0 > 1) { el.cityMapWin.style.display = 'none'; return; }
    el.cityMapWin.style.display = '';
    el.cityMapWin.style.left = (x0 * 100) + '%';
    el.cityMapWin.style.top = (y0 * 100) + '%';
    el.cityMapWin.style.width = ((x1 - x0) * 100) + '%';
    el.cityMapWin.style.height = ((y1 - y0) * 100) + '%';
  }
  function placeCityLabels() {
    const spanLon = CITY_MAP.lonMax - CITY_MAP.lonMin, spanLat = CITY_MAP.latMax - CITY_MAP.latMin;
    for (const sp of el.cityMap.querySelectorAll('.city-map-label')) {
      sp.style.left = ((+sp.dataset.lon - CITY_MAP.lonMin) / spanLon * 100) + '%';
      sp.style.top = ((CITY_MAP.latMax - +sp.dataset.lat) / spanLat * 100) + '%';
    }
  }
  function cityMapUpdate(ev) {
    const pt = cityMapPoint(ev);
    el.cityLat.value = pt.lat.toFixed(4);
    el.cityLon.value = pt.lon.toFixed(4);
    cityMapSync();
  }
  async function loadCityArea(lat, lon) {
    const win = cityWindow(lat, lon);
    const index = await loadCityIndex();
    const hits = index.tiles.filter((t) => {
      const b = t.bbox;
      return Array.isArray(b) && b[0] < win.lonMax && b[2] > win.lonMin && b[1] < win.latMax && b[3] > win.latMin;
    });
    if (!hits.length) throw new Error(`no city tiles cover ${lat.toFixed(4)}, ${lon.toFixed(4)}`);
    const lists = new Array(hits.length);
    let next = 0;
    async function worker() {
      while (next < hits.length) {
        const i = next++;
        lists[i] = await fetchCityTile(hits[i]);
      }
    }
    const workers = [];
    for (let k = 0; k < Math.min(CITY_FETCH_PARALLEL, hits.length); k++) workers.push(worker());
    await Promise.all(workers);
    const features = [];
    for (const list of lists) for (const f of list) features.push(f);
    const maskCity = buildOsmMask({ type: 'FeatureCollection', features }, { lon0: win.lon0, lat0: win.lat0, wm: win.wm, hm: win.hm });
    maskCity.cityWindow = win;
    const placeName = `STOCKHOLM ${lat.toFixed(4)}, ${lon.toFixed(4)} wind-tunnel study`;
    useMask(maskCity, placeName, placeName, { kind: 'city', lat, lon });
    return { buildings: features.length, tiles: hits.length, solidPct: Math.round((1 - maskCity.fluidFrac) * 100) };
  }
  async function startCityLoad() {
    if (cityBusy) return;
    const lat = parseFloat(el.cityLat.value), lon = parseFloat(el.cityLon.value);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      toast('Enter a valid latitude and longitude', true);
      return;
    }
    cityMapSync();
    cityBusy = true;
    el.cityLoad.disabled = true;
    try {
      const info = await loadCityArea(lat, lon);
      toast(`City window ${lat.toFixed(4)}, ${lon.toFixed(4)} · ${info.buildings} buildings from ${info.tiles} tiles · SOLID ${info.solidPct}%`);
    } catch (err) {
      toast(`Could not load city area: ${err.message}`, true);
    } finally {
      cityBusy = false;
      el.cityLoad.disabled = false;
    }
  }
  el.cityLoad.addEventListener('click', () => startCityLoad());
  for (const input of [el.cityLat, el.cityLon]) {
    input.addEventListener('input', cityMapSync);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') startCityLoad(); });
  }
  let cityDragging = false;
  el.cityMap.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    cityDragging = true;
    el.cityMap.setPointerCapture(e.pointerId);
    el.cityMap.classList.add('dragging');
    cityMapUpdate(e);
    e.preventDefault();
  });
  el.cityMap.addEventListener('pointermove', (e) => { if (cityDragging) cityMapUpdate(e); });
  el.cityMap.addEventListener('pointerup', (e) => {
    if (!cityDragging) return;
    cityDragging = false;
    el.cityMap.classList.remove('dragging');
    if (el.cityMap.hasPointerCapture(e.pointerId)) el.cityMap.releasePointerCapture(e.pointerId);
    cityMapUpdate(e);
    startCityLoad();
  });
  el.cityMap.addEventListener('pointercancel', () => {
    cityDragging = false;
    el.cityMap.classList.remove('dragging');
  });
  el.cityMapImg.addEventListener('error', () => {
    el.cityMapImg.style.display = 'none';
    el.cityMap.classList.add('map-missing');
  });
  placeCityLabels();
  cityMapSync();

  let satPending = false;
  el.sat.addEventListener('input', () => {
    S.satMix = +el.sat.value / 100;
    el.satPct.textContent = String(Math.round(+el.sat.value));
    rangeFill(el.sat);
    if (S.satMix <= 0 || satPending) return;
    satPending = true;
    (async () => {
      try {
        if (!S.satMatch) {                       // this layout has no baked map → load the default one
          const n = await loadOsmLayout(DEFAULT_SAT_FILE);
          toast(`OSM map overlay aligned to footprints · ${n} buildings`);
        }
        await ensureSatellite(S.satMatch);
      } catch (err) {
        toast(`Could not load geodata: ${err.message}. Serve the folder over http://`, true);
      } finally {
        satPending = false;
      }
    })();
  });

  el.speed.addEventListener('input', () => {
    S.speed = +el.speed.value;
    el.speedVal.textContent = S.speed.toFixed(1);
    rangeFill(el.speed);
    applyParams(false);
  });
  el.angle.addEventListener('input', () => {
    S.angle = +el.angle.value;
    el.angleVal.textContent = S.angle + '°';
    el.angleArrow.style.transform = `rotate(${-S.angle}deg)`;   // CSS + is clockwise; wind angle is +CCW
    el.angleHint.textContent = angleHintText(S.angle);
    rangeFill(el.angle);
    reaimCorridors();             // isolated corridors follow the new wind direction
    applyParams(true);            // restart from uniform flow at the new angle
  });
  el.visc.addEventListener('input', () => {
    S.tau = +el.visc.value;
    el.tauVal.textContent = `τ ${S.tau.toFixed(3)}`;
    rangeFill(el.visc);
    applyParams(false);
  });
  el.tracers.addEventListener('change', () => { S.tracers = el.tracers.checked; });
  el.brush.addEventListener('input', () => {
    S.brush = +el.brush.value;
    el.brushVal.textContent = S.brush;
    rangeFill(el.brush);
  });

  const TOOL_HINTS = {
    probe: 'Hover to read local speedup · click to pin a probe.',
    draw: 'Drag on the map to paint buildings. The ring is the brush radius.',
    erase: 'Drag to remove buildings and open new wind corridors.',
    isolate: 'Set the wind angle so it blows ALONG the street first. Then drag a box across the street: only that corridor keeps air (extended to inlet and outlet), everything else is blanked out. Drag again for a second street.',
  };
  el.toolSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tool]');
    if (!btn) return;
    S.tool = btn.dataset.tool;
    isoDrag = null;
    [...el.toolSeg.querySelectorAll('button')].forEach((b) => b.classList.toggle('active', b === btn));
    el.toolHint.textContent = TOOL_HINTS[S.tool];
    viewport.className = 'viewport tool-' + S.tool;
    updateTip();
  });

  function togglePause() {
    S.paused = !S.paused;
    el.pause.classList.toggle('paused', S.paused);
    el.pauseIcon.textContent = S.paused ? '▶' : '❚❚';
  }
  el.pause.addEventListener('click', togglePause);

  el.reset.addEventListener('click', () => {
    useMask(buildSchematicMask(), 'Schematic ramjet layout', null, { kind: 'schematic' });
    toast('Schematic Torsplan layout restored');
  });
  el.clear.addEventListener('click', () => {
    useMask(buildEmptyMask(), 'Empty channel', null, { kind: 'empty' });
    toast('Obstacles cleared');
  });

  // Resolution buttons: reload with ?res=… and carry settings, layout and zoom across.
  function reloadAtRes(res) {
    if (res === G.res) return;
    if (layoutMeta.kind === 'custom') {
      toast('Dropped files are not kept across a resolution reload — load a city or geodata layout first', true);
      return;
    }
    const p = new URLSearchParams(location.search);
    p.set('res', String(res));
    p.delete('geo'); p.delete('cityLat'); p.delete('cityLon'); p.delete('layout');
    p.set('speed', String(S.speed));
    p.set('angle', String(S.angle));
    p.set('tau', String(S.tau));
    p.set('sat', String(Math.round(S.satMix * 100)));
    p.set('mode', String(S.mode));
    if (S.tracers) p.delete('tracers'); else p.set('tracers', '0');
    if (layoutMeta.kind === 'geo') p.set('geo', layoutMeta.file);
    else if (layoutMeta.kind === 'city') {
      p.set('cityLat', layoutMeta.lat.toFixed(4));
      p.set('cityLon', layoutMeta.lon.toFixed(4));
    } else if (layoutMeta.kind === 'empty') p.set('layout', 'empty');
    if (Z.s > 1.001) {
      const vr = viewport.getBoundingClientRect();
      p.set('zs', Z.s.toFixed(3));
      p.set('zu', (((vr.width / 2 - Z.x) / Z.s) / vr.width).toFixed(4));
      p.set('zv', (((vr.height / 2 - Z.y) / Z.s) / vr.height).toFixed(4));
    } else {
      p.delete('zs'); p.delete('zu'); p.delete('zv');
    }
    location.search = '?' + p.toString();
  }
  el.resSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-res]');
    if (btn) reloadAtRes(parseFloat(btn.dataset.res));
  });
  async function restoreInitialLayout() {
    const geo = Q.get('geo');
    const lat = parseFloat(Q.get('cityLat')), lon = parseFloat(Q.get('cityLon'));
    if (geo && GEO_FILES.includes(geo)) {
      try { await loadOsmLayout(geo); return; }
      catch (err) { toast(`Could not reload ${geo}: ${err.message}`, true); }
    } else if (Q.get('layout') === 'empty') {
      useMask(buildEmptyMask(), 'Empty channel', null, { kind: 'empty' });
      return;
    } else if (Number.isFinite(lat) && Number.isFinite(lon)) {
      el.cityLat.value = lat.toFixed(4);
      el.cityLon.value = lon.toFixed(4);
      cityMapSync();
      await startCityLoad();
      applyPendingZoom();          // no-op if a loaded layout already restored the zoom
      return;
    }
    applyPendingZoom();
  }
  function syncUiFromState() {
    el.speed.value = S.speed;
    el.speedVal.textContent = S.speed.toFixed(1);
    rangeFill(el.speed);
    el.angle.value = S.angle;
    el.angleVal.textContent = S.angle + '°';
    el.angleArrow.style.transform = `rotate(${-S.angle}deg)`;
    el.angleHint.textContent = angleHintText(S.angle);
    rangeFill(el.angle);
    el.visc.value = S.tau;
    el.tauVal.textContent = `τ ${S.tau.toFixed(3)}`;
    rangeFill(el.visc);
    el.sat.value = Math.round(S.satMix * 100);
    el.satPct.textContent = String(Math.round(S.satMix * 100));
    rangeFill(el.sat);
    el.tracers.checked = S.tracers;
    setMode(S.mode);
    for (const b of el.resSeg.querySelectorAll('button[data-res]'))
      b.classList.toggle('active', Math.abs(parseFloat(b.dataset.res) - G.res) < 1e-6);
    el.resVal.textContent = (G.res === 1 ? '1' : G.res === 1.5 ? '1.5' : '2') + '×';
    el.resDims.textContent = `${G.W} × ${G.H}`;
  }
  el.isoClear.addEventListener('click', clearIsolation);

  window.addEventListener('keydown', (e) => {
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (e.code === 'Space' && tag !== 'INPUT' && tag !== 'BUTTON' && tag !== 'TEXTAREA') {
      e.preventDefault();
      togglePause();
    } else if (e.key === '1') setMode(0);
    else if (e.key === '2') setMode(1);
    else if (e.key === '3') setMode(2);
  });

  // ------------------------------------------------------------- drag & drop
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  viewport.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) el.dropMask.classList.add('show');
  });
  viewport.addEventListener('dragover', (e) => e.preventDefault());
  viewport.addEventListener('dragleave', (e) => {
    const r = viewport.getBoundingClientRect();
    if (e.clientX <= r.left || e.clientX >= r.right || e.clientY <= r.top || e.clientY >= r.bottom) {
      el.dropMask.classList.remove('show');
    }
  });
  viewport.addEventListener('drop', (e) => {
    e.preventDefault();
    el.dropMask.classList.remove('show');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleFile(file);
  });

  function handleFile(file) {
    const name = file.name.toLowerCase();
    if (name.endsWith('.geojson') || name.endsWith('.json')) {
      file.text().then((txt) => {
        let gj;
        try { gj = JSON.parse(txt); } catch (err) { return toast('That file is not valid JSON', true); }
        try {
          useMask(buildOsmMask(gj), `GeoJSON · ${file.name}`, null, { kind: 'custom' });
          toast(`Loaded ${(gj.features || []).length} polygons from ${file.name}`);
        } catch (err) { toast(err.message, true); }
      });
      return;
    }
    if (!file.type.startsWith('image/') && !/\.(png|svg|jpe?g|webp|gif)$/.test(name)) {
      return toast('Drop a PNG / SVG silhouette or a .geojson file', true);
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      try {
        useMask(buildSilhouetteMask(img), `Silhouette · ${file.name}`, null, { kind: 'custom' });
        toast(`Silhouette loaded from ${file.name}`);
      } catch (err) { toast(err.message, true); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); toast('Could not read that image', true); };
    img.src = url;
  }

  // ------------------------------------------------------------------ frame
  let lastT = performance.now(), fpsEma = 60, frame = 0;

  function loop(now) {
    const dt = now - lastT;
    lastT = now;
    if (dt > 0 && dt < 500) fpsEma += (1000 / dt - fpsEma) * 0.08;

    if (maskDirty) { lbm.setMask(mask.solid, mask.height); maskDirty = false; }
    if (!S.paused) {
      lbm.step(SUBSTEPS);
      lbm.readField(fieldData);
      if (S.tracers) advectTracers();
      if (frame % 6 === 0) updateReadouts();
    }
    lbm.setSatMix(S.satMatch && satLoaded === satKey(S.satMatch) ? S.satMix : 0);
    lbm.drawView(S.mode, Z.s, Z.x, Z.y, viewW, viewH);
    drawOverlay();
    if (frame % 6 === 0) updateTip();
    if (frame % 15 === 0) el.fps.textContent = Math.round(fpsEma);
    frame++;
    requestAnimationFrame(loop);
  }

  // ------------------------------------------------------------------- init
  lbm.setMask(mask.solid, mask.height);
  applyParams(true);
  updateSolidTag();
  syncUiFromState();
  fitOverlay();
  for (const p of tracers) respawn(p);
  requestAnimationFrame(loop);
  restoreInitialLayout();
})();
