/// <reference lib="webworker" />

import { computeSpatialLayout, type LayoutMode, type LayoutOptions } from "./layout-engine";

export interface LayoutWorkerRequest {
  jobId: number;
  mode: LayoutMode;
  nodeCount: number;
  edgeCount: number;
  positions: Float32Array;
  sizes: Float32Array;
  edges: Int32Array;
  clusterIds: Int32Array;
  options?: LayoutOptions;
}

export interface LayoutWorkerResponse {
  jobId: number;
  positions: Float32Array;
  durationMs: number;
  layersCount: number;
  iterations: number;
  overlapsResolved: number;
  mode: LayoutMode;
}

const workerScope = self as unknown as DedicatedWorkerGlobalScope;

workerScope.onmessage = (event: MessageEvent<LayoutWorkerRequest>) => {
  const req = event.data;
  const result = computeSpatialLayout({
    mode: req.mode,
    nodeCount: req.nodeCount,
    edgeCount: req.edgeCount,
    positions: req.positions,
    sizes: req.sizes,
    edges: req.edges,
    clusterIds: req.clusterIds,
    options: req.options,
  });

  const reply: LayoutWorkerResponse = {
    jobId: req.jobId,
    positions: result.positions,
    durationMs: result.durationMs,
    layersCount: result.layersCount,
    iterations: result.iterations,
    overlapsResolved: result.overlapsResolved,
    mode: result.mode,
  };

  // Zero-copy Transferable return of Float32Array coordinate buffer
  workerScope.postMessage(reply, [result.positions.buffer]);
};
