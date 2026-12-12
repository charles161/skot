#!/usr/bin/env python3
"""Real Playwright Chromium benchmark for Skot's 60fps 10,000-node spatial engine.

Launches a local production `next start` server on an ephemeral port (stopped cleanly by PID),
loads `/?bench=10000` in headless Chromium, measures real frame times / FPS, pointer & marquee INP,
Dedicated Web Worker layout + main-thread Long Tasks, IndexedDB binary delta save/reload vs sync JSON,
Before-vs-After unculled SVG DOM baseline, and captures macro & detail PNG screenshots for visual QA.
"""

from __future__ import annotations

import json
import os
import signal
import socket
import statistics
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "bench" / "out"


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_health(base_url: str, timeout_s: float = 30.0) -> None:
    deadline = time.monotonic() + timeout_s
    last_err: Exception | None = None
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"{base_url}/api/health", timeout=2.0) as resp:
                if resp.status == 200:
                    return
        except Exception as exc:
            last_err = exc
        time.sleep(0.25)
    raise RuntimeError(f"Server did not become healthy at {base_url}: {last_err}")


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((p / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 2)


def summarize_frames(deltas_ms: list[float]) -> dict[str, Any]:
    clean = [d for d in deltas_ms if 0.5 < d < 500.0]
    if not clean:
        return {"frames": 0, "fps": 0.0, "meanMs": 0.0, "p50Ms": 0.0, "p95Ms": 0.0, "maxMs": 0.0}
    mean_ms = statistics.mean(clean)
    return {
        "frames": len(clean),
        "fps": round(min(120.0, 1000.0 / mean_ms), 1),
        "meanMs": round(mean_ms, 2),
        "p50Ms": percentile(clean, 50),
        "p95Ms": percentile(clean, 95),
        "maxMs": round(max(clean), 2),
    }


def measure_naive_svg_baseline(context) -> dict[str, Any]:
    """Empirical 'Before' baseline: mounts 10,000 nodes + 15,000 edges as unculled SVG DOM nodes."""
    page = context.new_page()
    page.set_viewport_size({"width": 1440, "height": 900})
    page.set_content("<!doctype html><html><body style='margin:0;overflow:hidden;background:#f8f6f1'></body></html>")
    res = page.evaluate(
        """() => {
          const t0 = performance.now();
          const NS = 'http://www.w3.org/2000/svg';
          const svg = document.createElementNS(NS, 'svg');
          svg.setAttribute('width', '1440');
          svg.setAttribute('height', '900');
          const root = document.createElementNS(NS, 'g');
          root.setAttribute('transform', 'translate(20,20) scale(0.055)');
          const frag = document.createDocumentFragment();
          for (let i = 0; i < 15000; i++) {
            const p = document.createElementNS(NS, 'path');
            const c = i % 100;
            const r = Math.floor(i / 100);
            p.setAttribute('d', `M ${c * 220} ${r * 130} L ${(c + 1) * 220} ${r * 130}`);
            p.setAttribute('stroke', '#2354B8');
            p.setAttribute('fill', 'none');
            frag.appendChild(p);
          }
          for (let i = 0; i < 10000; i++) {
            const g = document.createElementNS(NS, 'g');
            const rect = document.createElementNS(NS, 'rect');
            const x = (i % 100) * 220;
            const y = Math.floor(i / 100) * 130;
            rect.setAttribute('x', String(x));
            rect.setAttribute('y', String(y));
            rect.setAttribute('width', '164');
            rect.setAttribute('height', '66');
            rect.setAttribute('fill', '#ECF2FD');
            rect.setAttribute('stroke', '#2354B8');
            const txt = document.createElementNS(NS, 'text');
            txt.setAttribute('x', String(x + 82));
            txt.setAttribute('y', String(y + 36));
            txt.textContent = 'Svc ' + i;
            g.appendChild(rect);
            g.appendChild(txt);
            frag.appendChild(g);
          }
          root.appendChild(frag);
          svg.appendChild(root);
          document.body.appendChild(svg);
          // Force full browser layout + paint sync
          const bbox = svg.getBoundingClientRect();
          const mountMs = performance.now() - t0;
          const domNodes = document.querySelectorAll('*').length;
          const svgNodes = document.querySelectorAll('svg, svg *').length;
          return {
            mountMs: Math.round(mountMs * 100) / 100,
            domNodes,
            svgNodes,
            width: bbox.width,
          };
        }"""
    )

    # Measure 12 pan frames mutating root transform on unculled 45K-node SVG DOM
    pan_deltas = page.evaluate(
        """() => new Promise((resolve) => {
          const root = document.querySelector('svg > g');
          const deltas = [];
          let last = performance.now();
          let step = 0;
          function tick(now) {
            if (step > 0) deltas.push(now - last);
            last = now;
            if (step >= 12) { resolve(deltas); return; }
            step += 1;
            root.setAttribute('transform', `translate(${20 + step * 18},${20 + step * 8}) scale(0.055)`);
            requestAnimationFrame(tick);
          }
          requestAnimationFrame(tick);
        })"""
    )
    page.close()
    return {
        "mountMs": res["mountMs"],
        "domNodeCount": res["domNodes"],
        "svgNodeCount": res["svgNodes"],
        "pan": summarize_frames(pan_deltas),
    }


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"

    env = os.environ.copy()
    env["PORT"] = str(port)
    env["HOSTNAME"] = "127.0.0.1"
    env["NEXT_TELEMETRY_DISABLED"] = "1"

    server = subprocess.Popen(
        ["pnpm", "exec", "next", "start", "-H", "127.0.0.1", "-p", str(port)],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )

    try:
        wait_for_health(base_url, timeout_s=30.0)
        console_errors: list[str] = []
        page_errors: list[str] = []

        with sync_playwright() as pw:
            browser = pw.chromium.launch(
                headless=True,
                args=[
                    "--disable-background-timer-throttling",
                    "--disable-renderer-backgrounding",
                    "--disable-backgrounding-occluded-windows",
                ],
            )
            context = browser.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)

            # 1. Empirical unculled SVG baseline ("Before")
            naive_svg = measure_naive_svg_baseline(context)

            # 2. Load real Skot app with ?bench=10000
            page = context.new_page()
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text)
                if msg.type == "error" and "favicon" not in msg.text.lower()
                else None,
            )
            page.on("pageerror", lambda exc: page_errors.append(str(exc)))

            t_nav = time.perf_counter()
            page.goto(f"{base_url}/?bench=10000", wait_until="domcontentloaded")
            page.wait_for_function(
                "() => window.__skotDebug && window.__skotDebug.getPerfStats().totalNodes >= 10000 && window.__skotDebug.runWorkerLayout && window.__skotDebug.idbBench",
                timeout=20_000,
            )
            # Let initial macro paint settle (2 rAF frames)
            page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
            boot_ms = round((time.perf_counter() - t_nav) * 1000, 1)

            macro_stats = page.evaluate("() => window.__skotDebug.getPerfStats()")
            macro_vp = page.evaluate("() => window.__skotDebug.getViewport()")

            # Capture clean Macro Overview Screenshot (10,000 nodes + ~15,000 edges)
            macro_png = OUT_DIR / "skot-10k-macro-overview.png"
            page.screenshot(path=str(macro_png))

            # 3. Measure sustained Macro Overview Pan FPS (50 real wheel pan ticks via rAF)
            macro_pan_res = page.evaluate(
                """() => new Promise((resolve) => {
                  const canvas = document.querySelector('[role="application"]');
                  const deltas = [];
                  const renderMs = [];
                  let cacheHits = 0;
                  let totalSamples = 0;
                  let last = performance.now();
                  let step = 0;
                  const STEPS = 48;
                  function tick(now) {
                    if (step > 0) {
                      deltas.push(now - last);
                      const st = window.__skotDebug.getPerfStats().lastRender;
                      if (st) {
                        totalSamples += 1;
                        renderMs.push(st.renderMs);
                        if (st.macroCacheHit) cacheHits += 1;
                      }
                    }
                    last = now;
                    if (step >= STEPS) {
                      resolve({ deltas, renderMs, cacheHits, totalSamples, lastRender: window.__skotDebug.getPerfStats().lastRender });
                      return;
                    }
                    step += 1;
                    const dx = step <= 24 ? 14 : -14;
                    const dy = step <= 24 ? 6 : -6;
                    canvas.dispatchEvent(new WheelEvent('wheel', {
                      bubbles: true, cancelable: true, deltaX: dx, deltaY: dy, clientX: 720, clientY: 450
                    }));
                    requestAnimationFrame(tick);
                  }
                  requestAnimationFrame(tick);
                })"""
            )

            # 4. Measure continuous Zoom crossing the 0.35 LOD threshold (macro -> detail) + coordinate drift check
            zoom_res = page.evaluate(
                """() => new Promise((resolve) => {
                  const canvas = document.querySelector('[role="application"]');
                  const rect = canvas.getBoundingClientRect();
                  const anchorX = 720;
                  const anchorY = 450;
                  const vp0 = window.__skotDebug.getViewport();
                  const worldBefore = {
                    x: (anchorX - rect.left - vp0.x) / vp0.zoom,
                    y: (anchorY - rect.top - vp0.y) / vp0.zoom,
                  };
                  const deltas = [];
                  const lodModes = new Set();
                  let last = performance.now();
                  let step = 0;
                  const STEPS = 45;
                  function tick(now) {
                    if (step > 0) {
                      deltas.push(now - last);
                      const st = window.__skotDebug.getPerfStats().lastRender;
                      if (st) lodModes.add(st.lodMode);
                    }
                    last = now;
                    if (step >= STEPS) {
                      const vp1 = window.__skotDebug.getViewport();
                      const worldAfter = {
                        x: (anchorX - rect.left - vp1.x) / vp1.zoom,
                        y: (anchorY - rect.top - vp1.y) / vp1.zoom,
                      };
                      const driftPx = Math.hypot(worldAfter.x - worldBefore.x, worldAfter.y - worldBefore.y);
                      resolve({
                        deltas,
                        lodModes: Array.from(lodModes),
                        startZoom: vp0.zoom,
                        endZoom: vp1.zoom,
                        worldAnchorDrift: Math.round(driftPx * 1000) / 1000,
                      });
                      return;
                    }
                    step += 1;
                    canvas.dispatchEvent(new WheelEvent('wheel', {
                      bubbles: true, cancelable: true, deltaY: -6.5, ctrlKey: true, clientX: anchorX, clientY: anchorY
                    }));
                    requestAnimationFrame(tick);
                  }
                  requestAnimationFrame(tick);
                })"""
            )

            # Jump cleanly to close-up working view of Cluster 0 (zoom = 0.88) so labels, handles & markdown card shine
            page.evaluate("() => window.__skotDebug.setViewport({ x: 88, y: 84, zoom: 0.88 })")
            page.wait_for_timeout(320)
            page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")

            detail_stats = page.evaluate("() => window.__skotDebug.getPerfStats()")

            # 5. Measure sustained Close-Up Working Pan FPS (48 frames at zoom=0.88 across culled viewport)
            detail_pan_res = page.evaluate(
                """() => new Promise((resolve) => {
                  const canvas = document.querySelector('[role="application"]');
                  const deltas = [];
                  const visibleCounts = [];
                  const rtreeMs = [];
                  const renderMs = [];
                  let last = performance.now();
                  let step = 0;
                  const STEPS = 48;
                  function tick(now) {
                    if (step > 0) {
                      deltas.push(now - last);
                      const st = window.__skotDebug.getPerfStats().lastRender;
                      if (st) {
                        visibleCounts.push(st.visibleTotal);
                        rtreeMs.push(st.rtreeQueryMs);
                        renderMs.push(st.renderMs);
                      }
                    }
                    last = now;
                    if (step >= STEPS) {
                      resolve({ deltas, visibleCounts, rtreeMs, renderMs });
                      return;
                    }
                    step += 1;
                    const dx = step <= 24 ? 22 : -22;
                    const dy = step <= 24 ? 10 : -10;
                    canvas.dispatchEvent(new WheelEvent('wheel', {
                      bubbles: true, cancelable: true, deltaX: dx, deltaY: dy, clientX: 720, clientY: 450
                    }));
                    requestAnimationFrame(tick);
                  }
                  requestAnimationFrame(tick);
                })"""
            )

            # Reset to Cluster 0 crisp working view for pointer INP + screenshot
            page.evaluate("() => window.__skotDebug.setViewport({ x: 88, y: 84, zoom: 0.88 })")
            page.wait_for_timeout(200)

            # 6. Real Pointer Click, Marquee Drag-Select & Node Drag INP Latency (PerformanceObserver + paint probe)
            page.evaluate(
                """() => {
                  window.__inpEntries = [];
                  try {
                    const po = new PerformanceObserver((list) => {
                      for (const e of list.getEntries()) {
                        if (e.name === 'pointerdown' || e.name === 'pointerup' || e.name === 'click') {
                          window.__inpEntries.push({ name: e.name, duration: e.duration });
                        }
                      }
                    });
                    po.observe({ type: 'event', buffered: false, durationThreshold: 0 });
                    window.__inpObserver = po;
                  } catch {}
                }"""
            )

            # Click 12 distinct visible nodes in Cluster 0
            click_latencies: list[float] = []
            for row in range(3):
                for col in range(4):
                    wx = 44 + col * 212 + 80
                    wy = 58 + row * 122 + 33
                    sx = 88 + wx * 0.88
                    sy = 84 + wy * 0.88
                    t0 = page.evaluate("() => performance.now()")
                    page.mouse.click(sx, sy)
                    elapsed = page.evaluate(
                        "(start) => new Promise(r => requestAnimationFrame(() => r(performance.now() - start)))",
                        t0,
                    )
                    click_latencies.append(float(elapsed))

            # Select a crisp central node (col=1, row=1) so close-up screenshot displays active selection ring & edge handles
            sel_sx = 88 + (44 + 1 * 212 + 80) * 0.88
            sel_sy = 84 + (58 + 1 * 122 + 33) * 0.88
            page.mouse.click(sel_sx, sel_sy)
            page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")

            detail_png = OUT_DIR / "skot-10k-detail-closeup.png"
            page.screenshot(path=str(detail_png))

            # Marquee drag-select commit latency (4 marquee drags; time pointerup -> painted selection)
            marquee_latencies: list[float] = []
            for i in range(4):
                sx0 = 40
                sy0 = 120 + i * 20
                sx1 = 560
                sy1 = 420 + i * 20
                page.mouse.move(sx0, sy0)
                page.mouse.down()
                page.mouse.move(sx1, sy1, steps=6)
                t0 = page.evaluate("() => performance.now()")
                page.mouse.up()
                elapsed = page.evaluate(
                    "(start) => new Promise(r => requestAnimationFrame(() => r(performance.now() - start)))",
                    t0,
                )
                marquee_latencies.append(float(elapsed))

            # Node drag-and-drop commit latency (4 real drags; time pointerup -> painted moved node)
            drag_latencies: list[float] = []
            for i in range(4):
                wx = 44 + (i + 1) * 212 + 80
                wy = 58 + 2 * 122 + 33
                sx = 88 + wx * 0.88
                sy = 84 + wy * 0.88
                page.mouse.move(sx, sy)
                page.mouse.down()
                page.mouse.move(sx + 48, sy + 28, steps=6)
                t0 = page.evaluate("() => performance.now()")
                page.mouse.up()
                elapsed = page.evaluate(
                    "(start) => new Promise(r => requestAnimationFrame(() => r(performance.now() - start)))",
                    t0,
                )
                drag_latencies.append(float(elapsed))

            inp_entries = page.evaluate(
                """() => {
                  window.__inpObserver?.disconnect();
                  return (window.__inpEntries || []).map(e => e.duration);
                }"""
            )

            # 7. Dedicated Web Worker Layout Benchmark (2,000-node & 10,000-node) + Main-Thread Long Tasks
            def run_worker_bench(subset: int | None) -> dict[str, Any]:
                return page.evaluate(
                    """async (subsetCount) => {
                      const longTasks = [];
                      let po = null;
                      try {
                        po = new PerformanceObserver((list) => {
                          for (const e of list.getEntries()) {
                            longTasks.push({ duration: Math.round(e.duration * 100) / 100 });
                          }
                        });
                        po.observe({ type: 'longtask', buffered: false });
                      } catch {}

                      let running = true;
                      const heartbeatGaps = [];
                      let lastTick = performance.now();
                      const pump = (now) => {
                        heartbeatGaps.push(now - lastTick);
                        lastTick = now;
                        if (running) requestAnimationFrame(pump);
                      };
                      requestAnimationFrame(pump);

                      const res = await window.__skotDebug.runWorkerLayout('layered-dag', subsetCount ?? undefined);
                      running = false;
                      await new Promise(r => setTimeout(r, 60));
                      po?.disconnect();
                      const maxGap = heartbeatGaps.length > 1 ? Math.max(...heartbeatGaps.slice(1)) : 0;
                      return {
                        ...res,
                        workerDurationMs: Math.round(res.workerDurationMs * 100) / 100,
                        roundTripMs: Math.round(res.roundTripMs * 100) / 100,
                        mainThreadLongTasks: longTasks.length,
                        maxMainThreadGapMs: Math.round(maxGap * 100) / 100,
                      };
                    }""",
                    subset,
                )

            worker_2k = run_worker_bench(2000)
            worker_10k = run_worker_bench(None)

            # 8. Real IndexedDB Binary Delta Save, Compaction & Reload vs Sync JSON.stringify Baseline
            idb_results = page.evaluate(
                """async () => {
                  const syncBaseline = window.__skotDebug.idbBench.measureSyncJsonBaseline();
                  // Compact baseline snapshot first so reload measures snapshot + 10 tail deltas
                  const initialCompact = await window.__skotDebug.idbBench.compact();
                  const deltaTimes = [];
                  const deltaBytesList = [];
                  for (let i = 0; i < 10; i++) {
                    const r = await window.__skotDebug.idbBench.saveDelta();
                    deltaTimes.push(r.durationMs);
                    deltaBytesList.push(r.deltaBytes);
                  }
                  const statsBeforeReload = await window.__skotDebug.idbBench.getStats();
                  const reloadWithDeltas = await window.__skotDebug.idbBench.reloadFromIdb();
                  const compactAfter = await window.__skotDebug.idbBench.compact();
                  const reloadCompacted = await window.__skotDebug.idbBench.reloadFromIdb();
                  return {
                    syncBaseline,
                    initialCompact,
                    deltaTimes,
                    deltaBytesList,
                    statsBeforeReload,
                    reloadWithDeltas,
                    compactAfter,
                    reloadCompacted,
                  };
                }"""
            )

            browser.close()

        delta_times = [float(x) for x in idb_results["deltaTimes"]]
        report = {
            "board": {
                "totalElements": macro_stats["totalElements"],
                "nodes": macro_stats["totalNodes"],
                "edges": macro_stats["totalEdges"],
                "frames": macro_stats["totalFrames"],
                "markdownNodes": macro_stats["totalMarkdownNodes"],
                "bootToFirstPaintMs": boot_ms,
                "rtreeHeight": macro_stats["rtreeHeight"],
                "rtreeInternalNodes": macro_stats["rtreeNodeCount"],
            },
            "domComparison": {
                "beforeNaiveSvg": naive_svg,
                "afterMacroLod": {
                    "lodMode": macro_stats["lastRender"]["lodMode"] if macro_stats["lastRender"] else "macro",
                    "canvasDomNodes": macro_stats["domNodeCount"],
                    "svgNodes": macro_stats["svgNodeCount"],
                    "mountedMarkdownNodes": macro_stats["mountedMarkdownDomNodes"],
                    "drawCalls": macro_stats["lastRender"]["drawCalls"] if macro_stats["lastRender"] else 0,
                },
                "afterDetailCulled": {
                    "lodMode": detail_stats["lastRender"]["lodMode"] if detail_stats["lastRender"] else "detail",
                    "canvasDomNodes": detail_stats["domNodeCount"],
                    "svgNodes": detail_stats["svgNodeCount"],
                    "mountedMarkdownNodes": detail_stats["mountedMarkdownDomNodes"],
                    "visibleTotalElements": detail_stats["lastRender"]["visibleTotal"] if detail_stats["lastRender"] else 0,
                    "visibleNodes": detail_stats["lastRender"]["visibleShapes"] if detail_stats["lastRender"] else 0,
                    "visibleEdges": detail_stats["lastRender"]["visibleArrows"] if detail_stats["lastRender"] else 0,
                    "rtreeQueryMs": round(detail_stats["lastRender"]["rtreeQueryMs"], 3) if detail_stats["lastRender"] else 0.0,
                },
            },
            "fps": {
                "macroPan": {
                    **summarize_frames(macro_pan_res["deltas"]),
                    "canvasRenderP50Ms": percentile(macro_pan_res["renderMs"], 50),
                    "canvasRenderP95Ms": percentile(macro_pan_res["renderMs"], 95),
                    "macroCacheHitRate": round(
                        macro_pan_res["cacheHits"] / max(1, macro_pan_res["totalSamples"]), 3
                    ),
                },
                "zoomCrossLod": {
                    **summarize_frames(zoom_res["deltas"]),
                    "lodModesObserved": zoom_res["lodModes"],
                    "startZoom": round(zoom_res["startZoom"], 4),
                    "endZoom": round(zoom_res["endZoom"], 4),
                    "worldAnchorDrift": zoom_res["worldAnchorDrift"],
                },
                "detailCulledPan": {
                    **summarize_frames(detail_pan_res["deltas"]),
                    "canvasRenderP50Ms": percentile(detail_pan_res["renderMs"], 50),
                    "canvasRenderP95Ms": percentile(detail_pan_res["renderMs"], 95),
                    "avgVisibleElements": round(statistics.mean(detail_pan_res["visibleCounts"]), 1)
                    if detail_pan_res["visibleCounts"]
                    else 0,
                    "avgRtreeQueryMs": round(statistics.mean(detail_pan_res["rtreeMs"]), 3)
                    if detail_pan_res["rtreeMs"]
                    else 0.0,
                },
            },
            "interactionInp": {
                "eventTimingP50Ms": percentile(inp_entries, 50),
                "eventTimingP95Ms": percentile(inp_entries, 95),
                "eventTimingMaxMs": round(max(inp_entries), 2) if inp_entries else 0.0,
                "clickToPaintP50Ms": percentile(click_latencies, 50),
                "clickToPaintP95Ms": percentile(click_latencies, 95),
                "marqueeToPaintP50Ms": percentile(marquee_latencies, 50),
                "dragToPaintP50Ms": percentile(drag_latencies, 50),
            },
            "workerLayout": {
                "nodes2k": worker_2k,
                "nodes10k": worker_10k,
            },
            "indexedDbPersistence": {
                "syncJsonBaselineBytes": idb_results["syncBaseline"]["jsonBytes"],
                "syncJsonStringifyMs": round(idb_results["syncBaseline"]["stringifyMs"], 2),
                "syncJsonParseMs": round(idb_results["syncBaseline"]["parseMs"], 2),
                "binarySnapshotBytes": idb_results["initialCompact"]["snapshotBytes"],
                "compressionRatioVsJson": round(
                    idb_results["initialCompact"]["snapshotBytes"]
                    / max(1, idb_results["syncBaseline"]["jsonBytes"]),
                    3,
                ),
                "deltaBytesMedian": int(statistics.median(idb_results["deltaBytesList"])),
                "deltaSaveP50Ms": percentile(delta_times, 50),
                "deltaSaveP95Ms": percentile(delta_times, 95),
                "compactMs": round(idb_results["compactAfter"]["durationMs"], 2),
                "reloadWith10DeltasMs": round(idb_results["reloadWithDeltas"]["totalLoadMs"], 2),
                "reloadCompactedMs": round(idb_results["reloadCompacted"]["totalLoadMs"], 2),
                "restoredElements": idb_results["reloadCompacted"]["restoredElements"],
            },
            "screenshots": {
                "macroOverview": str(macro_png),
                "detailCloseup": str(detail_png),
            },
            "errors": {
                "consoleErrors": console_errors,
                "pageErrors": page_errors,
            },
        }

        out_json = OUT_DIR / "bench-10k-results.json"
        out_json.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report, indent=2))
        return 0 if (not page_errors and not console_errors) else 1
    finally:
        server.send_signal(signal.SIGTERM)
        try:
            server.wait(timeout=8)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=5)


if __name__ == "__main__":
    sys.exit(main())
