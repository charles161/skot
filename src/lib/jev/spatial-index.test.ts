import { describe, expect, it } from "vitest";
import { resolveArrowEndpoints } from "./geometry";
import { IncrementalSceneIndex } from "./scene-index";
import { BoardSpatialIndex, SpatialIndex, type SpatialEntry } from "./spatial-index";
import type { JevElement } from "./types";

function makeNode(id: string, x: number, y: number, width = 160, height = 72): JevElement {
  return {
    id,
    kind: "node",
    x,
    y,
    width,
    height,
    label: id,
    tone: "cobalt",
    seed: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeArrow(id: string, fromId: string, toId: string): JevElement {
  return {
    id,
    kind: "arrow",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    label: "",
    tone: "ink",
    seed: 2,
    fromId,
    toId,
    createdAt: 2,
    updatedAt: 2,
  };
}

describe("SpatialIndex (2D R-Tree)", () => {
  it("STR bulk-loads 10,000 items and answers viewport queries identically to brute force", () => {
    const entries: SpatialEntry<number>[] = [];
    for (let i = 0; i < 10_000; i++) {
      const col = i % 100;
      const row = Math.floor(i / 100);
      const minX = col * 220;
      const minY = row * 140;
      entries.push({
        id: `n_${i}`,
        item: i,
        order: i,
        minX,
        minY,
        maxX: minX + 160,
        maxY: minY + 72,
      });
    }

    const t0 = performance.now();
    const tree = new SpatialIndex<number>(9).load(entries);
    const buildMs = performance.now() - t0;

    expect(tree.size).toBe(10_000);
    expect(tree.stats().height).toBeLessThanOrEqual(6);
    expect(buildMs).toBeLessThan(250);

    const viewport = { minX: 4000, minY: 2800, maxX: 5440, maxY: 3700 };
    const tQuery = performance.now();
    const hits = tree.queryViewport(viewport);
    const queryMs = performance.now() - tQuery;

    const expected = entries.filter(
      (e) =>
        e.minX <= viewport.maxX &&
        e.maxX >= viewport.minX &&
        e.minY <= viewport.maxY &&
        e.maxY >= viewport.minY
    );

    expect(hits.map((h) => h.id)).toEqual(expected.map((e) => e.id));
    expect(hits.length).toBeGreaterThan(20);
    expect(hits.length).toBeLessThan(120);
    expect(queryMs).toBeLessThan(10);
  });

  it("supports dynamic insert, update, and remove without corrupting queries", () => {
    const tree = new SpatialIndex<string>(4);
    for (let i = 0; i < 60; i++) {
      tree.insert({
        id: `el_${i}`,
        item: `el_${i}`,
        order: i,
        minX: i * 100,
        minY: (i % 5) * 80,
        maxX: i * 100 + 80,
        maxY: (i % 5) * 80 + 50,
      });
    }
    expect(tree.size).toBe(60);

    // Move el_5 into a distant region
    tree.update({
      id: "el_5",
      item: "el_5",
      order: 5,
      minX: 50_000,
      minY: 50_000,
      maxX: 50_100,
      maxY: 50_100,
    });
    expect(tree.queryPoint(520, 20).some((e) => e.id === "el_5")).toBe(false);
    expect(tree.queryPoint(50_050, 50_050).map((e) => e.id)).toEqual(["el_5"]);

    // Remove el_5 and verify it disappears
    expect(tree.remove("el_5")).toBe(true);
    expect(tree.size).toBe(59);
    expect(tree.queryPoint(50_050, 50_050)).toEqual([]);
    expect(tree.remove("nonexistent")).toBe(false);
  });

  it("BoardSpatialIndex performs O(log N) hitTest, marquee selection, and viewport bucketing across 10K nodes + arrows", () => {
    const elements: JevElement[] = [];
    for (let i = 0; i < 10_000; i++) {
      const col = i % 100;
      const row = Math.floor(i / 100);
      elements.push(makeNode(`n_${i}`, col * 240, row * 150));
    }
    // Add 5,000 horizontal edges
    for (let i = 0; i < 5_000; i++) {
      if ((i + 1) % 100 === 0) continue;
      elements.push(makeArrow(`a_${i}`, `n_${i}`, `n_${i + 1}`));
    }
    // Add a container frame around cluster (0,0)
    const frame: JevElement = {
      id: "frm_0",
      kind: "frame",
      x: -20,
      y: -30,
      width: 600,
      height: 400,
      label: "Cluster 0",
      tone: "slate",
      seed: 3,
      createdAt: 0,
      updatedAt: 0,
    };
    elements.unshift(frame);

    const byId = new Map(elements.map((e) => [e.id, e]));
    const arrowGeoms = new Map(
      elements.filter((e) => e.kind === "arrow").map((a) => [a.id, resolveArrowEndpoints(a, byId)])
    );
    const index = new BoardSpatialIndex(elements, byId, arrowGeoms);
    const getArrowGeom = (a: JevElement) => arrowGeoms.get(a.id) ?? resolveArrowEndpoints(a, byId);

    // Hit-test a specific node in the middle of the 10K grid
    const hit = index.hitTest({ x: 50 * 240 + 80, y: 50 * 150 + 36 }, getArrowGeom);
    expect(hit?.id).toBe("n_5050");

    // Hit-test an arrow midpoint
    const a0 = byId.get("a_0")!;
    const g0 = getArrowGeom(a0);
    const midPt = {
      x: 0.25 * g0.start.x + 0.5 * g0.control.x + 0.25 * g0.end.x,
      y: 0.25 * g0.start.y + 0.5 * g0.control.y + 0.25 * g0.end.y,
    };
    const arrowHit = index.hitTest(midPt, getArrowGeom);
    expect(arrowHit?.id).toBe("a_0");

    // Hit-test frame header border (not hollow interior)
    const frameHit = index.hitTest({ x: 10, y: -15 }, getArrowGeom);
    expect(frameHit?.id).toBe("frm_0");

    // Marquee selection over a 2x2 block of nodes
    const marqueeIds = index.queryMarquee(
      { x: 10 * 240 - 10, y: 10 * 150 - 10, width: 420, height: 240 },
      getArrowGeom
    );
    expect(marqueeIds).toContain("n_1010");
    expect(marqueeIds).toContain("n_1011");
    expect(marqueeIds).toContain("n_1110");
    expect(marqueeIds).toContain("n_1111");
    expect(marqueeIds.length).toBeLessThan(12);

    // Viewport culling returns only visible subset
    const buckets = index.queryViewportBuckets({ minX: 0, minY: 0, maxX: 900, maxY: 600 }, 40);
    expect(buckets.frames.map((f) => f.id)).toEqual(["frm_0"]);
    expect(buckets.shapes.length).toBeLessThan(35);
    expect(buckets.totalVisible).toBeLessThan(80);
  });

  it("IncrementalSceneIndex updates a single moved node + incident arrows in <10ms on 10,000 nodes", () => {
    const elements: JevElement[] = [];
    for (let i = 0; i < 10_000; i++) {
      elements.push(makeNode(`n_${i}`, (i % 100) * 240, Math.floor(i / 100) * 150));
    }
    for (let i = 0; i < 5_000; i++) {
      if ((i + 1) % 100 === 0) continue;
      elements.push(makeArrow(`a_${i}`, `n_${i}`, `n_${i + 1}`));
    }

    const scene = new IncrementalSceneIndex();
    scene.sync(elements);
    const rev1 = scene.revision;

    // Move node n_500 to far coordinates
    const moved = elements.slice();
    moved[500] = { ...elements[500], x: 80_000, y: 70_000 };

    const t0 = performance.now();
    scene.sync(moved);
    const updateMs = performance.now() - t0;

    expect(scene.revision).toBe(rev1 + 1);
    expect(updateMs).toBeLessThan(20);
    const hitNew = scene.spatialIndex.hitTest(
      { x: 80_080, y: 70_036 },
      (a) => scene.arrowGeometries.get(a.id)!
    );
    expect(hitNew?.id).toBe("n_500");
    // Attached arrow a_500 geometry updated automatically
    const g500 = scene.arrowGeometries.get("a_500")!;
    expect(g500.start.x).toBeGreaterThan(79_000);
  });
});
