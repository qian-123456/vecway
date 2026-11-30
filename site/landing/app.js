/* Vecway Production Site — Interactive Flow Field, Live Theme Switcher & Feature Gallery */
(function () {
  "use strict";

  const THEME_STORAGE_KEY = "vecway.site.theme";
  const payloadEl = document.getElementById("site-payload");
  const PAYLOAD = payloadEl ? JSON.parse(payloadEl.textContent || "{}") : {};

  const reducedMotionQuery = window.matchMedia
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : { matches: false };
  const darkMediaQuery = window.matchMedia
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : { matches: false };

  function isReducedMotion() {
    return Boolean(reducedMotionQuery && reducedMotionQuery.matches);
  }

  function resolvePageMode() {
    const explicit = document.documentElement.getAttribute("data-theme");
    if (explicit === "light" || explicit === "dark") return explicit;
    return darkMediaQuery.matches ? "dark" : "light";
  }

  function setPageMode(mode, persist) {
    document.documentElement.setAttribute("data-theme", mode);
    if (persist) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, mode);
      } catch (_) {
        /* ignore */
      }
    }
  }

  /* Vector Flow Field Palettes synced 1:1 with Vecway's official built-in themes */
  const VECTOR_PALETTES = {
    "vecway-dark": {
      mode: "dark",
      bg: "#0B0C0E",
      grid: "rgba(236, 237, 240, 0.21)",
      activeVector: "rgba(242, 243, 245, 0.84)",
      routes: ["#ECEDF0", "#5AD48A", "#72B4EB", "#EAB958"]
    },
    "vecway-light": {
      mode: "light",
      bg: "#F6F6F8",
      grid: "rgba(20, 21, 24, 0.17)",
      activeVector: "rgba(20, 21, 24, 0.78)",
      routes: ["#18191D", "#176B40", "#1E5E96", "#935305"]
    },
    "tokyo-night": {
      mode: "dark",
      bg: "#11121A",
      grid: "rgba(122, 162, 247, 0.22)",
      activeVector: "rgba(200, 211, 245, 0.86)",
      routes: ["#7AA2F7", "#9ECE6A", "#BB9AF7", "#E0AF68"]
    },
    "sakura": {
      mode: "light",
      bg: "#FAF1F4",
      grid: "rgba(181, 40, 90, 0.17)",
      activeVector: "rgba(181, 40, 90, 0.78)",
      routes: ["#B5285A", "#196B48", "#235BB5", "#8F5206"]
    },
    "appearance-dark": {
      mode: "dark",
      bg: "#0D0E12",
      grid: "rgba(234, 185, 88, 0.20)",
      activeVector: "rgba(242, 243, 245, 0.80)",
      routes: ["#EAB958", "#72B4EB", "#5AD48A", "#ECEDF0"]
    },
    "appearance-light": {
      mode: "light",
      bg: "#F6F5F1",
      grid: "rgba(147, 83, 5, 0.16)",
      activeVector: "rgba(24, 25, 29, 0.78)",
      routes: ["#935305", "#1E5E96", "#176B40", "#18191D"]
    }
  };

  function getVectorPalette(themeId, pageMode) {
    if (themeId === "appearance") {
      return pageMode === "light" ? VECTOR_PALETTES["appearance-light"] : VECTOR_PALETTES["appearance-dark"];
    }
    return VECTOR_PALETTES[themeId] || (pageMode === "light" ? VECTOR_PALETTES["vecway-light"] : VECTOR_PALETTES["vecway-dark"]);
  }

  /* =========================================================================
     Crossfading Retina <picture> Player (2572x1582 WebP primary + PNG fallback)
     ========================================================================= */
  function createShotPlayer(containerEl) {
    if (!containerEl) return { setShot: function () {} };

    const existing = containerEl.querySelector(".shot-layer");
    const layers = [];

    function makeLayer() {
      const layer = document.createElement("div");
      layer.className = "shot-layer";
      const pic = document.createElement("picture");
      const srcWebp = document.createElement("source");
      srcWebp.type = "image/webp";
      const img = document.createElement("img");
      img.width = 2572;
      img.height = 1582;
      img.decoding = "async";
      pic.appendChild(srcWebp);
      pic.appendChild(img);
      layer.appendChild(pic);
      containerEl.appendChild(layer);
      return { layer: layer, srcWebp: srcWebp, img: img };
    }

    let activeIdx = -1;
    let currentKey = "";
    let seq = 0;

    if (existing) {
      const srcWebp = existing.querySelector("source");
      const img = existing.querySelector("img");
      layers.push({ layer: existing, srcWebp: srcWebp, img: img });
      activeIdx = 0;
      const initSrc = (img && img.getAttribute("src")) || "";
      const m = initSrc.match(/\/([^/]+)\.(png|webp)$/);
      if (m) currentKey = m[1];
    }

    function bindImg(target, webp, png, altText) {
      target.img.onerror = function () {
        if (target.img.dataset.triedPng === "1") return;
        target.img.dataset.triedPng = "1";
        target.srcWebp.removeAttribute("srcset");
        target.img.src = png;
      };
      target.img.dataset.triedPng = "0";
      target.srcWebp.setAttribute("srcset", webp);
      target.img.src = png;
      target.img.alt = altText || "Vecway desktop workbench screenshot";
    }

    function setShot(shotKey, altText, immediate) {
      if (!shotKey) return;
      if (shotKey === currentKey && activeIdx !== -1) return;
      currentKey = shotKey;
      seq += 1;
      const mySeq = seq;

      const webp = "/assets/shots/" + shotKey + ".webp";
      const png = "/assets/shots/" + shotKey + ".png";

      if (layers.length === 0) {
        layers.push(makeLayer());
        activeIdx = 0;
        layers[0].layer.classList.add("is-active");
      }

      if (immediate && activeIdx >= 0) {
        const cur = layers[activeIdx];
        bindImg(cur, webp, png, altText);
        cur.layer.classList.add("is-active");
        return;
      }

      const nextIdx = activeIdx === -1 ? 0 : (activeIdx === 0 ? 1 : 0);
      if (!layers[nextIdx]) {
        layers[nextIdx] = makeLayer();
      }
      const target = layers[nextIdx];
      const prev = activeIdx >= 0 ? layers[activeIdx] : null;

      let activated = false;
      const activate = function () {
        if (activated || mySeq !== seq) return;
        activated = true;
        target.layer.classList.add("is-active");
        if (prev && prev !== target) prev.layer.classList.remove("is-active");
        activeIdx = nextIdx;
      };

      target.img.onload = activate;
      bindImg(target, webp, png, altText);

      if (target.img.complete && target.img.naturalWidth > 0) {
        activate();
      } else {
        setTimeout(activate, 180);
      }
    }

    return { setShot: setShot };
  }

  /* =========================================================================
     Full-Page Retina Canvas2D Flow Field + Luminous Workflow Streamlines
     (Surgical quiet-zone attenuation behind Section 03 #facts-list only)
     ========================================================================= */
  function initVectorField(initialPalette) {
    const canvas = document.getElementById("vector-canvas");
    if (!canvas) return { setPalette: function () {}, setActiveRoute: function () {} };
    const ctx = canvas.getContext("2d");
    if (!ctx) return { setPalette: function () {}, setActiveRoute: function () {} };

    const factsListEl = document.getElementById("facts-list");

    let width = window.innerWidth;
    let height = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let nodes = [];
    let palette = initialPalette;
    let currentRoute = 0;
    let routeBoost = 1.0;
    let factsListRect = null;

    const pointer = { x: width * 0.64, y: height * 0.34, active: false };

    function toBox(el, padX, padY) {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.bottom < -padY || r.top > height + padY) return null;
      return {
        left: r.left - padX,
        right: r.right + padX,
        top: r.top - padY,
        bottom: r.bottom + padY
      };
    }

    function updateQuietZones() {
      factsListRect = toBox(factsListEl, 22, 18);
    }

    function buildLattice() {
      nodes = [];
      const spacing = width < 760 ? 44 : 38;
      const cols = Math.ceil(width / spacing) + 1;
      const rows = Math.ceil(height / spacing) + 1;
      const ox = (width - (cols - 1) * spacing) * 0.5;
      const oy = (height - (rows - 1) * spacing) * 0.5;

      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          nodes.push({
            x: ox + c * spacing,
            y: oy + r * spacing,
            angle: -0.2,
            vel: 0,
            energy: 0
          });
        }
      }
    }

    function resize() {
      width = window.innerWidth;
      height = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      updateQuietZones();
      buildLattice();
    }
    resize();
    window.addEventListener("resize", resize, { passive: true });
    window.addEventListener("scroll", updateQuietZones, { passive: true });

    window.addEventListener("pointermove", function (e) {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      pointer.active = true;
    }, { passive: true });

    window.addEventListener("pointerleave", function () {
      pointer.active = false;
    }, { passive: true });

    function evalBezier(p0, p1, p2, p3, t) {
      const mt = 1 - t;
      const mt2 = mt * mt;
      const t2 = t * t;
      return {
        x: mt2 * mt * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t2 * t * p3.x,
        y: mt2 * mt * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t2 * t * p3.y
      };
    }

    function getRoutes() {
      const origin = { x: width * 0.02, y: height * 0.66 };
      const spreadY = [0.16, 0.34, 0.56, 0.78];
      return spreadY.map(function (yf, idx) {
        const p0 = origin;
        const p1 = { x: width * 0.36, y: height * (0.68 + (yf - 0.52) * 0.24) };
        const p2 = { x: width * 0.68, y: height * yf };
        const p3 = { x: width * 0.99, y: height * (yf + (idx - 1.5) * 0.02) };
        return { p0: p0, p1: p1, p2: p2, p3: p3 };
      });
    }

    function shortestAngleDelta(from, to) {
      let d = (to - from + Math.PI) % (Math.PI * 2) - Math.PI;
      if (d < -Math.PI) d += Math.PI * 2;
      return d;
    }

    function inBox(x, y, box) {
      return Boolean(box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
    }

    const reduced = isReducedMotion();
    const startTs = performance.now();

    function frame(now) {
      const t = reduced ? 2.4 : (now - startTs) * 0.001;
      routeBoost += (1.0 - routeBoost) * 0.04;

      ctx.fillStyle = palette.bg;
      ctx.fillRect(0, 0, width, height);

      const routes = getRoutes();
      const activeSpline = routes[currentRoute] || routes[0];
      const activeTargetY = activeSpline.p2.y;
      const isLight = palette.mode === "light";

      const influenceR = 220;
      const lenBase = 11;

      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const nx = n.x / Math.max(width, 1);
        const ny = n.y / Math.max(height, 1);
        const branchBias = Math.atan2(activeTargetY - n.y, width * 0.78 - n.x) * 0.22;
        let targetAngle =
          Math.sin(nx * 3.1 + t * 0.40) * 0.26 +
          Math.cos(ny * 2.7 - t * 0.30) * 0.20 +
          branchBias;

        const inFacts = inBox(n.x, n.y, factsListRect);

        let prox = 0;
        if (pointer.active && !inFacts) {
          const dx = pointer.x - n.x;
          const dy = pointer.y - n.y;
          const dist = Math.hypot(dx, dy);
          if (dist < influenceR) {
            prox = 1 - dist / influenceR;
            const cursorAngle = Math.atan2(dy, dx);
            targetAngle = targetAngle + shortestAngleDelta(targetAngle, cursorAngle) * (prox * prox * 0.86);
          }
        }

        const diff = shortestAngleDelta(n.angle, targetAngle);
        if (reduced) {
          n.angle = targetAngle;
          n.energy = prox;
        } else {
          n.vel = n.vel * 0.78 + diff * 0.14;
          n.angle += n.vel;
          n.energy += (prox - n.energy) * 0.14;
        }

        const len = lenBase + n.energy * 7.5;
        const c = Math.cos(n.angle);
        const s = Math.sin(n.angle);
        const x0 = n.x - c * len * 0.45;
        const y0 = n.y - s * len * 0.45;
        const x1 = n.x + c * len * 0.55;
        const y1 = n.y + s * len * 0.55;

        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        if (inFacts) {
          ctx.save();
          ctx.globalAlpha = 0.20;
          ctx.strokeStyle = palette.grid;
          ctx.lineWidth = 0.8;
          ctx.stroke();
          ctx.restore();
        } else {
          ctx.strokeStyle = n.energy > 0.18 ? palette.activeVector : palette.grid;
          ctx.lineWidth = 0.85 + n.energy * 0.85;
          ctx.stroke();

          if (n.energy > 0.22) {
            ctx.beginPath();
            ctx.arc(x1, y1, 1.3 + n.energy * 0.8, 0, Math.PI * 2);
            ctx.fillStyle = palette.routes[currentRoute] || palette.activeVector;
            ctx.fill();
          }
        }
      }

      for (let r = 0; r < routes.length; r++) {
        const rt = routes[r];
        const isSel = r === currentRoute;
        const routeCol = palette.routes[r] || "#ECEDF0";

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(rt.p0.x, rt.p0.y);
        ctx.bezierCurveTo(rt.p1.x, rt.p1.y, rt.p2.x, rt.p2.y, rt.p3.x, rt.p3.y);
        ctx.strokeStyle = routeCol;
        ctx.globalAlpha = isSel ? (isLight ? 0.34 : 0.48) : (isLight ? 0.10 : 0.14);
        ctx.lineWidth = isSel ? 1.7 : 1.0;
        ctx.stroke();

        const pulseCount = isSel ? 3 : 1;
        const speed = isSel ? 0.22 * routeBoost : 0.09;
        for (let p = 0; p < pulseCount; p++) {
          const u = (t * speed + r * 0.23 + p / pulseCount) % 1;
          const pt = evalBezier(rt.p0, rt.p1, rt.p2, rt.p3, u);
          const ptTrail = evalBezier(rt.p0, rt.p1, rt.p2, rt.p3, Math.max(0, u - 0.045));

          if (!inBox(pt.x, pt.y, factsListRect)) {
            const grad = ctx.createLinearGradient(ptTrail.x, ptTrail.y, pt.x, pt.y);
            grad.addColorStop(0, "transparent");
            grad.addColorStop(1, routeCol);

            ctx.beginPath();
            ctx.moveTo(ptTrail.x, ptTrail.y);
            ctx.lineTo(pt.x, pt.y);
            ctx.strokeStyle = grad;
            ctx.globalAlpha = isSel ? (isLight ? 0.78 : 0.92) : 0.32;
            ctx.lineWidth = isSel ? 2.5 : 1.3;
            ctx.lineCap = "round";
            ctx.stroke();

            ctx.beginPath();
            ctx.arc(pt.x, pt.y, isSel ? 2.9 : 1.7, 0, Math.PI * 2);
            ctx.fillStyle = routeCol;
            ctx.globalAlpha = isSel ? (isLight ? 0.85 : 0.95) : 0.40;
            ctx.fill();
          }
        }
        ctx.restore();
      }

      if (!reduced) {
        requestAnimationFrame(frame);
      }
    }

    requestAnimationFrame(frame);

    return {
      setPalette: function (nextPal) {
        palette = nextPal;
        if (reduced) requestAnimationFrame(frame);
      },
      setActiveRoute: function (idx) {
        currentRoute = idx;
        routeBoost = 2.0;
        if (reduced) requestAnimationFrame(frame);
      },
      refreshZones: function () {
        updateQuietZones();
        if (reduced) requestAnimationFrame(frame);
      }
    };
  }

  /* =========================================================================
     State Initialization & Wiring
     ========================================================================= */
  let currentMode = resolvePageMode();
  let activeThemeId = currentMode === "light" ? "vecway-light" : "vecway-dark";
  let activeRouteIdx = 0;
  let activeFeatureIdx = 0;
  let activeFactIdx = 0;
  const activeSubViewIdxByFeature = {};

  const themes = PAYLOAD.themes || [];
  const scenarios = PAYLOAD.scenarios || [];
  const features = PAYLOAD.features || [];
  const facts = PAYLOAD.facts || [];

  const field = initVectorField(getVectorPalette(activeThemeId, currentMode));
  const heroPlayer = createShotPlayer(document.getElementById("hero-shot-stage"));
  const beyondPlayer = createShotPlayer(document.getElementById("beyond-shot-stage"));
  const factsPlayer = createShotPlayer(document.getElementById("facts-shot-stage"));

  function findTheme(id) {
    return themes.find(function (t) { return t.id === id; }) || themes[0];
  }

  function resolveFeatureShotKey(feat, mode) {
    if (!feat) return "";
    if (mode === "light") {
      return feat.shotLight || feat.shotDark || feat.shotKey || "";
    }
    return feat.shotDark || feat.shotKey || feat.shotLight || "";
  }

  function updateRouteConsole(idx) {
    activeRouteIdx = idx;
    const sc = scenarios[idx];
    if (!sc) return;

    const pal = getVectorPalette(activeThemeId, currentMode);
    const routeCol = pal.routes[idx] || "#5AD48A";
    const consoleEl = document.getElementById("route-console");
    if (consoleEl) consoleEl.style.setProperty("--route-accent", routeCol);

    const idxEl = document.getElementById("console-index");
    if (idxEl) idxEl.textContent = "0" + (idx + 1) + " / 0" + scenarios.length;

    const elSig = document.getElementById("val-signal");
    const elRule = document.getElementById("val-rule");
    const elTgt = document.getElementById("val-target");
    const elLat = document.getElementById("val-latency");
    if (elSig) elSig.textContent = sc.signal;
    if (elRule) elRule.textContent = sc.rule;
    if (elTgt) elTgt.textContent = sc.outcome;
    if (elLat) elLat.textContent = sc.latency;

    const tabBtns = document.querySelectorAll("#route-tabs .route-tab-btn");
    tabBtns.forEach(function (btn, i) {
      const sel = i === idx;
      btn.setAttribute("aria-selected", sel ? "true" : "false");
      btn.setAttribute("tabindex", sel ? "0" : "-1");
      const pip = btn.querySelector(".route-tab-pip");
      if (pip) pip.style.background = pal.routes[i] || "#ECEDF0";
    });

    field.setActiveRoute(idx);
  }

  function renderFeatureSubStrip(feat, subIdx) {
    const strip = document.getElementById("feature-substrip");
    if (!strip) return;
    const subViews = feat && Array.isArray(feat.subViews) ? feat.subViews : null;
    if (!subViews || subViews.length === 0) {
      strip.hidden = true;
      strip.innerHTML = "";
      strip.removeAttribute("data-feature-id");
      return;
    }

    strip.hidden = false;
    strip.setAttribute("aria-label", feat.title || "Sub-views");

    if (strip.getAttribute("data-feature-id") !== feat.id) {
      strip.setAttribute("data-feature-id", feat.id);
      strip.innerHTML = "";
      subViews.forEach(function (sv, i) {
        const btn = document.createElement("button");
        btn.className = "feature-subtab";
        btn.type = "button";
        btn.setAttribute("role", "tab");
        btn.setAttribute("data-subview", sv.id);

        const numSpan = document.createElement("span");
        numSpan.className = "feature-subtab-num";
        numSpan.textContent = sv.num || ("0" + (i + 1));

        const labelSpan = document.createElement("span");
        labelSpan.textContent = sv.label || sv.title;

        btn.appendChild(numSpan);
        btn.appendChild(labelSpan);

        btn.addEventListener("click", function () {
          activeSubViewIdxByFeature[feat.id] = i;
          updateBeyondFeature(activeFeatureIdx, false, false);
        });
        btn.addEventListener("keydown", function (e) {
          let next = -1;
          if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (i + 1) % subViews.length;
          if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (i - 1 + subViews.length) % subViews.length;
          if (next >= 0) {
            e.preventDefault();
            activeSubViewIdxByFeature[feat.id] = next;
            updateBeyondFeature(activeFeatureIdx, false, false);
            const all = strip.querySelectorAll(".feature-subtab");
            if (all[next]) all[next].focus();
          }
        });

        strip.appendChild(btn);
      });
    }

    const btns = strip.querySelectorAll(".feature-subtab");
    btns.forEach(function (btn, i) {
      const sel = i === subIdx;
      btn.setAttribute("aria-selected", sel ? "true" : "false");
      btn.setAttribute("tabindex", sel ? "0" : "-1");
    });
  }

  function updateBeyondFeature(idx, syncRoute, immediate) {
    const feat = features[idx];
    if (!feat) return;
    activeFeatureIdx = idx;

    const subViews = Array.isArray(feat.subViews) && feat.subViews.length > 0 ? feat.subViews : null;
    const subIdx = subViews ? Math.min(activeSubViewIdxByFeature[feat.id] || 0, subViews.length - 1) : 0;
    const activeView = subViews ? subViews[subIdx] : feat;

    const shotKey = resolveFeatureShotKey(activeView, currentMode);
    beyondPlayer.setShot(shotKey, activeView.alt || feat.alt, Boolean(immediate));

    const tEl = document.getElementById("feat-detail-title");
    const dEl = document.getElementById("feat-detail-desc");
    if (tEl) tEl.textContent = activeView.title || feat.title;
    if (dEl) dEl.textContent = activeView.summary || feat.summary;

    renderFeatureSubStrip(feat, subIdx);

    const tabs = document.querySelectorAll("#feature-strip .feature-card-tab");
    tabs.forEach(function (tab, i) {
      const sel = i === idx;
      tab.setAttribute("aria-selected", sel ? "true" : "false");
      tab.setAttribute("tabindex", sel ? "0" : "-1");
    });

    if (syncRoute && typeof feat.routeIndex === "number") {
      updateRouteConsole(feat.routeIndex);
    }
  }

  function updateFactItem(idx, immediate) {
    const item = facts[idx];
    if (!item) return;
    activeFactIdx = idx;

    const shotKey = resolveFeatureShotKey(item, currentMode);
    factsPlayer.setShot(shotKey, item.alt, Boolean(immediate));

    const numEl = document.getElementById("facts-stage-num");
    const titleEl = document.getElementById("facts-stage-title");
    if (numEl) numEl.textContent = "0" + (idx + 1) + " / 0" + facts.length;
    if (titleEl) titleEl.textContent = item.title;

    const rows = document.querySelectorAll("#facts-list .fact-row");
    rows.forEach(function (row, i) {
      const sel = i === idx;
      row.setAttribute("aria-selected", sel ? "true" : "false");
      row.setAttribute("tabindex", sel ? "0" : "-1");
    });
  }

  function applyThemePreset(themeId, syncPageMode, persistChoice, immediate) {
    const item = findTheme(themeId);
    if (!item) return;
    activeThemeId = item.id;

    if (syncPageMode && item.mode && item.mode !== currentMode) {
      currentMode = item.mode;
      setPageMode(currentMode, Boolean(persistChoice));
    }

    const pal = getVectorPalette(activeThemeId, currentMode);
    field.setPalette(pal);
    heroPlayer.setShot(resolveFeatureShotKey(item, currentMode), item.alt, Boolean(immediate));

    const labelEl = document.getElementById("stage-active-label");
    if (labelEl) labelEl.textContent = item.label + " · " + item.sub;

    const chips = document.querySelectorAll("#theme-dock .theme-chip");
    chips.forEach(function (chip) {
      const sel = chip.getAttribute("data-theme-id") === activeThemeId;
      chip.setAttribute("aria-selected", sel ? "true" : "false");
      chip.setAttribute("tabindex", sel ? "0" : "-1");
    });

    updateBeyondFeature(activeFeatureIdx, false, Boolean(immediate));
    updateFactItem(activeFactIdx, Boolean(immediate));
    updateRouteConsole(activeRouteIdx);
  }

  function wireTablist(selector, onSelect) {
    const btns = Array.prototype.slice.call(document.querySelectorAll(selector));
    btns.forEach(function (btn, idx) {
      btn.addEventListener("click", function () {
        onSelect(idx, btn);
      });
      btn.addEventListener("keydown", function (e) {
        let next = -1;
        if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (idx + 1) % btns.length;
        if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (idx - 1 + btns.length) % btns.length;
        if (next >= 0) {
          e.preventDefault();
          btns[next].focus();
          onSelect(next, btns[next]);
        }
      });
    });
  }

  wireTablist("#route-tabs .route-tab-btn", function (idx) {
    updateRouteConsole(idx);
  });

  wireTablist("#theme-dock .theme-chip", function (_idx, btn) {
    const id = btn.getAttribute("data-theme-id");
    if (id) applyThemePreset(id, true, true, false);
  });

  wireTablist("#feature-strip .feature-card-tab", function (idx) {
    updateBeyondFeature(idx, true, false);
  });

  wireTablist("#facts-list .fact-row", function (idx) {
    updateFactItem(idx, false);
    if (field.refreshZones) {
      field.refreshZones();
      setTimeout(field.refreshZones, 300);
    }
  });

  const themeToggleBtn = document.getElementById("theme-toggle");
  if (themeToggleBtn) {
    themeToggleBtn.addEventListener("click", function () {
      currentMode = resolvePageMode() === "dark" ? "light" : "dark";
      setPageMode(currentMode, true);
      const nextThemeId = activeThemeId === "appearance" ? "appearance" : (currentMode === "light" ? "vecway-light" : "vecway-dark");
      applyThemePreset(nextThemeId, false, true, false);
    });
  }

  if (darkMediaQuery && darkMediaQuery.addEventListener) {
    darkMediaQuery.addEventListener("change", function (e) {
      try {
        if (localStorage.getItem(THEME_STORAGE_KEY)) return;
      } catch (_) {
        /* ignore */
      }
      currentMode = e.matches ? "dark" : "light";
      const nextThemeId = activeThemeId === "appearance" ? "appearance" : (currentMode === "light" ? "vecway-light" : "vecway-dark");
      applyThemePreset(nextThemeId, false, false, false);
    });
  }

  const copyBtn = document.getElementById("copy-build-cmd");
  const codeEl = document.getElementById("build-cmd-code");
  if (copyBtn && codeEl) {
    copyBtn.addEventListener("click", function () {
      const text = codeEl.textContent || "";
      const done = function () {
        copyBtn.textContent = copyBtn.getAttribute("data-copied") || "Copied";
        setTimeout(function () {
          copyBtn.textContent = copyBtn.getAttribute("data-copy") || "Copy";
        }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(done);
      } else {
        done();
      }
    });
  }

  applyThemePreset(activeThemeId, false, false, true);
})();
