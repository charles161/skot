import { isShapeElement } from "./geometry";
import { computeSpatialLayout, type LayoutMode, type LayoutOptions } from "./layout-engine";
import type { LayoutWorkerRequest, LayoutWorkerResponse } from "./layout.worker";
import { isContainerKind } from "./notation-kinds";
import { SpatialIndex } from "./spatial-index";
import type { JevElement } from "./types";

export interface PackedBoardLayout {
  nodeIds: string[];
  containerIds: string[];
  nodeClusterMap: Map<string, string>;
  nodeCount: number;
  edgeCount: number;
  positions: Float32Array;
  sizes: Float32Array;
  edges: Int32Array;
  clusterIds: Int32Array;
}

export interface WorkerLayoutRunResult {
  elements: JevElement[];
  usedWorker: boolean;
  workerDurationMs: number;
  roundTripMs: number;
  nodeCount: number;
  edgeCount: number;
  layersCount: number;
  iterations: number;
  overlapsResolved: number;
  mode: LayoutMode;
  cancelled: boolean;
}

/**
 * Packs board shapes & connectors into flat Transferable Float32Array/Int32Array buffers
 * ready for zero-copy Web Worker transfer.
 */
export function packElementsForLayout(elements: readonly JevElement[]): PackedBoardLayout {
  const containers: JevElement[] = [];
  const shapes: JevElement[] = [];
  const arrows: JevElement[] = [];

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (isContainerKind(el.kind)) containers.push(el);
    else if (el.kind === "arrow") arrows.push(el);
    else if (isShapeElement(el)) shapes.push(el);
  }

  const nodeCount = shapes.length;
  const nodeIds = new Array<string>(nodeCount);
  const idToIndex = new Map<string, number>();
  const positions = new Float32Array(nodeCount * 2);
  const sizes = new Float32Array(nodeCount * 2);
  const clusterIds = new Int32Array(nodeCount).fill(-1);

  // Spatial index over container frames so cluster assignment is O(N log C), never O(N * C)
  const containerIds = containers.map((c) => c.id);
  const containerTree =
    containers.length > 0
      ? new SpatialIndex<number>(9).load(
          containers.map((c, idx) => ({
            id: c.id,
            item: idx,
            order: idx,
            minX: c.x,
            minY: c.y,
            maxX: c.x + c.width,
            maxY: c.y + c.height,
          }))
        )
      : null;

  const nodeClusterMap = new Map<string, string>();
  for (let i = 0; i < nodeCount; i++) {
    const el = shapes[i];
    nodeIds[i] = el.id;
    idToIndex.set(el.id, i);
    positions[i * 2] = el.x;
    positions[i * 2 + 1] = el.y;
    sizes[i * 2] = el.width || 160;
    sizes[i * 2 + 1] = el.height || 72;

    if (containerTree) {
      const cx = el.x + el.width * 0.5;
      const cy = el.y + el.height * 0.5;
      const hits = containerTree.queryPoint(cx, cy, 0);
      if (hits.length > 0) {
        const cIdx = hits[hits.length - 1].item;
        clusterIds[i] = cIdx;
        nodeClusterMap.set(el.id, containers[cIdx].id);
      }
    }
  }

  const validEdges: number[] = [];
  for (let i = 0; i < arrows.length; i++) {
    const a = arrows[i];
    if (!a.fromId || !a.toId) continue;
    const u = idToIndex.get(a.fromId);
    const v = idToIndex.get(a.toId);
    if (u !== undefined && v !== undefined && u !== v) {
      validEdges.push(u, v);
    }
  }
  const edgeCount = validEdges.length / 2;
  const edges = new Int32Array(validEdges);

  return {
    nodeIds,
    containerIds,
    nodeClusterMap,
    nodeCount,
    edgeCount,
    positions,
    sizes,
    edges,
    clusterIds,
  };
}

/**
 * Unpacks Float32Array coordinates back into immutable JevElement updates and re-fits
 * enclosing container frames cleanly around their member nodes.
 */
export function applyLayoutPositions(
  elements: readonly JevElement[],
  packed: Pick<PackedBoardLayout, "nodeIds" | "nodeClusterMap">,
  positions: Float32Array,
  now = Date.now()
): JevElement[] {
  const posById = new Map<string, { x: number; y: number }>();
  for (let i = 0; i < packed.nodeIds.length; i++) {
    const x = positions[i * 2];
    const y = positions[i * 2 + 1];
    if (Number.isFinite(x) && Number.isFinite(y)) {
      posById.set(packed.nodeIds[i], { x: Math.round(x), y: Math.round(y) });
    }
  }

  // Recompute bounding boxes for any container frame whose children moved
  const frameBounds = new Map<
    string,
    { minX: number; minY: number; maxX: number; maxY: number }
  >();
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    const containerId = packed.nodeClusterMap.get(el.id);
    if (!containerId) continue;
    const next = posById.get(el.id);
    const x = next ? next.x : el.x;
    const y = next ? next.y : el.y;
    const b = frameBounds.get(containerId);
    if (!b) {
      frameBounds.set(containerId, {
        minX: x,
        minY: y,
        maxX: x + el.width,
        maxY: y + el.height,
      });
    } else {
      if (x < b.minX) b.minX = x;
      if (y < b.minY) b.minY = y;
      if (x + el.width > b.maxX) b.maxX = x + el.width;
      if (y + el.height > b.maxY) b.maxY = y + el.height;
    }
  }

  const padX = 44;
  const padTop = 58;
  const padBottom = 40;

  return elements.map((el) => {
    const nextPos = posById.get(el.id);
    if (nextPos) {
      if (nextPos.x === el.x && nextPos.y === el.y) return el;
      return { ...el, x: nextPos.x, y: nextPos.y, updatedAt: now };
    }
    const fb = frameBounds.get(el.id);
    if (fb && isContainerKind(el.kind)) {
      const fx = Math.round(fb.minX - padX);
      const fy = Math.round(fb.minY - padTop);
      const fw = Math.round(fb.maxX - fb.minX + padX * 2);
      const fh = Math.round(fb.maxY - fb.minY + padTop + padBottom);
      if (fx === el.x && fy === el.y && fw === el.width && fh === el.height) return el;
      return { ...el, x: fx, y: fy, width: fw, height: fh, updatedAt: now };
    }
    return el;
  });
}

export type WorkerFactory = () => Worker;

/**
 * Dedicated Web Worker layout host with zero-copy Transferable Float32Array handoff
 * and monotonic job cancellation so rapid layout requests never apply stale results.
 */
export class WorkerLayoutEngine {
  private worker: Worker | null = null;
  private nextJobId = 1;
  private activeJobId = 0;
  private pending = new Map<
    number,
    {
      resolve: (res: LayoutWorkerResponse) => void;
      reject: (err: Error) => void;
    }
  >();
  private readonly createWorker: WorkerFactory | null;

  constructor(workerFactory?: WorkerFactory | null) {
    if (workerFactory !== undefined) {
      this.createWorker = workerFactory;
    } else if (typeof Worker !== "undefined") {
      this.createWorker = () =>
        new Worker(new URL("./layout.worker.ts", import.meta.url), {
          type: "module",
        });
    } else {
      this.createWorker = null;
    }
  }

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    if (!this.createWorker) return null;
    try {
      const w = this.createWorker();
      w.onmessage = (event: MessageEvent<LayoutWorkerResponse>) => {
        const res = event.data;
        const handler = this.pending.get(res.jobId);
        if (!handler) return;
        this.pending.delete(res.jobId);
        handler.resolve(res);
      };
      w.onerror = (err) => {
        for (const [, handler] of this.pending) {
          handler.reject(new Error(err.message || "Layout worker error"));
        }
        this.pending.clear();
        this.worker?.terminate();
        this.worker = null;
      };
      this.worker = w;
      return w;
    } catch {
      return null;
    }
  }

  async layout(
    elements: readonly JevElement[],
    mode: LayoutMode = "layered-dag",
    options?: LayoutOptions
  ): Promise<WorkerLayoutRunResult> {
    const startMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const jobId = this.nextJobId++;
    this.activeJobId = jobId;

    const packed = packElementsForLayout(elements);
    if (packed.nodeCount === 0) {
      return {
        elements: [...elements],
        usedWorker: false,
        workerDurationMs: 0,
        roundTripMs: 0,
        nodeCount: 0,
        edgeCount: 0,
        layersCount: 0,
        iterations: 0,
        overlapsResolved: 0,
        mode,
        cancelled: false,
      };
    }

    const worker = this.ensureWorker();
    if (worker) {
      const req: LayoutWorkerRequest = {
        jobId,
        mode,
        nodeCount: packed.nodeCount,
        edgeCount: packed.edgeCount,
        positions: packed.positions,
        sizes: packed.sizes,
        edges: packed.edges,
        clusterIds: packed.clusterIds,
        options,
      };

      const response = await new Promise<LayoutWorkerResponse>((resolve, reject) => {
        this.pending.set(jobId, { resolve, reject });
        // Zero-copy Transferable ownership transfer to the background Web Worker
        worker.postMessage(req, [
          req.positions.buffer,
          req.sizes.buffer,
          req.edges.buffer,
          req.clusterIds.buffer,
        ]);
      });

      const roundTripMs =
        (typeof performance !== "undefined" ? performance.now() : Date.now()) - startMs;
      if (jobId !== this.activeJobId) {
        return {
          elements: [...elements],
          usedWorker: true,
          workerDurationMs: response.durationMs,
          roundTripMs,
          nodeCount: packed.nodeCount,
          edgeCount: packed.edgeCount,
          layersCount: response.layersCount,
          iterations: response.iterations,
          overlapsResolved: response.overlapsResolved,
          mode: response.mode,
          cancelled: true,
        };
      }

      const laidOut = applyLayoutPositions(elements, packed, response.positions);
      return {
        elements: laidOut,
        usedWorker: true,
        workerDurationMs: response.durationMs,
        roundTripMs,
        nodeCount: packed.nodeCount,
        edgeCount: packed.edgeCount,
        layersCount: response.layersCount,
        iterations: response.iterations,
        overlapsResolved: response.overlapsResolved,
        mode: response.mode,
        cancelled: false,
      };
    }

    // Deterministic fallback when Web Workers are unavailable (SSR / Vitest Node)
    const fallback = computeSpatialLayout({
      mode,
      nodeCount: packed.nodeCount,
      edgeCount: packed.edgeCount,
      positions: packed.positions,
      sizes: packed.sizes,
      edges: packed.edges,
      clusterIds: packed.clusterIds,
      options,
    });
    const roundTripMs =
      (typeof performance !== "undefined" ? performance.now() : Date.now()) - startMs;
    const laidOut = applyLayoutPositions(elements, packed, fallback.positions);
    return {
      elements: laidOut,
      usedWorker: false,
      workerDurationMs: fallback.durationMs,
      roundTripMs,
      nodeCount: packed.nodeCount,
      edgeCount: packed.edgeCount,
      layersCount: fallback.layersCount,
      iterations: fallback.iterations,
      overlapsResolved: fallback.overlapsResolved,
      mode: fallback.mode,
      cancelled: jobId !== this.activeJobId,
    };
  }

  terminate(): void {
    this.activeJobId = this.nextJobId++;
    for (const [, handler] of this.pending) {
      handler.reject(new Error("Layout worker terminated"));
    }
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
  }
}
