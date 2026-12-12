import { describe, expect, it } from "vitest";
import { computeSpatialLayout } from "./layout-engine";
import type { LayoutWorkerRequest, LayoutWorkerResponse } from "./layout.worker";
import { WorkerLayoutEngine } from "./worker-layout";
import type { JevElement } from "./types";

function makeClusterGraph(clusterCount: number, nodesPerCluster: number): JevElement[] {
  const elements: JevElement[] = [];
  let seq = 0;

  for (let c = 0; c < clusterCount; c++) {
    const cx = (c % 10) * 1800;
    const cy = Math.floor(c / 10) * 1200;
    elements.push({
      id: `frm_${c}`,
      kind: "frame",
      x: cx - 30,
      y: cy - 40,
      width: 1500,
      height: 950,
      label: `Domain ${c}`,
      tone: "slate",
      seed: c + 1,
      createdAt: seq++,
      updatedAt: seq,
    });

    const ids: string[] = [];
    for (let i = 0; i < nodesPerCluster; i++) {
      const id = `n_${c}_${i}`;
      ids.push(id);
      // Intentionally place nodes overlapping at cluster origin so layout must separate them
      elements.push({
        id,
        kind: i % 5 === 0 ? "database" : "node",
        x: cx + (i % 5) * 10,
        y: cy + Math.floor(i / 5) * 10,
        width: 160,
        height: 72,
        label: `Svc ${c}.${i}`,
        tone: "cobalt",
        seed: seq,
        createdAt: seq++,
        updatedAt: seq,
      });
    }

    // Layered DAG edges inside the cluster
    for (let i = 0; i < nodesPerCluster - 1; i++) {
      elements.push({
        id: `a_${c}_${i}`,
        kind: "arrow",
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        label: "",
        tone: "ink",
        seed: seq,
        fromId: ids[i],
        toId: ids[i + 1],
        createdAt: seq++,
        updatedAt: seq,
      });
      if (i + 4 < nodesPerCluster) {
        elements.push({
          id: `a2_${c}_${i}`,
          kind: "arrow",
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          label: "",
          tone: "ink",
          seed: seq,
          fromId: ids[i],
          toId: ids[i + 4],
          createdAt: seq++,
          updatedAt: seq,
        });
      }
    }
  }
  return elements;
}

describe("Web Worker Spatial Layout Engine", () => {
  it("runs layered-dag layout across 2,000 nodes fast with zero overlapping shapes and re-fitted frames", async () => {
    const graph = makeClusterGraph(20, 100);
    const engine = new WorkerLayoutEngine(null);
    const result = await engine.layout(graph, "layered-dag");

    expect(result.nodeCount).toBe(2_000);
    expect(result.edgeCount).toBeGreaterThan(3_000);
    expect(result.workerDurationMs).toBeLessThan(180);
    expect(result.layersCount).toBeGreaterThan(20);

    // Check cluster 0 has zero pairwise overlapping shapes
    const cluster0Shapes = result.elements.filter((e) => e.id.startsWith("n_0_"));
    expect(cluster0Shapes.length).toBe(100);
    for (let i = 0; i < cluster0Shapes.length; i++) {
      const a = cluster0Shapes[i];
      expect(Number.isFinite(a.x)).toBe(true);
      expect(Number.isFinite(a.y)).toBe(true);
      for (let j = i + 1; j < cluster0Shapes.length; j++) {
        const b = cluster0Shapes[j];
        const overlaps =
          a.x < b.x + b.width &&
          a.x + a.width > b.x &&
          a.y < b.y + b.height &&
          a.y + a.height > b.y;
        expect(overlaps).toBe(false);
      }
    }

    // Check frame 0 encloses all its member nodes cleanly
    const frame0 = result.elements.find((e) => e.id === "frm_0")!;
    for (const s of cluster0Shapes) {
      expect(s.x).toBeGreaterThanOrEqual(frame0.x);
      expect(s.y).toBeGreaterThanOrEqual(frame0.y);
      expect(s.x + s.width).toBeLessThanOrEqual(frame0.x + frame0.width);
      expect(s.y + s.height).toBeLessThanOrEqual(frame0.y + frame0.height);
    }
  });

  it("scales cleanly to 10,000 nodes + 15,000+ edges in layered-dag and force-spatial modes", async () => {
    const graph = makeClusterGraph(100, 100);
    const engine = new WorkerLayoutEngine(null);

    const dagRes = await engine.layout(graph, "layered-dag");
    expect(dagRes.nodeCount).toBe(10_000);
    expect(dagRes.workerDurationMs).toBeLessThan(500);
    expect(dagRes.elements.length).toBe(graph.length);

    const forceRes = await engine.layout(dagRes.elements, "force-spatial", { iterations: 8 });
    expect(forceRes.nodeCount).toBe(10_000);
    expect(forceRes.iterations).toBe(8);
    expect(forceRes.workerDurationMs).toBeLessThan(800);
    for (const el of forceRes.elements) {
      expect(Number.isFinite(el.x)).toBe(true);
      expect(Number.isFinite(el.y)).toBe(true);
    }
  });

  it("transfers Float32Array buffers zero-copy when a Web Worker is present", async () => {
    const transferredCounts: number[] = [];
    const mockWorkerFactory = () => {
      const mock = {
        onmessage: null as ((ev: MessageEvent<LayoutWorkerResponse>) => void) | null,
        onerror: null as ((ev: ErrorEvent) => void) | null,
        postMessage(req: LayoutWorkerRequest, transfer?: Transferable[]) {
          transferredCounts.push(transfer?.length ?? 0);
          queueMicrotask(() => {
            const res = computeSpatialLayout({
              mode: req.mode,
              nodeCount: req.nodeCount,
              edgeCount: req.edgeCount,
              positions: req.positions,
              sizes: req.sizes,
              edges: req.edges,
              clusterIds: req.clusterIds,
              options: req.options,
            });
            mock.onmessage?.({
              data: {
                jobId: req.jobId,
                positions: res.positions,
                durationMs: res.durationMs,
                layersCount: res.layersCount,
                iterations: res.iterations,
                overlapsResolved: res.overlapsResolved,
                mode: res.mode,
              },
            } as MessageEvent<LayoutWorkerResponse>);
          });
        },
        terminate() {},
      };
      return mock as unknown as Worker;
    };

    const graph = makeClusterGraph(2, 25);
    const engine = new WorkerLayoutEngine(mockWorkerFactory);
    const result = await engine.layout(graph, "layered-dag");

    expect(result.usedWorker).toBe(true);
    expect(result.cancelled).toBe(false);
    expect(transferredCounts).toEqual([4]); // positions, sizes, edges, clusterIds buffers
    expect(result.nodeCount).toBe(50);
    engine.terminate();
  });
});
