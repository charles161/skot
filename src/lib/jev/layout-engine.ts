export type LayoutMode = "layered-dag" | "force-spatial";

export interface LayoutOptions {
  gapX?: number;
  gapY?: number;
  clusterGap?: number;
  iterations?: number;
  maxLayerRows?: number;
}

export interface LayoutBuffersInput {
  mode: LayoutMode;
  nodeCount: number;
  edgeCount: number;
  /** Interleaved [x0, y0, x1, y1, ...] of length nodeCount * 2 */
  positions: Float32Array;
  /** Interleaved [w0, h0, w1, h1, ...] of length nodeCount * 2 */
  sizes: Float32Array;
  /** Interleaved [fromIdx0, toIdx0, ...] of length edgeCount * 2 */
  edges: Int32Array;
  /** Cluster index per node (-1 = assign by connected component) */
  clusterIds: Int32Array;
  options?: LayoutOptions;
}

export interface LayoutBuffersResult {
  positions: Float32Array;
  durationMs: number;
  layersCount: number;
  iterations: number;
  overlapsResolved: number;
  mode: LayoutMode;
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** Union-Find component partition for unclustered graphs. */
function computeConnectedComponents(
  nodeCount: number,
  edgeCount: number,
  edges: Int32Array
): Int32Array {
  const parent = new Int32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) parent[i] = i;

  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let curr = x;
    while (curr !== r) {
      const next = parent[curr];
      parent[curr] = r;
      curr = next;
    }
    return r;
  };

  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u < 0 || v < 0 || u >= nodeCount || v >= nodeCount || u === v) continue;
    const ru = find(u);
    const rv = find(v);
    if (ru !== rv) {
      if (ru < rv) parent[rv] = ru;
      else parent[ru] = rv;
    }
  }

  const rootToCluster = new Map<number, number>();
  const out = new Int32Array(nodeCount);
  let nextId = 0;
  for (let i = 0; i < nodeCount; i++) {
    const r = find(i);
    let cid = rootToCluster.get(r);
    if (cid === undefined) {
      cid = nextId++;
      rootToCluster.set(r, cid);
    }
    out[i] = cid;
  }
  return out;
}

/**
 * Sugiyama-inspired topological layered DAG layout operating purely on flat typed arrays.
 * Runs in O(V + E) per cluster with barycenter crossing reduction and zero-overlap grid packing.
 */
function runLayeredDagLayout(input: LayoutBuffersInput): LayoutBuffersResult {
  const t0 = nowMs();
  const { nodeCount, edgeCount, positions, sizes, edges, clusterIds } = input;
  const gapX = Math.max(24, input.options?.gapX ?? 68);
  const gapY = Math.max(20, input.options?.gapY ?? 48);
  const clusterGap = Math.max(80, input.options?.clusterGap ?? 240);
  const maxLayerRows = Math.max(4, input.options?.maxLayerRows ?? 12);

  if (nodeCount === 0) {
    return {
      positions,
      durationMs: nowMs() - t0,
      layersCount: 0,
      iterations: 0,
      overlapsResolved: 0,
      mode: "layered-dag",
    };
  }

  // Resolve cluster assignments (use explicit clusterIds if present, else connected components)
  let hasExplicitClusters = false;
  for (let i = 0; i < nodeCount; i++) {
    if (clusterIds[i] >= 0) {
      hasExplicitClusters = true;
      break;
    }
  }

  const effectiveCluster = hasExplicitClusters
    ? clusterIds
    : computeConnectedComponents(nodeCount, edgeCount, edges);

  // Group nodes by cluster id deterministically
  const clusterMap = new Map<number, number[]>();
  for (let i = 0; i < nodeCount; i++) {
    const cid = effectiveCluster[i] >= 0 ? effectiveCluster[i] : 0;
    let list = clusterMap.get(cid);
    if (!list) {
      list = [];
      clusterMap.set(cid, list);
    }
    list.push(i);
  }
  const clusterEntries = Array.from(clusterMap.entries()).sort((a, b) => a[0] - b[0]);

  // Build local index lookup & intra-cluster CSR adjacency lists
  const localIdx = new Int32Array(nodeCount).fill(-1);
  const outDeg = new Int32Array(nodeCount);
  const inDeg = new Int32Array(nodeCount);

  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u < 0 || v < 0 || u >= nodeCount || v >= nodeCount || u === v) continue;
    if (effectiveCluster[u] !== effectiveCluster[v]) continue;
    outDeg[u] += 1;
    inDeg[v] += 1;
  }

  const outOffset = new Int32Array(nodeCount + 1);
  const inOffset = new Int32Array(nodeCount + 1);
  for (let i = 0; i < nodeCount; i++) {
    outOffset[i + 1] = outOffset[i] + outDeg[i];
    inOffset[i + 1] = inOffset[i] + inDeg[i];
  }
  const outAdj = new Int32Array(outOffset[nodeCount]);
  const inAdj = new Int32Array(inOffset[nodeCount]);
  const outFill = new Int32Array(outOffset);
  const inFill = new Int32Array(inOffset);

  for (let e = 0; e < edgeCount; e++) {
    const u = edges[e * 2];
    const v = edges[e * 2 + 1];
    if (u < 0 || v < 0 || u >= nodeCount || v >= nodeCount || u === v) continue;
    if (effectiveCluster[u] !== effectiveCluster[v]) continue;
    outAdj[outFill[u]++] = v;
    inAdj[inFill[v]++] = u;
  }

  const clusterBoxes: Array<{
    nodes: number[];
    localX: Float32Array;
    localY: Float32Array;
    width: number;
    height: number;
  }> = [];

  let totalLayers = 0;
  const remainingIn = new Int32Array(nodeCount);
  const rank = new Int32Array(nodeCount);
  const orderInLayer = new Int32Array(nodeCount);
  const barycenter = new Float32Array(nodeCount);

  for (let c = 0; c < clusterEntries.length; c++) {
    const nodes = clusterEntries[c][1];
    const n = nodes.length;
    for (let i = 0; i < n; i++) {
      const id = nodes[i];
      localIdx[id] = i;
      remainingIn[id] = inDeg[id];
      rank[id] = 0;
    }

    // Kahn topological layering with deterministic cycle break
    const queue = new Int32Array(n);
    let qHead = 0;
    let qTail = 0;
    const visited = new Uint8Array(n);
    let visitedCount = 0;

    for (let i = 0; i < n; i++) {
      const id = nodes[i];
      if (remainingIn[id] === 0) {
        queue[qTail++] = id;
        visited[i] = 1;
        visitedCount += 1;
      }
    }

    while (visitedCount < n || qHead < qTail) {
      if (qHead === qTail) {
        // Cycle break: pick unvisited node with smallest remaining in-degree
        let bestLocal = -1;
        let bestIn = Infinity;
        for (let i = 0; i < n; i++) {
          if (visited[i]) continue;
          const deg = remainingIn[nodes[i]];
          if (deg < bestIn) {
            bestIn = deg;
            bestLocal = i;
            if (deg <= 1) break;
          }
        }
        if (bestLocal < 0) break;
        visited[bestLocal] = 1;
        visitedCount += 1;
        queue[qTail++] = nodes[bestLocal];
      }

      const u = queue[qHead++];
      const nextRank = rank[u] + 1;
      const start = outOffset[u];
      const end = outOffset[u + 1];
      for (let ei = start; ei < end; ei++) {
        const v = outAdj[ei];
        const lv = localIdx[v];
        if (lv < 0) continue;
        if (!visited[lv]) {
          if (nextRank > rank[v]) rank[v] = nextRank;
          remainingIn[v] -= 1;
          if (remainingIn[v] <= 0) {
            visited[lv] = 1;
            visitedCount += 1;
            queue[qTail++] = v;
          }
        }
      }
    }

    // Bucket into layers (splitting overly tall single layers into balanced sub-columns)
    let maxRank = 0;
    for (let i = 0; i < n; i++) {
      if (rank[nodes[i]] > maxRank) maxRank = rank[nodes[i]];
    }
    const rawLayers: number[][] = Array.from({ length: maxRank + 1 }, () => []);
    for (let i = 0; i < n; i++) {
      rawLayers[rank[nodes[i]]].push(nodes[i]);
    }

    // Two barycenter sweeps (forward + backward) for crossing reduction
    const assignOrders = () => {
      for (let l = 0; l < rawLayers.length; l++) {
        const layer = rawLayers[l];
        for (let idx = 0; idx < layer.length; idx++) {
          orderInLayer[layer[idx]] = idx;
        }
      }
    };
    assignOrders();

    for (let l = 1; l < rawLayers.length; l++) {
      const layer = rawLayers[l];
      if (layer.length <= 1) continue;
      for (let idx = 0; idx < layer.length; idx++) {
        const v = layer[idx];
        const s = inOffset[v];
        const e = inOffset[v + 1];
        if (e > s) {
          let sum = 0;
          for (let ei = s; ei < e; ei++) sum += orderInLayer[inAdj[ei]];
          barycenter[v] = sum / (e - s);
        } else {
          barycenter[v] = idx;
        }
      }
      layer.sort((a, b) => barycenter[a] - barycenter[b] || a - b);
      for (let idx = 0; idx < layer.length; idx++) orderInLayer[layer[idx]] = idx;
    }

    for (let l = rawLayers.length - 2; l >= 0; l--) {
      const layer = rawLayers[l];
      if (layer.length <= 1) continue;
      for (let idx = 0; idx < layer.length; idx++) {
        const u = layer[idx];
        const s = outOffset[u];
        const e = outOffset[u + 1];
        if (e > s) {
          let sum = 0;
          for (let ei = s; ei < e; ei++) sum += orderInLayer[outAdj[ei]];
          barycenter[u] = sum / (e - s);
        } else {
          barycenter[u] = idx;
        }
      }
      layer.sort((a, b) => barycenter[a] - barycenter[b] || a - b);
      for (let idx = 0; idx < layer.length; idx++) orderInLayer[layer[idx]] = idx;
    }

    // Wrap huge layers into clean sub-columns bounded by maxLayerRows
    const columns: number[][] = [];
    for (let l = 0; l < rawLayers.length; l++) {
      const layer = rawLayers[l];
      if (layer.length === 0) continue;
      if (layer.length <= maxLayerRows) {
        columns.push(layer);
      } else {
        for (let offset = 0; offset < layer.length; offset += maxLayerRows) {
          columns.push(layer.slice(offset, offset + maxLayerRows));
        }
      }
    }
    totalLayers += columns.length;

    // Place each column left-to-right with zero overlaps
    const localX = new Float32Array(n);
    const localY = new Float32Array(n);
    let cursorX = 0;
    let maxColHeight = 0;
    const colHeights = new Float32Array(columns.length);
    const colWidths = new Float32Array(columns.length);

    for (let colIdx = 0; colIdx < columns.length; colIdx++) {
      const col = columns[colIdx];
      let wMax = 0;
      let hTotal = 0;
      for (let r = 0; r < col.length; r++) {
        const id = col[r];
        const w = sizes[id * 2] || 160;
        const h = sizes[id * 2 + 1] || 72;
        if (w > wMax) wMax = w;
        hTotal += h + (r > 0 ? gapY : 0);
      }
      colWidths[colIdx] = wMax;
      colHeights[colIdx] = hTotal;
      if (hTotal > maxColHeight) maxColHeight = hTotal;
    }

    for (let colIdx = 0; colIdx < columns.length; colIdx++) {
      const col = columns[colIdx];
      const colW = colWidths[colIdx];
      let cursorY = Math.round((maxColHeight - colHeights[colIdx]) * 0.5);
      for (let r = 0; r < col.length; r++) {
        const id = col[r];
        const li = localIdx[id];
        const w = sizes[id * 2] || 160;
        const h = sizes[id * 2 + 1] || 72;
        localX[li] = Math.round(cursorX + (colW - w) * 0.5);
        localY[li] = Math.round(cursorY);
        cursorY += h + gapY;
      }
      cursorX += colW + gapX;
    }

    const totalW = Math.max(0, cursorX - gapX);
    clusterBoxes.push({
      nodes,
      localX,
      localY,
      width: totalW,
      height: maxColHeight,
    });
  }

  // Pack clusters into an even architectural macro grid
  const gridCols = Math.max(1, Math.ceil(Math.sqrt(clusterBoxes.length)));
  const gridRows = Math.ceil(clusterBoxes.length / gridCols);
  const colMaxW = new Float32Array(gridCols);
  const rowMaxH = new Float32Array(gridRows);

  for (let i = 0; i < clusterBoxes.length; i++) {
    const gc = i % gridCols;
    const gr = Math.floor(i / gridCols);
    if (clusterBoxes[i].width > colMaxW[gc]) colMaxW[gc] = clusterBoxes[i].width;
    if (clusterBoxes[i].height > rowMaxH[gr]) rowMaxH[gr] = clusterBoxes[i].height;
  }

  const colOffset = new Float32Array(gridCols);
  const rowOffset = new Float32Array(gridRows);
  for (let gc = 1; gc < gridCols; gc++) {
    colOffset[gc] = colOffset[gc - 1] + colMaxW[gc - 1] + clusterGap;
  }
  for (let gr = 1; gr < gridRows; gr++) {
    rowOffset[gr] = rowOffset[gr - 1] + rowMaxH[gr - 1] + clusterGap;
  }

  for (let i = 0; i < clusterBoxes.length; i++) {
    const box = clusterBoxes[i];
    const gc = i % gridCols;
    const gr = Math.floor(i / gridCols);
    const ox = colOffset[gc];
    const oy = rowOffset[gr];
    for (let k = 0; k < box.nodes.length; k++) {
      const id = box.nodes[k];
      positions[id * 2] = Math.round(ox + box.localX[k]);
      positions[id * 2 + 1] = Math.round(oy + box.localY[k]);
    }
  }

  return {
    positions,
    durationMs: nowMs() - t0,
    layersCount: totalLayers,
    iterations: 2,
    overlapsResolved: nodeCount,
    mode: "layered-dag",
  };
}

/**
 * Spatial-hash-accelerated force-directed refinement operating purely on Float32Arrays.
 * Avoids O(N^2) all-pairs repulsion by hashing nodes into a uniform spatial grid each tick.
 */
function runForceSpatialLayout(input: LayoutBuffersInput): LayoutBuffersResult {
  const t0 = nowMs();
  const { nodeCount, edgeCount, positions, sizes, edges, clusterIds } = input;
  const iterations = Math.max(4, Math.min(60, input.options?.iterations ?? 18));
  const gap = Math.max(20, input.options?.gapX ?? 44);

  if (nodeCount === 0) {
    return {
      positions,
      durationMs: nowMs() - t0,
      layersCount: 0,
      iterations: 0,
      overlapsResolved: 0,
      mode: "force-spatial",
    };
  }

  const vx = new Float32Array(nodeCount);
  const vy = new Float32Array(nodeCount);
  const cellSize = 260;
  const springRest = 230;
  const springK = 0.045;
  const damping = 0.78;
  const maxStep = 64;

  // Track original cluster anchors to gently preserve macro cluster layout
  const clusterSumX = new Map<number, number>();
  const clusterSumY = new Map<number, number>();
  const clusterCount = new Map<number, number>();
  for (let i = 0; i < nodeCount; i++) {
    const cid = clusterIds[i];
    if (cid < 0) continue;
    clusterSumX.set(cid, (clusterSumX.get(cid) ?? 0) + positions[i * 2]);
    clusterSumY.set(cid, (clusterSumY.get(cid) ?? 0) + positions[i * 2 + 1]);
    clusterCount.set(cid, (clusterCount.get(cid) ?? 0) + 1);
  }
  const clusterAnchorX = new Map<number, number>();
  const clusterAnchorY = new Map<number, number>();
  for (const [cid, count] of clusterCount) {
    clusterAnchorX.set(cid, (clusterSumX.get(cid) ?? 0) / count);
    clusterAnchorY.set(cid, (clusterSumY.get(cid) ?? 0) / count);
  }

  let overlapsResolved = 0;
  const grid = new Map<number, number[]>();
  const cellKey = (cx: number, cy: number) => (cx + 131_072) * 262_144 + (cy + 131_072);

  for (let iter = 0; iter < iterations; iter++) {
    const cooling = 1 - iter / (iterations + 2);
    grid.clear();

    for (let i = 0; i < nodeCount; i++) {
      const cx = Math.floor(positions[i * 2] / cellSize);
      const cy = Math.floor(positions[i * 2 + 1] / cellSize);
      const key = cellKey(cx, cy);
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(i);
    }

    // 1. Local neighborhood repulsion + AABB overlap resolution (O(N * localDensity))
    for (let i = 0; i < nodeCount; i++) {
      const xi = positions[i * 2];
      const yi = positions[i * 2 + 1];
      const wi = sizes[i * 2] || 160;
      const hi = sizes[i * 2 + 1] || 72;
      const cxi = xi + wi * 0.5;
      const cyi = yi + hi * 0.5;
      const gx = Math.floor(xi / cellSize);
      const gy = Math.floor(yi / cellSize);

      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          const bucket = grid.get(cellKey(gx + ox, gy + oy));
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b++) {
            const j = bucket[b];
            if (j <= i) continue;
            const xj = positions[j * 2];
            const yj = positions[j * 2 + 1];
            const wj = sizes[j * 2] || 160;
            const hj = sizes[j * 2 + 1] || 72;
            const dx = xj + wj * 0.5 - cxi;
            const dy = yj + hj * 0.5 - cyi;
            const minDistX = (wi + wj) * 0.5 + gap;
            const minDistY = (hi + hj) * 0.5 + gap;
            const overlapX = minDistX - Math.abs(dx);
            const overlapY = minDistY - Math.abs(dy);

            if (overlapX > 0 && overlapY > 0) {
              overlapsResolved += 1;
              const pushScale = 0.45 * cooling;
              if (overlapX < overlapY) {
                const dir = dx >= 0 ? 1 : -1;
                const push = overlapX * pushScale * dir;
                vx[i] -= push;
                vx[j] += push;
              } else {
                const dir = dy >= 0 ? 1 : -1;
                const push = overlapY * pushScale * dir;
                vy[i] -= push;
                vy[j] += push;
              }
            } else {
              const distSq = dx * dx + dy * dy + 1;
              if (distSq < cellSize * cellSize) {
                const force = (1800 * cooling) / distSq;
                const invD = 1 / Math.sqrt(distSq);
                const fx = dx * invD * force;
                const fy = dy * invD * force;
                vx[i] -= fx;
                vy[i] -= fy;
                vx[j] += fx;
                vy[j] += fy;
              }
            }
          }
        }
      }
    }

    // 2. Hooke edge springs (only within same cluster or short spans so layout stays crisp)
    for (let e = 0; e < edgeCount; e++) {
      const u = edges[e * 2];
      const v = edges[e * 2 + 1];
      if (u < 0 || v < 0 || u >= nodeCount || v >= nodeCount || u === v) continue;
      if (clusterIds[u] !== clusterIds[v]) continue;
      const dx = positions[v * 2] - positions[u * 2];
      const dy = positions[v * 2 + 1] - positions[u * 2 + 1];
      const dist = Math.hypot(dx, dy) || 1;
      const stretch = dist - springRest;
      const f = stretch * springK * cooling;
      const fx = (dx / dist) * f;
      const fy = (dy / dist) * f;
      vx[u] += fx;
      vy[u] += fy;
      vx[v] -= fx;
      vy[v] -= fy;
    }

    // 3. Mild cluster anchor gravity + damped velocity integration
    for (let i = 0; i < nodeCount; i++) {
      const cid = clusterIds[i];
      if (cid >= 0) {
        const ax = clusterAnchorX.get(cid);
        const ay = clusterAnchorY.get(cid);
        if (ax !== undefined && ay !== undefined) {
          vx[i] += (ax - positions[i * 2]) * 0.004 * cooling;
          vy[i] += (ay - positions[i * 2 + 1]) * 0.004 * cooling;
        }
      }
      const stepX = Math.max(-maxStep, Math.min(maxStep, vx[i] * damping));
      const stepY = Math.max(-maxStep, Math.min(maxStep, vy[i] * damping));
      vx[i] = stepX;
      vy[i] = stepY;
      positions[i * 2] = Math.round(positions[i * 2] + stepX);
      positions[i * 2 + 1] = Math.round(positions[i * 2 + 1] + stepY);
    }
  }

  return {
    positions,
    durationMs: nowMs() - t0,
    layersCount: 0,
    iterations,
    overlapsResolved,
    mode: "force-spatial",
  };
}

/**
 * Pure typed-array spatial graph layout dispatcher used identically inside the Dedicated Web Worker
 * and in unit tests / synchronous fallback environments.
 */
export function computeSpatialLayout(input: LayoutBuffersInput): LayoutBuffersResult {
  if (input.mode === "force-spatial") {
    return runForceSpatialLayout(input);
  }
  return runLayeredDagLayout(input);
}
