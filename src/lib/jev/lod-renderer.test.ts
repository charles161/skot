import { describe, expect, it, vi } from "vitest";
import { ElementBitmapCache, renderStaticScene } from "./canvas-renderer";
import {
  LOD_MACRO_ZOOM_THRESHOLD,
  renderMacroLodScene,
  resolveLodMode,
} from "./lod-renderer";
import { BoardSpatialIndex } from "./spatial-index";
import type { JevElement } from "./types";

function createMockCtx() {
  const calls = { fill: 0, stroke: 0, rect: 0, moveTo: 0, lineTo: 0, fillText: 0, drawImage: 0 };
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    font: "",
    textAlign: "left",
    textBaseline: "top",
    lineCap: "butt",
    lineJoin: "miter",
    imageSmoothingEnabled: true,
    imageSmoothingQuality: "high",
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    setLineDash: vi.fn(),
    beginPath: () => {},
    closePath: () => {},
    rect: () => {
      calls.rect += 1;
    },
    moveTo: () => {
      calls.moveTo += 1;
    },
    lineTo: () => {
      calls.lineTo += 1;
    },
    fill: () => {
      calls.fill += 1;
    },
    stroke: () => {
      calls.stroke += 1;
    },
    fillText: () => {
      calls.fillText += 1;
    },
    drawImage: () => {
      calls.drawImage += 1;
    },
  } as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

describe("Semantic LOD Renderer", () => {
  it("switches cleanly at LOD_MACRO_ZOOM_THRESHOLD (0.35)", () => {
    expect(LOD_MACRO_ZOOM_THRESHOLD).toBe(0.35);
    expect(resolveLodMode(0.05)).toBe("macro");
    expect(resolveLodMode(0.349)).toBe("macro");
    expect(resolveLodMode(0.35)).toBe("detail");
    expect(resolveLodMode(1.0)).toBe("detail");
  });

  it("batches 10,000 shapes and 15,000 edges into <= 25 canvas draw calls at macro zoom", () => {
    const tones = ["ink", "terracotta", "cobalt", "teal", "ochre", "plum", "slate"] as const;
    const shapes: JevElement[] = [];
    const arrows: JevElement[] = [];
    const byId = new Map<string, JevElement>();

    for (let i = 0; i < 10_000; i++) {
      const col = i % 100;
      const row = Math.floor(i / 100);
      const el: JevElement = {
        id: `n_${i}`,
        kind: i % 9 === 0 ? "diamond" : "node",
        x: col * 240,
        y: row * 150,
        width: 160,
        height: 72,
        label: `Service ${i}`,
        tone: tones[i % tones.length],
        seed: i,
        createdAt: i,
        updatedAt: i,
      };
      shapes.push(el);
      byId.set(el.id, el);
    }

    for (let i = 0; i < 15_000; i++) {
      const fromIdx = i % 9_999;
      const toIdx = (fromIdx + (i < 10_000 ? 1 : 100)) % 10_000;
      const arr: JevElement = {
        id: `a_${i}`,
        kind: "arrow",
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        label: "",
        tone: tones[i % tones.length],
        seed: i,
        fromId: `n_${fromIdx}`,
        toId: `n_${toIdx}`,
        createdAt: i,
        updatedAt: i,
      };
      arrows.push(arr);
      byId.set(arr.id, arr);
    }

    const { ctx, calls } = createMockCtx();
    const t0 = performance.now();
    const stats = renderMacroLodScene(ctx, {
      viewport: { x: 20, y: 20, zoom: 0.12 },
      theme: "vellum",
      frames: [],
      arrows,
      freedraws: [],
      shapes,
      elementsById: byId,
      arrowGeometries: new Map(),
      selectedSet: new Set(["n_42"]),
      dragOverrides: null,
      monoFont: "monospace",
    });
    const elapsedMs = performance.now() - t0;

    expect(stats.drawnShapes).toBe(10_000);
    expect(stats.drawnArrows).toBeGreaterThan(10_000);
    // 7 arrow strokes + 7 shape fills + 7 shape strokes + 1 selection highlight = 22 draw calls!
    expect(stats.drawCalls).toBeLessThanOrEqual(25);
    expect(calls.fill + calls.stroke).toBe(stats.drawCalls);
    expect(elapsedMs).toBeLessThan(120);
  });

  it("renderStaticScene switches between macro LOD and R-Tree culled detail view (<120 visible) on 10,000 nodes", () => {
    const shapes: JevElement[] = [];
    const byId = new Map<string, JevElement>();
    for (let i = 0; i < 10_000; i++) {
      const col = i % 100;
      const row = Math.floor(i / 100);
      const el: JevElement = {
        id: `s_${i}`,
        kind: "node",
        x: col * 240,
        y: row * 150,
        width: 160,
        height: 72,
        label: `Node ${i}`,
        tone: "cobalt",
        seed: i,
        createdAt: i,
        updatedAt: i,
      };
      shapes.push(el);
      byId.set(el.id, el);
    }

    const spatialIndex = new BoardSpatialIndex(shapes, byId);
    const cache = new ElementBitmapCache();
    const { ctx } = createMockCtx();

    // 1. Macro zoom (0.06x fits all 10,000 nodes) -> switches to "macro" LOD with tiny drawCalls
    const macroMetrics = renderStaticScene(ctx, {
      width: 1440,
      height: 900,
      dpr: 1,
      viewport: { x: 20, y: 20, zoom: 0.06 },
      theme: "vellum",
      renderStyle: "clean",
      frames: [],
      arrows: [],
      freedraws: [],
      shapes,
      elementsById: byId,
      arrowGeometries: new Map(),
      labelSpots: new Map(),
      selectedSet: new Set(),
      removedGhostSet: new Set(),
      editingId: null,
      forkActive: false,
      shouldCacheIgnoreZoom: false,
      dragOverrides: null,
      fonts: { sans: "sans-serif", sketch: "cursive", mono: "monospace" },
      cache,
      spatialIndex,
      sceneRevision: 1,
    });
    expect(macroMetrics.lodMode).toBe("macro");
    expect(macroMetrics.visibleShapes).toBe(10_000);
    expect(macroMetrics.drawCalls).toBeLessThanOrEqual(10);

    // 2. Detail zoom (0.9x) -> R-Tree frustum culls 10,000 nodes down to < 80 visible items
    const detailMetrics = renderStaticScene(ctx, {
      width: 1440,
      height: 900,
      dpr: 1,
      viewport: { x: -4800, y: -3000, zoom: 0.9 },
      theme: "vellum",
      renderStyle: "clean",
      frames: [],
      arrows: [],
      freedraws: [],
      shapes,
      elementsById: byId,
      arrowGeometries: new Map(),
      labelSpots: new Map(),
      selectedSet: new Set(),
      removedGhostSet: new Set(),
      editingId: null,
      forkActive: false,
      shouldCacheIgnoreZoom: false,
      dragOverrides: null,
      fonts: { sans: "sans-serif", sketch: "cursive", mono: "monospace" },
      cache,
      spatialIndex,
      sceneRevision: 1,
    });
    expect(detailMetrics.lodMode).toBe("detail");
    expect(detailMetrics.visibleShapes).toBeGreaterThan(20);
    expect(detailMetrics.visibleShapes).toBeLessThan(120);
    expect(detailMetrics.rtreeQueryMs).toBeLessThan(15);
  });
});
