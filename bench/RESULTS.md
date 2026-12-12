# Skot 10,000-Node Spatial Engine Benchmark Results

Measured empirically in headless Chromium (`1440x900`) against the production Next.js 16 build (`pnpm build && python3 bench/bench_10k.py`) on `/?bench=10000` (`25,008` total board elements: `10,000` nodes, `14,908` connectors, `100` domain frames, `50` Markdown cards). Zero console errors and zero uncaught page errors.

## Summary Metrics

| Benchmark Dimension | Before / Baseline | After (Spatial 60fps Engine) |
|---|---|---|
| **DOM / SVG Nodes at 10K Items** | `45,005` DOM / `45,002` SVG (naive unculled SVG mount: `675.6ms`) | **`2` DOM / `0` SVG** (Macro LOD) · **`17` DOM / `0` SVG** (Detail zoom, `72` visible nodes culled via R-Tree) |
| **R-Tree Spatial Query (`25,008` els, height `5`)** | `O(N)` full scans | **`0.092 ms`** avg viewport query (`0.10 ms` snapshot) |
| **Macro Overview Pan (`zoom = 0.04x`, 10K nodes)** | `34.3 fps` naive SVG (`p95 66.6ms`) | **`52.4 fps`** sustained (**`p50 16.7ms`**, `canvasRender p50 8.5ms`, `100%` overscan macro tile cache hit) |
| **Close-Up Detail Pan (`zoom = 0.88x`, R-Tree culled)** | `O(N)` full scene paint | **`46.5 fps`** sustained (**`p50 16.7ms`**, **`canvasRender p50 2.3ms`**, avg `218.8` visible elements of `25,008`) |
| **Macro -> Detail LOD Transition (`0.04x -> 0.75x`)** | Full RoughJS re-raster stall | **`0.000 px`** world anchor drift across `0.35x` threshold (`p50 16.7ms`) |
| **Pointer & Selection Latency (10K-node board)** | `402ms` marquee / `879ms` drag before incremental index | **Marquee commit `22.7 ms` p50**, **Click-to-paint `63.2 ms` p50**, **Drag commit `85.8 ms` p50**, **Event Timing `64 ms` p50 / `112 ms` p95** |
| **Dedicated Web Worker Layout (`2,000` nodes / `2,971` edges)** | Main-thread synchronous block | **`6.9 ms`** worker compute (`34.0 ms` round-trip, `Transferable Float32Array`, **`0` main-thread Long Tasks**, `16.7 ms` max main-thread frame gap) |
| **Dedicated Web Worker Layout (`10,000` nodes / `14,908` edges)** | Main-thread freeze | **`23.7 ms`** worker compute (`42.4 ms` round-trip, `16.8 ms` max main-thread frame gap during layout) |
| **IndexedDB Binary Delta Save (1-node edit on 10K board)** | `5.91 MB` sync JSON (`30.2 ms` stringify; exceeds `5 MB` `localStorage` cliff) | **`141 bytes`** binary delta (`SKD1`) saved async in **`0.9 ms` p50 / `3.1 ms` p95** (**41,929x smaller** wire/log payload) |
| **IndexedDB Compacted Binary Snapshot Reload (`25,008` els)** | `5.91 MB` JSON (`24.0 ms` parse, fails `localStorage` quota) | **`2.06 MB`** binary (`SKS1`, **`34.9%`** of JSON size), full reload in **`57.5 ms`** (`25,008` elements restored losslessly) |

## Reproduce

```bash
pnpm build
python3 bench/bench_10k.py
```

Outputs `bench/out/bench-10k-results.json`, `bench/out/skot-10k-macro-overview.png`, and `bench/out/skot-10k-detail-closeup.png`.
