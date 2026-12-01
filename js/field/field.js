/* =============================================================================
 * GUNR.DEV — field/field.js
 * -----------------------------------------------------------------------------
 * The page side of the live neural field:
 *   1. rasterises text into a glyph mask and hands it to the trainer (worker.js)
 *   2. receives the network's current height field a few dozen times a second
 *   3. draws it as a topographic map in WebGL2: contour lines that drift, the
 *      glyph plateaus filled solid, relief shading, a hill under the pointer
 *
 * window.GUNR_FIELD.create(canvas, opts) -> field | null (no WebGL2 / Worker)
 *   field.setText(lines, layout)   learn new words (array of strings)
 *   field.perturb(amount)          add noise to the weights; it re-learns
 *   field.setTheme(theme, instant) colours (see COL / NUM keys below)
 *   field.setCamera(zoom, cy)      scroll-driven zoom about a vertical centre
 *   field.setVisible(bool)         stop drawing / training while covered
 *   field.heightAt(u, v)           what the network outputs at a point
 *   field.resize()
 * opts: { base, font, motion, coarse, onStats, onReady, onStatus, onFail }
 *   It prefers WebGL2 + a Web Worker, and falls back to a 2D canvas and/or training
 *   on the page, so the network shows up in every modern browser.
 * ========================================================================== */
(function () {
  "use strict";

  var VERT = "#version 300 es\nin vec2 a;void main(){gl_Position=vec4(a,0.,1.);}";

  var FRAG = [
    "#version 300 es",
    "precision highp float;",
    "precision highp sampler2D;",
    "uniform sampler2D uA,uB;",
    "uniform vec2 uRes,uSize,uPointer,uCenter;",
    "uniform float uMix,uTime,uHeat,uZoom,uDpr,uPointerAmp,uDrift;",
    "uniform float uLineA,uIndexA,uRelief,uGlow,uGrain,uVig,uEngrave;",
    "uniform vec3 uBg,uLine,uFill,uAccent;",
    "out vec4 outColor;",
    "const float STEP=0.04;",     // height between contour lines
    "const float SEA=0.6;",       // glyphs are everything above this height
    "vec4 cubic(float v){vec4 n=vec4(1.,2.,3.,4.)-v;vec4 s=n*n*n;float x=s.x;float y=s.y-4.*s.x;float z=s.z-4.*s.y+6.*s.x;float w=6.-x-y-z;return vec4(x,y,z,w)*(1./6.);}",
    // B-spline bicubic from four bilinear taps: smooth contours from a coarse field.
    "vec2 bicubic(sampler2D t,vec2 uv){",
    "  uv=uv*uSize-.5;vec2 f=fract(uv);uv-=f;",
    "  vec4 xc=cubic(f.x),yc=cubic(f.y);",
    "  vec4 c=uv.xxyy+vec2(-.5,1.5).xyxy;",
    "  vec4 s=vec4(xc.xz+xc.yw,yc.xz+yc.yw);",
    "  vec4 o=(c+vec4(xc.yw,yc.yw)/s)/uSize.xxyy;",
    "  float sx=s.x/(s.x+s.y),sy=s.z/(s.z+s.w);",
    "  return mix(mix(texture(t,o.yw).rg,texture(t,o.xw).rg,sx),mix(texture(t,o.yz).rg,texture(t,o.xz).rg,sx),sy);",
    "}",
    "float hash(vec2 p){return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453);}",
    "void main(){",
    "  vec2 uv=gl_FragCoord.xy/uRes;uv.y=1.-uv.y;",
    "  vec2 p=(uv-uCenter)/uZoom+uCenter;",
    "  vec2 hs=mix(bicubic(uA,p),bicubic(uB,p),uMix);float h=hs.x,hm=hs.y;",
    "  float land=1.-smoothstep(.43,.49,hm);",                // open terrain, clear of the glyph cliffs
    // a hill follows the pointer; contour lines wrap around it
    "  vec2 dp=(p-uPointer)*vec2(uRes.x/uRes.y,1.);",
    "  float hh=hm+uPointerAmp*.16*exp(-dot(dp,dp)/.009)*land;",
    "  float lvl=hh/STEP;",
    "  float fw=max(fwidth(lvl),1e-4);",
    "  float t1=lvl+uTime*uDrift;",
    "  float d1=abs(fract(t1-.5)-.5)/fw;",
    "  float d5=abs(fract(t1/5.-.5)-.5)*5./fw;",
    "  float lw=.5*uDpr;",
    "  float flat_=smoothstep(.0012,.005,fw);",              // no lines on plateaus
    "  float dense=1.-smoothstep(.3,.85,fw);",               // nor where they would alias
    "  float line=(1.-smoothstep(lw-.6,lw+.6,d1))*flat_*dense*land;",
    "  float index=(1.-smoothstep(lw*1.8-.6,lw*1.8+.6,d5))*flat_*dense*land;",
    "  float fh=max(fwidth(h),1e-5);",
    "  float inside=smoothstep(-.7,.7,(h-SEA)/fh);",
    // one inline contour inside the glyphs
    "  float inl=(1.-smoothstep(lw*1.1-.6,lw*1.1+.6,abs(h-.688)/fh))*smoothstep(.0008,.004,fh);",
    "  vec2 g=vec2(dFdx(hh),dFdy(hh))/STEP;",
    "  float shade=clamp((g.y-g.x)*2.4,-1.,1.)*land;",       // light from the top left
    "  float near=smoothstep(.16,.5,hm);",
    "  vec3 col=uBg+shade*uRelief;",
    "  col=mix(col,uAccent,near*near*uGlow);",
    "  vec3 lc=mix(uLine,uAccent,clamp(uHeat*.9+near*near*.55,0.,1.));",
    "  float la=clamp(line*uLineA+index*uIndexA,0.,1.);",
    "  col=mix(col,lc,la);",
    "  vec3 fc=mix(uFill,mix(uBg,uAccent,uHeat),inl*uEngrave);",
    "  float rim=(1.-smoothstep(.5,2.4*uDpr,abs(h-SEA)/fh))*uHeat;",
    "  col=mix(col,fc,inside);",
    "  col=mix(col,uAccent,rim*.85);",
    "  col+=(hash(gl_FragCoord.xy+fract(uTime*.37)*91.)-.5)*uGrain;",
    "  vec2 q=uv-.5;col*=1.-uVig*smoothstep(.25,.85,dot(q,q)*1.6);",
    "  outColor=vec4(col,1.);",
    "}"
  ].join("\n");

  function hex(c) {
    c = String(c).trim().replace("#", "");
    if (c.length === 3) c = c[0] + c[0] + c[1] + c[1] + c[2] + c[2];
    var n = parseInt(c, 16);
    return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
  }
  var NUM = ["lineA", "indexA", "relief", "glow", "grain", "vig", "engrave"], COL = ["bg", "line", "fill", "accent"];
  function rgb(c) { return "rgb(" + Math.round(c[0] * 255) + "," + Math.round(c[1] * 255) + "," + Math.round(c[2] * 255) + ")"; }
  function ss(a, b, x) { var t = (x - a) / (b - a); t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); }

  /* ---- renderer 1: WebGL2 (the full look) ----------------------------------- */
  function glRenderer(gl, canvas) {
    function shader(type, src) {
      var s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || "shader");
      return s;
    }
    var prog = gl.createProgram();
    gl.attachShader(prog, shader(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || "link");
    gl.useProgram(prog);
    var U = {};
    ["uA", "uB", "uRes", "uSize", "uPointer", "uCenter", "uMix", "uTime", "uHeat", "uZoom", "uDpr", "uPointerAmp", "uDrift",
      "uLineA", "uIndexA", "uRelief", "uGlow", "uGrain", "uVig", "uEngrave", "uBg", "uLine", "uFill", "uAccent"
    ].forEach(function (n) { U[n] = gl.getUniformLocation(prog, n); });
    var vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    var loc = gl.getAttribLocation(prog, "a");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    function makeTex() {
      var t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    }
    var texA = makeTex(), texB = makeTex(), have = 0, gw = 0, gh = 0;
    function put(tex, buf, w, h) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, w, h, 0, gl.RG, gl.FLOAT, buf);
    }
    return {
      kind: "webgl2", continuous: true,
      size: function (cw, ch) {
        var dpr = Math.min(window.devicePixelRatio || 1, 2), W = Math.round(cw * dpr), Hh = Math.round(ch * dpr);
        if (canvas.width !== W || canvas.height !== Hh) { canvas.width = W; canvas.height = Hh; }
      },
      reset: function () { have = 0; },
      upload: function (buf, w, h) {
        gw = w; gh = h;
        if (!have) { put(texA, buf, w, h); put(texB, buf, w, h); }
        else { var sw = texA; texA = texB; texB = sw; put(texB, buf, w, h); }   // the newest field is always B
        have++;
      },
      clear: function (t) {
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clearColor(t.bg[0], t.bg[1], t.bg[2], 1); gl.clear(gl.COLOR_BUFFER_BIT);
      },
      draw: function (s) {
        var t = s.theme;
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texA);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texB);
        gl.uniform1i(U.uA, 0); gl.uniform1i(U.uB, 1);
        gl.uniform2f(U.uRes, canvas.width, canvas.height);
        gl.uniform2f(U.uSize, gw, gh);
        gl.uniform2f(U.uCenter, 0.5, s.cy);
        gl.uniform2f(U.uPointer, (s.ptr.u - 0.5) / s.zoom + 0.5, (s.ptr.v - s.cy) / s.zoom + s.cy);
        gl.uniform1f(U.uMix, s.mix);
        gl.uniform1f(U.uTime, s.clock);
        gl.uniform1f(U.uHeat, s.heat);
        gl.uniform1f(U.uZoom, s.zoom);
        gl.uniform1f(U.uDpr, canvas.width / Math.max(1, canvas.clientWidth));
        gl.uniform1f(U.uPointerAmp, s.ptr.amp);
        gl.uniform1f(U.uDrift, s.motion ? 0.22 : 0);
        gl.uniform1f(U.uLineA, t.lineA); gl.uniform1f(U.uIndexA, t.indexA);
        gl.uniform1f(U.uRelief, t.relief); gl.uniform1f(U.uGlow, t.glow);
        gl.uniform1f(U.uGrain, t.grain); gl.uniform1f(U.uVig, t.vig);
        gl.uniform1f(U.uEngrave, t.engrave);
        gl.uniform3fv(U.uBg, t.bg); gl.uniform3fv(U.uLine, t.line);
        gl.uniform3fv(U.uFill, t.fill); gl.uniform3fv(U.uAccent, t.accent);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    };
  }

  /* ---- renderer 2: plain 2D canvas, for browsers with WebGL2 turned off ----------
   * The same picture computed on the CPU at reduced resolution (the browser scales
   * it up): contour lines, filled letters, inline contour and the training glow.
   * No drifting lines or pointer hill; it only redraws when the field changes. */
  function cpuRenderer(ctx, canvas) {
    var img = null, Hs = null, Ms = null, W = 0, Hh = 0, buf = null, gw = 0, gh = 0;
    return {
      kind: "canvas2d", continuous: false,
      size: function (cw, ch) {
        var k = Math.min(1, Math.sqrt(300000 / Math.max(1, cw * ch)));
        var nW = Math.max(2, Math.round(cw * k)), nH = Math.max(2, Math.round(ch * k));
        if (nW === W && nH === Hh) return;
        W = nW; Hh = nH; canvas.width = W; canvas.height = Hh;
        img = ctx.createImageData(W, Hh); Hs = new Float32Array(W * Hh); Ms = new Float32Array(W * Hh);
      },
      reset: function () { buf = null; },
      upload: function (b, w, h) { buf = b; gw = w; gh = h; },
      clear: function (t) { ctx.fillStyle = rgb(t.bg); ctx.fillRect(0, 0, canvas.width, canvas.height); },
      draw: function (s) {
        if (!buf || !img) { this.clear(s.theme); return; }
        var t = s.theme, x, y, i;
        // pass 1: both channels at every pixel (bilinear), through the scroll zoom
        for (y = 0; y < Hh; y++) {
          var fy = (((y + 0.5) / Hh - s.cy) / s.zoom + s.cy) * gh - 0.5;
          if (fy < 0) fy = 0; else if (fy > gh - 1) fy = gh - 1;
          var y0 = fy | 0, y1 = y0 + 1 < gh ? y0 + 1 : y0, ay = fy - y0;
          for (x = 0; x < W; x++) {
            var fx = (((x + 0.5) / W - 0.5) / s.zoom + 0.5) * gw - 0.5;
            if (fx < 0) fx = 0; else if (fx > gw - 1) fx = gw - 1;
            var x0 = fx | 0, x1 = x0 + 1 < gw ? x0 + 1 : x0, ax = fx - x0;
            var a = (y0 * gw + x0) * 2, b = (y0 * gw + x1) * 2, c = (y1 * gw + x0) * 2, d = (y1 * gw + x1) * 2;
            var w00 = (1 - ax) * (1 - ay), w10 = ax * (1 - ay), w01 = (1 - ax) * ay, w11 = ax * ay;
            i = y * W + x;
            Hs[i] = buf[a] * w00 + buf[b] * w10 + buf[c] * w01 + buf[d] * w11;
            Ms[i] = buf[a + 1] * w00 + buf[b + 1] * w10 + buf[c + 1] * w01 + buf[d + 1] * w11;
          }
        }
        // pass 2: colour, mirroring the WebGL shader
        var px = img.data, STEP = 0.04, SEA = 0.6, lw = 0.55, heat = s.heat;
        var bg = t.bg, ln = t.line, fl = t.fill, ac = t.accent;
        var hb0 = bg[0] + (ac[0] - bg[0]) * heat, hb1 = bg[1] + (ac[1] - bg[1]) * heat, hb2 = bg[2] + (ac[2] - bg[2]) * heat;
        for (y = 0; y < Hh; y++) {
          for (x = 0; x < W; x++) {
            i = y * W + x;
            var ix = x > 0 ? i - 1 : i + 1, iy = y > 0 ? i - W : i + W;
            var h = Hs[i], hm = Ms[i];
            var fw = (Math.abs(hm - Ms[ix]) + Math.abs(hm - Ms[iy])) / STEP; if (fw < 1e-4) fw = 1e-4;
            var fh = Math.abs(h - Hs[ix]) + Math.abs(h - Hs[iy]); if (fh < 1e-5) fh = 1e-5;
            var land = 1 - ss(0.43, 0.49, hm), lvl = hm / STEP;
            var d1 = Math.abs(lvl - 0.5 - Math.floor(lvl - 0.5) - 0.5) / fw;
            var l5 = lvl / 5 - 0.5, d5 = Math.abs(l5 - Math.floor(l5) - 0.5) * 5 / fw;
            var gate = ss(0.0012, 0.005, fw) * (1 - ss(0.3, 0.85, fw)) * land;
            var la = (1 - ss(lw - 0.6, lw + 0.6, d1)) * gate * t.lineA + (1 - ss(lw * 1.8 - 0.6, lw * 1.8 + 0.6, d5)) * gate * t.indexA;
            if (la > 1) la = 1;
            var near = ss(0.16, 0.5, hm), g = near * near * t.glow;
            var lm = heat * 0.9 + near * near * 0.55; if (lm > 1) lm = 1;
            var r = bg[0] + (ac[0] - bg[0]) * g, gg = bg[1] + (ac[1] - bg[1]) * g, bb = bg[2] + (ac[2] - bg[2]) * g;
            r += (ln[0] + (ac[0] - ln[0]) * lm - r) * la; gg += (ln[1] + (ac[1] - ln[1]) * lm - gg) * la; bb += (ln[2] + (ac[2] - ln[2]) * lm - bb) * la;
            var inside = ss(-0.7, 0.7, (h - SEA) / fh);
            if (inside > 0) {
              var inl = (1 - ss(lw * 1.1 - 0.6, lw * 1.1 + 0.6, Math.abs(h - 0.688) / fh)) * ss(0.0008, 0.004, fh) * t.engrave;
              r += (fl[0] + (hb0 - fl[0]) * inl - r) * inside; gg += (fl[1] + (hb1 - fl[1]) * inl - gg) * inside; bb += (fl[2] + (hb2 - fl[2]) * inl - bb) * inside;
            }
            if (heat > 0.01) {
              var rim = (1 - ss(0.5, 2.4, Math.abs(h - SEA) / fh)) * heat * 0.85;
              r += (ac[0] - r) * rim; gg += (ac[1] - gg) * rim; bb += (ac[2] - bb) * rim;
            }
            var o = i * 4;
            px[o] = r * 255; px[o + 1] = gg * 255; px[o + 2] = bb * 255; px[o + 3] = 255;
          }
        }
        ctx.putImageData(img, 0, 0);
      }
    };
  }

  function Field(canvas, opts) {
    opts = opts || {};
    var motion = opts.motion !== false, coarse = !!opts.coarse;
    var fam = opts.font || 'Anton, "Arial Narrow", Impact, sans-serif';
    var base = opts.base || "js/field/";
    var self = this;

    // What is running, and why, for the ?debug readout and the console.
    var status = window.GUNR_FIELD_STATUS = { renderer: "none", trainer: "none", notes: [] };
    // Testing aid: ?force=2d and/or ?force=page exercise the fallbacks on any machine.
    var force = (/[?&]force=([a-z0-9,]+)/.exec(location.search) || [])[1] || "";
    function note(s) {
      status.notes.push(s);
      if (window.console) console.info("[field] " + s);
      if (opts.onStatus) opts.onStatus(status);
    }

    /* ---- pick a renderer --------------------------------------------------- */
    var R = null;
    try {
      var gl = force.indexOf("2d") >= 0 ? null : canvas.getContext("webgl2", { antialias: false, alpha: false, depth: false, stencil: false, powerPreference: "high-performance" });
      if (gl) R = glRenderer(gl, canvas);
      else note("WebGL2 is unavailable in this browser");
    } catch (e) { note("WebGL2 failed: " + (e && e.message)); }
    if (!R) {
      // A canvas keeps whatever context it first gave out, so 2D needs a fresh one.
      var fresh = canvas.cloneNode(false);
      if (canvas.parentNode) canvas.parentNode.replaceChild(fresh, canvas);
      canvas = fresh;
      var c2 = canvas.getContext("2d");
      if (!c2) throw new Error("no canvas rendering available");
      R = cpuRenderer(c2, canvas);
      note("drawing with the 2D canvas fallback");
    }
    status.renderer = R.kind;

    /* ---- state ------------------------------------------------------------- */
    var grid = null, text = null, layout = null, drawing = null, have = 0, lastBuf = null;
    var mixStart = 0, mixDur = 60, lastFieldAt = 0, dirty = true, lastCpu = 0;
    var visible = true, raf = 0, clock = 0, lastT = 0;
    var heat = 0, heatT = 1, zoom = 1, centerY = 0.5;
    var ptr = { u: 0.5, v: 0.5, tu: 0.5, tv: 0.5, amp: 0, tamp: 0, at: 0 };
    var theme = null, themeT = null, lost = false;
    var stats = { step: 0, loss: 1, sps: 0, state: "init", params: 0 };
    var raster = null, seed = (Math.random() * 4294967295) >>> 0;

    /* ---- the trainer: a Web Worker, or the same script on the page ---------- */
    var trainer = null, readySeen = false, readyT = 0, pageMode = false;
    function send(m, transfer) { if (trainer) trainer.post(m, transfer); }
    function onTrainer(ev) {
      var m = ev.data;
      if (m.type === "hello") { readySeen = true; clearTimeout(readyT); return; }
      if (m.type === "ready") {
        readySeen = true; clearTimeout(readyT);
        stats.params = m.params;
        if (opts.onReady) opts.onReady(m);
      } else if (m.type === "field") {
        if (!grid || m.w !== grid.gw || m.h !== grid.gh || lost) return;
        var now = performance.now();
        R.upload(m.buf, m.w, m.h);
        if (have) mixDur = Math.min(140, Math.max(34, now - lastFieldAt));
        mixStart = now; lastFieldAt = now; have++; dirty = true;
        lastBuf = m.buf;
        stats.step = m.step; stats.loss = m.loss; stats.sps = m.sps; stats.state = m.state;
        heatT = m.state === "training" ? Math.min(1, Math.max(0, (Math.sqrt(m.loss) - 0.018) / 0.15)) : 0;
        if (opts.onStats) opts.onStats(stats);
        request();
      }
    }
    function fail(why) {
      note(why);
      lost = true; status.trainer = "none";
      if (opts.onFail) opts.onFail(why);
    }
    function startPage(why) {
      if (pageMode) return;
      pageMode = true; clearTimeout(readyT);
      note(why + "; training on the page instead");
      trainer = null; status.trainer = "loading";
      var go = function () {
        if (!window.GUNR_TRAINER) { fail("the trainer script did not load"); return; }
        window.GUNR_TRAINER.onmessage = onTrainer;
        trainer = { post: function (m) { window.GUNR_TRAINER.post(m); } };
        status.trainer = "page";
        if (opts.onStatus) opts.onStatus(status);
        grid = null; resize();                       // re-initialise with page-thread settings
      };
      if (window.GUNR_TRAINER) { go(); return; }
      var s = document.createElement("script");
      s.src = base + "trainer.js";
      s.onload = go;
      s.onerror = function () { fail("the trainer script was blocked"); };
      document.head.appendChild(s);
    }
    function startWorker() {
      var w;
      if (!window.Worker || force.indexOf("page") >= 0) { startPage(window.Worker ? "forced page mode" : "Web Workers are unavailable"); return; }
      try { w = new Worker(base + "trainer.js"); }
      catch (e) { startPage("the Web Worker was blocked"); return; }
      w.onmessage = onTrainer;
      w.onerror = function (e) {
        if (e && e.preventDefault) e.preventDefault();
        try { w.terminate(); } catch (x) { /* ignore */ }
        startPage("the Web Worker stopped with an error");
      };
      trainer = { post: function (m, t) { w.postMessage(m, t); } };
      w.postMessage({ type: "hello" });
      status.trainer = "worker";
      // Some blockers swallow worker scripts without an error event.
      readyT = setTimeout(function () {
        if (readySeen) return;
        try { w.terminate(); } catch (x) { /* ignore */ }
        startPage("the Web Worker never answered");
      }, 6000);
    }

    /* ---- words or a drawing -> mask ---------------------------------------- */
    function rasterize(W, Hh) {
      var cv = raster || (raster = document.createElement("canvas"));
      cv.width = W; cv.height = Hh;
      var ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, Hh);
      ctx.fillStyle = "#fff"; ctx.strokeStyle = "#fff";
      var i;
      if (drawing) {
        // Strokes are in 0..1 page coordinates; thick, round, like a marker.
        ctx.lineCap = "round"; ctx.lineJoin = "round";
        ctx.lineWidth = Math.max(4, Math.min(W, Hh) * 0.05);
        drawing.forEach(function (st) {
          if (!st || !st.length) return;
          ctx.beginPath();
          ctx.moveTo(st[0][0] * W, st[0][1] * Hh);
          if (st.length === 1) ctx.lineTo(st[0][0] * W + 0.1, st[0][1] * Hh);
          for (var k = 1; k < st.length; k++) ctx.lineTo(st[k][0] * W, st[k][1] * Hh);
          ctx.stroke();
        });
      } else {
        var lines = text, lay = layout;
        ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
        var REF = 200;
        ctx.font = "400 " + REF + "px " + fam;
        var cap = ctx.measureText("H").actualBoundingBoxAscent || REF * 0.72;
        // Each line is set to the same width (poster style), within a height cap.
        var maxS = Hh * lay.maxCap / cap;
        var sc = lines.map(function (ln) { return Math.min(W * lay.fitW / Math.max(1, ctx.measureText(ln).width), maxS); });
        var total = 0;
        for (i = 0; i < sc.length; i++) total += cap * sc[i] + (i ? lay.gap * cap * Math.min(sc[i], sc[i - 1]) : 0);
        var k2 = Math.min(1, Hh * lay.fitH / total), y = lay.cy * Hh - total * k2 / 2;
        for (i = 0; i < lines.length; i++) {
          var s = sc[i] * k2;
          if (i) y += lay.gap * cap * Math.min(s, sc[i - 1] * k2);
          y += cap * s;
          ctx.font = "400 " + (REF * s) + "px " + fam;
          ctx.fillText(lines[i], lay.cx * W, y);
        }
      }
      var img = ctx.getImageData(0, 0, W, Hh).data, mask = new Uint8Array(W * Hh);
      for (i = 0; i < mask.length; i++) mask[i] = img[i * 4] > 110 ? 1 : 0;
      return mask;
    }
    function sendMask() {
      if (!grid || (!text && !drawing)) return;
      var S = coarse || pageMode ? 2 : 3, W = grid.gw * S, Hh = grid.gh * S;
      var mask = rasterize(W, Hh);
      send({ type: "mask", mask: mask, W: W, Hh: Hh, S: S, gw: grid.gw, gh: grid.gh }, [mask.buffer]);
    }

    /* ---- sizing ------------------------------------------------------------ */
    var sizeTries = 0;
    function resize() {
      var r = canvas.getBoundingClientRect(), cw = r.width, ch = r.height;
      if (cw < 2 || ch < 2) {                       // not laid out (or hidden) yet: try again shortly
        if (sizeTries++ < 40) setTimeout(resize, 250);
        return;
      }
      sizeTries = 0;
      R.size(cw, ch);
      var asp = cw / ch;
      if (trainer && (!grid || Math.abs(asp / grid.asp - 1) > 0.08)) {
        // On the page thread every evaluation competes with scrolling: smaller grid, short slices.
        var N = pageMode ? 42000 : coarse ? 84000 : 96000;
        var gw = Math.max(96, Math.round(Math.sqrt(N * asp))), gh = Math.max(96, Math.round(gw / asp));
        grid = { gw: gw, gh: gh, asp: asp };
        have = 0; lastBuf = null; R.reset();
        send({ type: "init", cfg: {
          gw: gw, gh: gh, levels: 7, hidden: 16, batch: pageMode ? 768 : coarse ? 1024 : 1536,
          stepsPerFrame: 3, instant: !motion, seed: seed,
          budget: pageMode ? 6 : 15, postEvery: pageMode ? 140 : 0, tick: pageMode ? 45 : 33
        } });
        sendMask();
      }
      dirty = true;
      request();
    }

    /* ---- draw -------------------------------------------------------------- */
    function lerpTheme(k) {
      var done = true, i, j;
      for (i = 0; i < COL.length; i++) for (j = 0; j < 3; j++) {
        var c = theme[COL[i]], d = themeT[COL[i]][j] - c[j];
        if (Math.abs(d) > 0.002) { c[j] += d * k; done = false; } else c[j] = themeT[COL[i]][j];
      }
      for (i = 0; i < NUM.length; i++) {
        var dn = themeT[NUM[i]] - theme[NUM[i]];
        if (Math.abs(dn) > 0.001) { theme[NUM[i]] += dn * k; done = false; } else theme[NUM[i]] = themeT[NUM[i]];
      }
      return done;
    }
    var frameState = { theme: null, heat: 0, zoom: 1, cy: 0.5, mix: 1, clock: 0, ptr: ptr, motion: motion };
    function draw(now) {
      var dt = Math.min(0.05, lastT ? (now - lastT) / 1000 : 0.016);
      lastT = now;
      if (motion) clock += dt;
      var settled = true;
      heat += (heatT - heat) * Math.min(1, dt * 5);
      if (Math.abs(heatT - heat) > 0.004) { settled = false; dirty = true; }
      if (now - ptr.at > 2600) ptr.tamp = 0;
      ptr.u += (ptr.tu - ptr.u) * Math.min(1, dt * 16);
      ptr.v += (ptr.tv - ptr.v) * Math.min(1, dt * 16);
      ptr.amp += (ptr.tamp - ptr.amp) * Math.min(1, dt * 5);
      if (R.continuous && (Math.abs(ptr.tamp - ptr.amp) > 0.004 || Math.abs(ptr.tu - ptr.u) > 0.0005 || Math.abs(ptr.tv - ptr.v) > 0.0005)) settled = false;
      if (theme && themeT && !lerpTheme(Math.min(1, dt * 7))) { settled = false; dirty = true; }
      var mix = Math.min(1, (now - mixStart) / mixDur);
      if (mix < 1 && R.continuous) settled = false;
      if (!theme) return settled;
      if (!have) { R.clear(theme); return settled; }  // nothing learned yet: the page colour, not black
      var fs = frameState;
      fs.theme = theme; fs.heat = heat; fs.zoom = zoom; fs.cy = centerY; fs.mix = mix; fs.clock = clock;
      if (R.continuous) R.draw(fs);
      else if (dirty) {
        // The CPU renderer is expensive: at most ~10 redraws a second while training.
        if (now - lastCpu >= 100) { R.draw(fs); dirty = false; lastCpu = now; }
        else settled = false;
      }
      return settled;
    }
    function frame(now) {
      raf = 0;
      if (!visible || document.hidden || lost) return;
      var settled = draw(now);
      if ((motion && R.continuous) || !settled || dirty) raf = requestAnimationFrame(frame);
    }
    function request() { if (!raf && visible && !document.hidden && !lost) raf = requestAnimationFrame(frame); }

    /* ---- events ------------------------------------------------------------ */
    function onPointer(e) {
      var r = canvas.getBoundingClientRect();
      if (r.width < 2 || !motion || !R.continuous) return;   // the pointer hill is motion, WebGL only
      ptr.tu = (e.clientX - r.left) / r.width; ptr.tv = (e.clientY - r.top) / r.height;
      if (ptr.amp < 0.02 && !ptr.tamp) { ptr.u = ptr.tu; ptr.v = ptr.tv; }
      ptr.tamp = 1; ptr.at = performance.now();
      request();
    }
    window.addEventListener("pointermove", onPointer, { passive: true });
    window.addEventListener("pointerdown", onPointer, { passive: true });
    document.addEventListener("visibilitychange", function () {
      send({ type: document.hidden || !visible ? "pause" : "resume" });
      lastT = 0; request();
    });
    canvas.addEventListener("webglcontextlost", function (e) {
      e.preventDefault(); lost = true;
      send({ type: "pause" });
      fail("the WebGL context was lost");
    }, false);
    canvas.addEventListener("webglcontextrestored", function () { location.reload(); }, false);

    /* ---- API --------------------------------------------------------------- */
    function toTheme(t) {
      var o = {};
      COL.forEach(function (k) { o[k] = hex(t[k]); });
      NUM.forEach(function (k) { o[k] = +t[k] || 0; });
      return o;
    }
    this.canvas = function () { return canvas; };
    this.status = status;
    this.setText = function (lines, lay) {
      lay = lay || {};
      drawing = null;
      text = (Array.isArray(lines) ? lines : [lines]).map(function (s) { return String(s); }).filter(Boolean);
      layout = {
        cx: lay.cx == null ? 0.5 : lay.cx, cy: lay.cy == null ? 0.5 : lay.cy,
        fitW: lay.fitW || 0.86, fitH: lay.fitH || 0.56, maxCap: lay.maxCap || 0.42, gap: lay.gap == null ? 0.2 : lay.gap
      };
      sendMask();
    };
    // Learn a sketch instead of words: an array of strokes, each [[x, y], ...] in 0..1.
    this.setDrawing = function (strokes) {
      if (!strokes || !strokes.length) return;
      drawing = strokes; text = null;
      sendMask();
    };
    this.perturb = function (amount) { send({ type: "perturb", amount: amount || 1 }); };
    this.setTheme = function (t, instant) {
      themeT = toTheme(t);
      if (!theme || instant) theme = toTheme(t);
      dirty = true;
      request();
    };
    this.setCamera = function (z, cy) {
      z = z || 1;
      if (z === zoom && (cy == null || cy === centerY)) return;
      zoom = z; if (cy != null) centerY = cy;
      dirty = true; request();
    };
    this.setVisible = function (on) {
      on = !!on;
      if (on === visible) return;
      visible = on; lastT = 0;
      send({ type: on && !document.hidden ? "resume" : "pause" });
      dirty = true; request();
    };
    this.heightAt = function (u, v) {
      if (!lastBuf || !grid) return null;
      u = (u - 0.5) / zoom + 0.5; v = (v - centerY) / zoom + centerY;   // screen -> field, as the shader does
      var x = Math.min(grid.gw - 1, Math.max(0, Math.floor(u * grid.gw)));
      var y = Math.min(grid.gh - 1, Math.max(0, Math.floor(v * grid.gh)));
      return lastBuf[(y * grid.gw + x) * 2];
    };
    this.resize = resize;
    this.stats = stats;
    this.grid = function () { return grid; };

    // Follow the canvas box (orientation changes, late layout, URL-bar resizes).
    var rzT = 0;
    function onBox() { clearTimeout(rzT); rzT = setTimeout(resize, 120); }
    if (window.ResizeObserver) new ResizeObserver(onBox).observe(canvas);
    else window.addEventListener("resize", onBox);
    startWorker();
    resize();
    void self;
  }

  window.GUNR_FIELD = {
    create: function (canvas, opts) {
      try { return new Field(canvas, opts); }
      catch (e) {
        window.GUNR_FIELD_STATUS = { renderer: "none", trainer: "none", notes: [String(e && e.message)] };
        if (window.console) console.warn("[field] unavailable:", e && e.message);
        return null;
      }
    }
  };
})();
