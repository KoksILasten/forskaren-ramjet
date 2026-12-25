// solver.js — GPU 2D lattice-Boltzmann (D2Q9) wind solver on WebGL2.
//
// Lattice: G.W × G.H cells (G in masks.js, 1024 × 512). Lattice cell (x, y) has y = 0 at the
// BOTTOM (south); masks are stored north-up, so every mask lookup flips the row (see solid()).
//
// Populations f_i (i = 0..8) live channel-wise in three RGBA32F textures:
//     tex0 = (f0, f1, f2)   tex1 = (f3, f4, f5)   tex2 = (f6, f7, f8)
// Two sets exist: A = populations f, B = post-collision populations f*. One lattice step is
// two full-screen fragment passes (a single triangle, no vertex buffers):
//     1. COLLIDE  A → B : BGK relaxation with a regularized (second-moment) non-equilibrium part
//     2. STREAM   B → A : pull from the upwind neighbour, halfway bounce-back (no-slip) at
//                         buildings, far-field equilibrium at the inlet state on every open
//                         edge (inflow and outflow alike — a zero-gradient outflow made the
//                         field resonate and blow up after ~7k steps)
// A third pass (uPass 2) fills A with equilibrium at the inlet velocity (fresh start).
// Cells left empty or half-filled by a mask edit are reseeded as far-field air in COLLIDE.
//
// Direction order (matches the numpy reference solver used to validate the scheme):
//     1 E (1,0)   2 N (0,1)   3 W (-1,0)   4 S (0,-1)   5 NE   6 NW   7 SW   8 SE
//
// Heat and height (added on top of the plain wind solve):
//   - HEAT: two RGBA16F textures tA/tB hold one scalar T (0 = ambient, 1 = building surface).
//     The 4th colour attachment of each step pass carries it: COLLIDE copies T, STREAM moves it
//     semi-Lagrangian (trace back along the local velocity, bilinear sample) and cools it by
//     0.0008 per step. Every solid cell is held at T = 1, so buildings act as heat sources and
//     the wind carries the plume downwind — shown by visualization mode 3 (see app.js MODES).
//   - HEIGHT: an RGBA8 texture uHt holds, per lattice cell, r = building height in metres and
//     g = the roof-wind excess (roofGain − 1) of the tallest building within 2 cells (a halo
//     built on the CPU in setMask). roofGain(h) = clamp((h/10)^0.25, 1, 2) is the urban wind
//     power law: wind at roof height h is stronger than 10 m reference wind, and that faster
//     roof-level air mixes down around tall towers. In COLLIDE a fluid cell in the halo gets a
//     body force along the inlet direction of g × uForce, so height genuinely feeds momentum
//     back into the solve (not just the colouring). Building pixels are shaded by height.
//     OSM masks carry real heights (building:levels × 3.2 m); schematic/silhouette get
//     placeholders (see masks.js).

const STEP_VS = `#version 300 es
void main() {
  // One oversized triangle covers the viewport; gl_VertexID does the work, no buffers needed.
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const COMMON_GLSL = `
const int CX[9] = int[9](0, 1, 0, -1, 0, 1, -1, -1, 1);
const int CY[9] = int[9](0, 0, 1, 0, -1, 1, 1, -1, -1);
const float WT[9] = float[9](4.0 / 9.0, 1.0 / 9.0, 1.0 / 9.0, 1.0 / 9.0, 1.0 / 9.0,
                             1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0);
// Maxwell-Boltzmann equilibrium expanded to second order in u (c_s² = 1/3).
float feq(int i, float rho, vec2 u) {
  float cu = float(CX[i]) * u.x + float(CY[i]) * u.y;
  return WT[i] * rho * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * dot(u, u));
}
// Roof-level wind factor from building height: urban power law, alpha 0.25, 10 m reference.
float roofGain(float h) { return clamp(pow(max(h, 1.0) / 10.0, 0.25), 1.0, 2.0); }
// Read population i at cell p from the three packed textures.
float pop(sampler2D t0, sampler2D t1, sampler2D t2, int i, ivec2 p) {
  if (i < 3) { vec4 v = texelFetch(t0, p, 0); return i == 0 ? v.x : (i == 1 ? v.y : v.z); }
  if (i < 6) { vec4 v = texelFetch(t1, p, 0); return i == 3 ? v.x : (i == 4 ? v.y : v.z); }
  vec4 v = texelFetch(t2, p, 0); return i == 6 ? v.x : (i == 7 ? v.y : v.z);
}`;

const FRAG_STEP = `#version 300 es
precision highp float;
precision highp int;
${COMMON_GLSL}
uniform sampler2D uA0, uA1, uA2, uB0, uB1, uB2, uMask, uHt, uTA, uTB;
uniform int uW, uH;
uniform int uPass;              // 0 collide, 1 stream, 2 init equilibrium
uniform vec2 uIn;               // inlet velocity in lattice units
uniform float uTau;             // BGK relaxation time (kinematic viscosity = (tau - 0.5) / 3)
uniform float uForce;           // body-force strength for the height halo (lattice units / step)
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
layout(location = 2) out vec4 o2;
layout(location = 3) out vec4 o3;   // heat scalar T (stored in .r)
#define STORE(f) o0 = vec4(f[0], f[1], f[2], 0.0); o1 = vec4(f[3], f[4], f[5], 0.0); o2 = vec4(f[6], f[7], f[8], 0.0)

const int OPP[9] = int[9](0, 3, 4, 1, 2, 7, 8, 5, 6);   // bounce-back partner of each direction

// Mask rows are stored north-up; lattice row 0 is south, hence the flip.
bool solid(ivec2 p) {
  return texelFetch(uMask, ivec2(p.x, uH - 1 - p.y), 0).r > 0.5;
}
// Solid cells are of two kinds: buildings carry a height > 0 (they pin the heat scalar to 1),
// while the blanked-out surroundings of isolated-street mode are barriers with height 0.
// Both bounce the flow; only buildings emit heat.
bool hotSolid(ivec2 p) {
  return solid(p) && texelFetch(uHt, ivec2(p.x, uH - 1 - p.y), 0).r > 0.001;
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float f[9];
  o0 = vec4(0.0); o1 = vec4(0.0); o2 = vec4(0.0);

  // ---- INIT: every fluid cell starts at equilibrium with the inlet velocity --------------
  if (uPass == 2) {
    for (int i = 0; i < 9; i++) f[i] = feq(i, 1.0, uIn);
    if (solid(p)) for (int i = 0; i < 9; i++) f[i] = 0.0;
    o3 = vec4(hotSolid(p) ? 1.0 : 0.0, 0.0, 0.0, 0.0);   // cold air, hot buildings
    STORE(f);
    return;
  }

  if (solid(p)) { o3 = vec4(hotSolid(p) ? 1.0 : 0.0, 0.0, 0.0, 0.0); return; }   // only buildings are heat sources

  if (uPass == 0) {
    // ---- COLLIDE (A → B): f* = feq + (1 - 1/tau) * regularized(f - feq) -------------------
    o3 = vec4(texelFetch(uTA, p, 0).r, 0.0, 0.0, 0.0);   // T rides along, advected in STREAM
    for (int i = 0; i < 9; i++) f[i] = pop(uA0, uA1, uA2, i, p);
    float rho = 0.0, mx = 0.0, my = 0.0;
    for (int i = 0; i < 9; i++) {
      rho += f[i];
      mx += float(CX[i]) * f[i];
      my += float(CY[i]) * f[i];
    }
    // A cell can be empty or half-populated after a mask edit (brush, silhouette, OSM load).
    // Dividing a tiny momentum by a near-zero density would make u explode and NaN the whole
    // field, so dead cells are reseeded as far-field air at the inlet state instead.
    if (!(rho >= 0.5)) {
      for (int i = 0; i < 9; i++) f[i] = feq(i, 1.0, uIn);
      STORE(f);
      return;
    }
    vec2 u = vec2(mx, my) / rho;
    float fe[9], neq[9];
    for (int i = 0; i < 9; i++) { fe[i] = feq(i, rho, u); neq[i] = f[i] - fe[i]; }
    // Second moments of the non-equilibrium part. Rebuilding neq from them (regularization)
    // damps checkerboard modes and keeps the solver stable at low viscosity.
    float Pxx = neq[1] + neq[3] + neq[5] + neq[6] + neq[7] + neq[8];
    float Pyy = neq[2] + neq[4] + neq[5] + neq[6] + neq[7] + neq[8];
    float Pxy = neq[5] - neq[6] + neq[7] - neq[8];
    float rel = 1.0 - 1.0 / uTau;
    for (int i = 0; i < 9; i++) {
      float cx = float(CX[i]), cy = float(CY[i]);
      float proj = (cx * cx - 1.0 / 3.0) * Pxx + (cy * cy - 1.0 / 3.0) * Pyy + 2.0 * cx * cy * Pxy;
      f[i] = fe[i] + rel * 4.5 * WT[i] * proj;
    }
    // Height entrainment: tall buildings push faster roof-level air down around their base.
    // The halo weight g was precomputed on the CPU (max roofGain − 1 of nearby buildings);
    // a small Guo-style body force along the inlet direction puts that momentum in.
    float halo = texelFetch(uHt, ivec2(p.x, uH - 1 - p.y), 0).g;
    if (halo > 0.0) {
      vec2 dir = uIn / max(length(uIn), 1e-6);
      vec2 a = dir * halo * uForce;
      for (int i = 0; i < 9; i++) f[i] += 3.0 * WT[i] * (float(CX[i]) * a.x + float(CY[i]) * a.y);
    }
    STORE(f);
  } else {
    // ---- STREAM (B → A): f_i(x, t+1) = f*_i(x - c_i, t), plus boundary handling -----------
    for (int i = 0; i < 9; i++) {
      ivec2 q = p - ivec2(CX[i], CY[i]);     // cell this population comes from
      if (q.x < 0 || q.y < 0 || q.x >= uW || q.y >= uH) {
        // Source lies outside the domain: far-field equilibrium at the inlet state. This one
        // rule on every open edge (inflow and outflow alike) is what the CPU mirror ran 12k
        // steps on without blowing up; the zero-gradient outflow it replaces died at ~7k.
        f[i] = feq(i, 1.0, uIn);
      } else if (solid(q)) {
        // Halfway bounce-back (no-slip): the population hits the wall between q and p and
        // returns as the opposite direction, so the wall feels like u = 0.
        f[i] = pop(uB0, uB1, uB2, OPP[i], p);
      } else {
        f[i] = pop(uB0, uB1, uB2, i, q);           // plain streaming from the neighbour
      }
    }
    // Heat: semi-Lagrangian advection. Trace backward one step along the local velocity
    // (from the post-collision populations in B), bilinear-sample T, then cool slightly
    // toward ambient so plumes fade downwind instead of filling the whole domain.
    {
      float rb = 0.0, mxb = 0.0, myb = 0.0, fb;
      for (int i = 0; i < 9; i++) {
        fb = pop(uB0, uB1, uB2, i, p);
        rb += fb; mxb += float(CX[i]) * fb; myb += float(CY[i]) * fb;
      }
      vec2 uu = rb > 1e-6 ? vec2(mxb, myb) / rb : vec2(0.0);
      vec2 uv = (gl_FragCoord.xy - uu) / vec2(float(uW), float(uH));
      vec2 lo = 0.5 / vec2(float(uW), float(uH)), hi = 1.0 - lo;
      float T = texture(uTB, clamp(uv, lo, hi)).r;
      // Explicit diffusion so viscous sub-layer heat can leave the facade at all: 5-point
      // stencil with kappa = 0.03. Lattice Pe = u/kappa is then ~1.1, so the plume leans
      // downwind instead of diffusing into an even halo. 0.0001/step cooling fades it far away.
      ivec2 xl = ivec2(max(p.x - 1, 0), p.y), xr = ivec2(min(p.x + 1, uW - 1), p.y);
      ivec2 yd = ivec2(p.x, max(p.y - 1, 0)), yu = ivec2(p.x, min(p.y + 1, uH - 1));
      float L = texelFetch(uTB, xl, 0).r + texelFetch(uTB, xr, 0).r
              + texelFetch(uTB, yd, 0).r + texelFetch(uTB, yu, 0).r - 4.0 * texelFetch(uTB, p, 0).r;
      o3 = vec4(max(T + 0.03 * L - 0.0001, 0.0), 0.0, 0.0, 0.0);
    }
    STORE(f);
  }
}`;

const FRAG_VIEW = `#version 300 es
precision highp float;
precision highp int;
${COMMON_GLSL}
uniform sampler2D uF0, uF1, uF2, uMask, uT, uHt;
uniform int uW, uH, uMode;      // uMode: 0 speed, 1 vorticity, 2 pressure, 3 heat
uniform vec2 uIn;
uniform vec2 uViewS, uViewO;    // gl_FragCoord -> lattice coordinate (zoom camera)
uniform sampler2D uSat;         // optional base map (OSM street map) for the overlay
uniform float uSatMix;          // overlay opacity: 0 = off, 1 = image only
out vec4 frag;

bool solid(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= uW || p.y >= uH) return true;
  return texelFetch(uMask, ivec2(p.x, uH - 1 - p.y), 0).r > 0.5;
}
vec3 state(ivec2 p) {           // (density, ux, uy); walls read as still air
  if (solid(p)) return vec3(1.0, 0.0, 0.0);
  float f[9];
  for (int i = 0; i < 9; i++) f[i] = pop(uF0, uF1, uF2, i, p);
  float rho = 0.0, mx = 0.0, my = 0.0;
  for (int i = 0; i < 9; i++) { rho += f[i]; mx += float(CX[i]) * f[i]; my += float(CY[i]) * f[i]; }
  if (!(rho > 1e-6)) return vec3(1.0, 0.0, 0.0);
  return vec3(rho, mx / rho, my / rho);
}
float curlAt(ivec2 p) {         // dv/dx - du/dy, central differences
  vec2 e = state(p + ivec2(1, 0)).yz, w = state(p - ivec2(1, 0)).yz;
  vec2 n = state(p + ivec2(0, 1)).yz, s = state(p - ivec2(0, 1)).yz;
  return 0.5 * ((e.y - w.y) - (n.x - s.x));
}
vec3 ramp5(vec3 a, vec3 b, vec3 c, vec3 d, vec3 e, float t) {
  t = clamp(t, 0.0, 1.0) * 4.0;
  if (t < 1.0) return mix(a, b, t);
  if (t < 2.0) return mix(b, c, t - 1.0);
  if (t < 3.0) return mix(c, d, t - 2.0);
  return mix(d, e, t - 3.0);
}
void main() {
  // The view canvas stays at the lattice size; zoom maps its pixels to a sub-rectangle of
  // the lattice, so the magnified area still gets one full-resolution sample per cell.
  vec2 lp = gl_FragCoord.xy * uViewS + uViewO;
  ivec2 p = clamp(ivec2(floor(lp)), ivec2(0), ivec2(uW - 1, uH - 1));
  vec3 col;
  float barrier = 0.0;            // 1 for excluded surroundings (kept legible over satellite)
  if (solid(p)) {
    float hgt = texelFetch(uHt, ivec2(p.x, uH - 1 - p.y), 0).r * 255.0;
    if (hgt < 0.5) {
      // Model barrier: the blanked-out surroundings of isolated-street mode. Neutral
      // diagonal hatch so the solved corridor stands out from the excluded fabric.
      col = mix(vec3(0.062, 0.078, 0.094), vec3(0.250, 0.295, 0.340),
                step(0.5, fract((float(p.x) + float(p.y)) * 0.125)));
      barrier = 1.0;
    } else if (uMode == 3) {
      col = vec3(0.85, 0.32, 0.10);           // building surface = heat source
    } else {
      // Building: flat navy with a lighter rim on faces that touch air; taller buildings
      // read brighter, so the height field is visible in every mode.
      float rim = 0.0;
      if (!solid(p + ivec2(1, 0))) rim = 1.0;
      if (!solid(p - ivec2(1, 0))) rim = 1.0;
      if (!solid(p + ivec2(0, 1))) rim = 1.0;
      if (!solid(p - ivec2(0, 1))) rim = 1.0;
      col = (vec3(0.024, 0.039, 0.055) + rim * vec3(0.07, 0.11, 0.14)) *
            (0.45 + 0.9 * clamp(hgt / 120.0, 0.0, 1.0));
    }
  } else {
    vec3 s = state(p);
    float uin = length(uIn) + 1e-9;
    if (uMode == 0) {
      // Speed ratio u / inlet, 3× saturates the ramp (throat peaks land around 2–3×).
      col = ramp5(vec3(0.039, 0.114, 0.200), vec3(0.082, 0.333, 0.478), vec3(0.184, 0.714, 0.659),
                  vec3(1.0, 0.820, 0.400), vec3(1.0, 0.353, 0.235), length(s.yz) / (3.0 * uin));
    } else if (uMode == 1) {
      // Vorticity normalized by 0.5·U so the shear layers and the wake shed stay readable.
      col = ramp5(vec3(0.153, 0.282, 1.0), vec3(0.310, 0.616, 1.0), vec3(0.043, 0.086, 0.133),
                  vec3(1.0, 0.604, 0.302), vec3(1.0, 0.231, 0.184),
                  0.5 + 0.5 * curlAt(p) / (0.5 * uin));
    } else if (uMode == 2) {
      // Pressure as density deviation from 1, scaled by dynamic pressure (1.5·u²) × 16.
      col = ramp5(vec3(0.039, 0.373, 0.541), vec3(0.184, 0.639, 0.722), vec3(0.043, 0.086, 0.125),
                  vec3(1.0, 0.702, 0.361), vec3(1.0, 0.302, 0.180),
                  0.5 + 0.5 * (s.x - 1.0) / (24.0 * dot(uIn, uIn) + 1e-6));
    } else {
      // Heat: temperature T advected from the building surfaces, cool-to-hot ramp.
      col = ramp5(vec3(0.02, 0.02, 0.04), vec3(0.24, 0.05, 0.28), vec3(0.70, 0.14, 0.11),
                  vec3(1.0, 0.60, 0.12), vec3(1.0, 0.95, 0.77), min(texelFetch(uT, p, 0).r * 1.8, 1.0));
    }
  }
  // Map / base overlay blended over the rendered field. uv is the lattice position
  // normalised to 0..1 (row 0 = south); the image is uploaded with UNPACK_FLIP_Y_WEBGL so
  // its top row (north) sits at v = 1.
  if (uSatMix > 0.0) {
    vec3 sc = texture(uSat, lp / vec2(float(uW), float(uH))).rgb;
    col = mix(col, sc, uSatMix);
    // Over imagery, lift the barrier hatch so the excluded surroundings stay readable.
    if (barrier > 0.5) {
      vec3 hatch = mix(vec3(0.062, 0.078, 0.094), vec3(0.250, 0.295, 0.340),
                       step(0.5, fract((float(p.x) + float(p.y)) * 0.125)));
      col = mix(sc, hatch, 0.55 * uSatMix);
    }
  }
  frag = vec4(col, 1.0);
}`;

const FRAG_FIELD = `#version 300 es
precision highp float;
precision highp int;
${COMMON_GLSL}
uniform sampler2D uF0, uF1, uF2, uMask;
uniform int uW, uH;
uniform vec2 uScale;            // lattice cells per field texel (W/FW, H/FH)
out vec4 frag;

bool solid(ivec2 p) {
  if (p.x < 0 || p.y < 0 || p.x >= uW || p.y >= uH) return true;
  return texelFetch(uMask, ivec2(p.x, uH - 1 - p.y), 0).r > 0.5;
}
void main() {
  ivec2 q = ivec2(vec2(ivec2(gl_FragCoord.xy)) * uScale);
  vec2 u = vec2(0.0);
  float speed = 0.0;
  if (!solid(q)) {
    float f[9];
    for (int i = 0; i < 9; i++) f[i] = pop(uF0, uF1, uF2, i, q);
    float rho = 0.0, mx = 0.0, my = 0.0;
    for (int i = 0; i < 9; i++) { rho += f[i]; mx += float(CX[i]) * f[i]; my += float(CY[i]) * f[i]; }
    if (rho > 1e-6) { u = vec2(mx, my) / rho; speed = length(u); }
  }
  // 8-bit packing for readPixels: r,g = u in ±0.25, b = speed in 0..0.35 (JS mirrors US / SS).
  frag = vec4(clamp(u.x / 0.25 * 0.5 + 0.5, 0.0, 1.0),
              clamp(u.y / 0.25 * 0.5 + 0.5, 0.0, 1.0),
              clamp(speed / 0.35, 0.0, 1.0), 1.0);
}`;

function createLbm(canvas) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false });
  if (!gl) return null;
  if (!gl.getExtension('EXT_color_buffer_float')) return null;

  const W = G.W, H = G.H;         // lattice
  const FW = W / 2, FH = H / 2;   // half-res velocity readback
  canvas.width = W; canvas.height = H;

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }
  function link(fs) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, STEP_VS));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++) {
      const nm = gl.getActiveUniform(p, i).name;
      u[nm] = gl.getUniformLocation(p, nm);
    }
    return { p, u };
  }
  const Pstep = link(FRAG_STEP), Pview = link(FRAG_VIEW), Pfield = link(FRAG_FIELD);
  const vao = gl.createVertexArray();

  function tex(internal, format, type, w, h, data) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, data || null);
    return t;
  }
  function target(texs) {
    const f = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    texs.forEach((t, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0));
    gl.drawBuffers(texs.map((_, i) => gl.COLOR_ATTACHMENT0 + i));
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) throw new Error('float framebuffer incomplete');
    return f;
  }

  const A = [0, 1, 2].map(() => tex(gl.RGBA32F, gl.RGBA, gl.FLOAT, W, H));
  const B = [0, 1, 2].map(() => tex(gl.RGBA32F, gl.RGBA, gl.FLOAT, W, H));
  // Heat scalar T: RGBA16F, LINEAR so STREAM can bilinear-sample the traced-back position.
  const tA = tex(gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, W, H);
  const tB = tex(gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, W, H);
  for (const t of [tA, tB]) {
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }
  const fboA = target([...A, tA]), fboB = target([...B, tB]);
  // Height field: r = building height (m), g = roof-wind excess of the nearest tall building.
  const htTex = tex(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, W, H, new Uint8Array(W * H * 4));
  // RGBA8, not R8: on ANGLE/D3D11 an R8 sampler alongside the six population samplers
  // returned 1/255 for solid texels (> 0.5 false), so the solver never saw the mask.
  const maskTex = tex(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, W, H, new Uint8Array(W * H * 4));
  const fieldTex = tex(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, FW, FH);
  const fboField = target([fieldTex]);

  // Optional OSM map overlay, baked for the same geographic window as the footprint
  // mask (geodata/osm_map*.jpg). LINEAR filtering; a 1 × 1 placeholder until uploaded.
  const satTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, satTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
  const sat = { mix: 0, loaded: false };

  // Upload a base map image (HTMLImageElement or ImageBitmap).
  function setSatellite(img) {
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, satTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);    // image top row → v = 1 (north up)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    sat.loaded = true;
  }

  const S = { ux: 0.04, uy: 0, tau: 0.56 };   // live solver parameters
  const FORCE = 1.2e-4;                         // height-halo body force per step (lattice units)
  const NONE = [null, null, null];

  // Bind a list of textures (or nulls) starting at texture unit `base`.
  function bindTex(list, base) {
    list.forEach((t, i) => {
      gl.activeTexture(gl.TEXTURE0 + base + i);
      gl.bindTexture(gl.TEXTURE_2D, t);
    });
  }

  function stepUniforms() {
    gl.useProgram(Pstep.p);
    gl.bindVertexArray(vao);
    const u = Pstep.u;
    gl.uniform1i(u.uW, W); gl.uniform1i(u.uH, H);
    gl.uniform2f(u.uIn, S.ux, S.uy);
    gl.uniform1f(u.uTau, S.tau);
    gl.uniform1i(u.uA0, 0); gl.uniform1i(u.uA1, 1); gl.uniform1i(u.uA2, 2);
    gl.uniform1i(u.uB0, 3); gl.uniform1i(u.uB1, 4); gl.uniform1i(u.uB2, 5);
    gl.uniform1i(u.uMask, 6); gl.uniform1i(u.uHt, 7); gl.uniform1i(u.uTA, 8); gl.uniform1i(u.uTB, 9);
    gl.uniform1f(u.uForce, FORCE);
    bindTex([maskTex], 6); bindTex([htTex], 7);
  }

  // Fill A with equilibrium at the current inlet velocity.
  function resetFlow() {
    stepUniforms();
    bindTex(NONE, 0); bindTex(NONE, 3);
    bindTex([null], 8); bindTex([null], 9);   // tA is an fboA attachment: no feedback loop
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
    gl.viewport(0, 0, W, H);
    gl.uniform1i(Pstep.u.uPass, 2);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  // Advance n lattice steps. Each step: collide A → B, then stream B → A, so f always ends in A.
  function step(n) {
    stepUniforms();
    for (let k = 0; k < n; k++) {
      // Collide: read A (units 0-2) and tA (unit 8), write B. B must be unbound while it is the render target.
      // tA is read here, so tB (the target's heat attachment) must be unbound: WebGL2 rejects a
      // draw whose active samplers point at any texture attached to the bound framebuffer.
      bindTex(A, 0); bindTex(NONE, 3); bindTex([tA], 8); bindTex([null], 9);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboB);
      gl.viewport(0, 0, W, H);
      gl.uniform1i(Pstep.u.uPass, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      // Stream: read B (units 3-5) and tB (unit 9), write A. A must be unbound while it is the render target.
      bindTex(NONE, 0); bindTex(B, 3); bindTex([tB], 9); bindTex([null], 8);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
      gl.uniform1i(Pstep.u.uPass, 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  // solid: Uint8Array(W*H), row 0 = north (matches masks.js); height: metres per cell (0 in air).
  function setMask(solid, height) {
    const px = new Uint8Array(W * H * 4);
    for (let i = 0; i < W * H; i++) px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = px[i * 4 + 3] = solid[i] ? 255 : 0;
    gl.activeTexture(gl.TEXTURE6);    // the step program samples the mask on unit 6
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
    // Height + 2-cell halo of roof-wind excess (tallest nearby building, CPU-side so the
    // fragment shaders only do one fetch per cell). Kept at 2 cells on every lattice
    // resolution: it is a hand-tuned heuristic and the fixed kernel keeps setMask cheap
    // while paint-drag rebuilds it every frame.
    const hx = new Uint8Array(W * H * 4);
    for (let i = 0; i < W * H; i++) if (solid[i] && height) hx[i * 4] = Math.min(255, height[i] | 0);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const h = hx[(y * W + x) * 4];
      if (!solid[y * W + x] || !h) continue;
      const gb = Math.round((Math.min(Math.pow(Math.max(h, 1) / 10, 0.25), 2) - 1) * 255);
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const j = yy * W + xx;
        if (!solid[j] && hx[j * 4 + 1] < gb) hx[j * 4 + 1] = gb;
      }
    }
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, htTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, hx);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  }

  // Heatmap to the canvas: mode 0 speed, 1 vorticity (curl), 2 pressure (density).
  function drawView(mode, s = 1, x = 0, y = 0, vw = 1, vh = 1) {
    gl.useProgram(Pview.p);
    gl.bindVertexArray(vao);
    const u = Pview.u;
    bindTex(A, 0); bindTex([maskTex], 3); bindTex([satTex], 4); bindTex([tA], 5); bindTex([htTex], 6);
    gl.uniform1i(u.uF0, 0); gl.uniform1i(u.uF1, 1); gl.uniform1i(u.uF2, 2); gl.uniform1i(u.uMask, 3);
    gl.uniform1i(u.uSat, 4); gl.uniform1f(u.uSatMix, sat.mix);
    gl.uniform1i(u.uT, 5); gl.uniform1i(u.uHt, 6);
    gl.uniform1i(u.uW, W); gl.uniform1i(u.uH, H); gl.uniform1i(u.uMode, mode);
    gl.uniform2f(u.uIn, S.ux, S.uy);
    // Canvas buffer is W×H and sits untransformed over the viewport, so the zoom transform
    // (translate x,y + scale s over vw×vh CSS pixels) becomes a simple lattice-space sample.
    gl.uniform2f(u.uViewS, 1 / s, 1 / s);
    gl.uniform2f(u.uViewO, -x / (s * vw) * W, (1 - 1 / s + y / (s * vh)) * H);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // Render the velocity field at FW×FH and read it back. Rows are bottom-up (row 0 = south),
  // matching gl.readPixels; the app flips v when sampling.
  function readField(out) {
    gl.useProgram(Pfield.p);
    gl.bindVertexArray(vao);
    const u = Pfield.u;
    bindTex(A, 0); bindTex([maskTex], 3);
    gl.uniform1i(u.uF0, 0); gl.uniform1i(u.uF1, 1); gl.uniform1i(u.uF2, 2); gl.uniform1i(u.uMask, 3);
    gl.uniform1i(u.uW, W); gl.uniform1i(u.uH, H);
    gl.uniform2f(u.uScale, W / FW, H / FH);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboField);
    gl.viewport(0, 0, FW, FH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.readPixels(0, 0, FW, FH, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  return {
    W, H, FW, FH, US: 0.25, SS: 0.35,
    setParams(ux, uy, tau) { S.ux = ux; S.uy = uy; S.tau = tau; },
    setMask, resetFlow, step, drawView, readField,
    setSatellite, setSatMix(v) { sat.mix = v; },
  };
}
