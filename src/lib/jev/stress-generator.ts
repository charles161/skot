import type { ColorTone, JevElement, ShapeKind } from "./types";

export interface StressBoardStats {
  nodeCount: number;
  edgeCount: number;
  frameCount: number;
  markdownCount: number;
  totalElements: number;
  worldWidth: number;
  worldHeight: number;
}

export interface StressBoardResult {
  elements: JevElement[];
  boardTitle: string;
  stats: StressBoardStats;
}

const DOMAIN_CLUSTERS: ReadonlyArray<{
  name: string;
  tone: ColorTone;
  services: readonly string[];
}> = [
  {
    name: "Edge & Ingress",
    tone: "terracotta",
    services: ["CDN PoP", "WAF Shield", "API Gateway", "TLS Router", "Rate Limiter", "Edge Worker", "DNS Mesh", "Auth Proxy", "Geo LB", "Canary Gate"],
  },
  {
    name: "Identity & Auth",
    tone: "plum",
    services: ["OAuth Core", "Passkey Vault", "JWT Signer", "RBAC Engine", "Session Cache", "Audit Log", "SSO Broker", "Policy Gate", "MFA Service", "Key KMS"],
  },
  {
    name: "Payments Ledger",
    tone: "cobalt",
    services: ["Checkout API", "Ledger Core", "Idempotency DB", "Settlement Job", "Fraud Scorer", "Card Vault", "Payout Queue", "FX Pricer", "Tax Engine", "Recon Worker"],
  },
  {
    name: "Event Streaming",
    tone: "ochre",
    services: ["Kafka Broker", "Ingest Relay", "Schema Reg", "Stream Join", "DLQ Replay", "Outbox Tailer", "Partition Mgr", "CDC Capture", "Event Router", "Backpressure"],
  },
  {
    name: "Storage Mesh",
    tone: "teal",
    services: ["Primary PG", "Read Replica", "Redis Cluster", "Object Store", "WAL Archive", "Shard Router", "Blob Cache", "Index Builder", "Backup Vault", "Snap Store"],
  },
  {
    name: "Search & AI",
    tone: "cobalt",
    services: ["Vector Index", "BM25 Ranker", "Embedding Job", "Query Planner", "Rerank Pool", "Model Router", "Eval Runner", "Prompt Cache", "Feature DB", "Token Guard"],
  },
  {
    name: "Realtime Collab",
    tone: "terracotta",
    services: ["CRDT Sync", "Signal Relay", "Presence Hub", "Cursor Fanout", "Room State", "Delta Codec", "WebRTC TURN", "Compactor", "Snapshot CDN", "Conflict Guard"],
  },
  {
    name: "Observability",
    tone: "slate",
    services: ["Trace Ingest", "Metric Store", "Log Indexer", "Alert Engine", "SLO Tracker", "Flamegraph", "Span Sampler", "Health Probe", "Incident Bus", "RUM Collector"],
  },
  {
    name: "Billing & Metering",
    tone: "teal",
    services: ["Usage Ingest", "Hourly Rollup", "Quota Gate", "Invoice API", "Tier Pricer", "Credit Store", "Meter Compactor", "Stripe Sync", "Cost Forecast", "Export Job"],
  },
  {
    name: "Workflow Engine",
    tone: "ochre",
    services: ["DAG Scheduler", "Task Queue", "Worker Fleet", "Retry Timer", "State Machine", "Cron Trigger", "Lock Manager", "Webhook Sink", "Saga Log", "Step Cache"],
  },
];

const EDGE_LABELS = ["gRPC", "SQL", "pub", "hit", "sync", "auth", "ack", "rpc"] as const;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function kindForSlot(col: number, row: number, isMarkdownSlot: boolean): { kind: ShapeKind; w: number; h: number } {
  if (isMarkdownSlot) return { kind: "markdown", w: 176, h: 78 };
  if (col === 0 && row % 3 === 0) return { kind: "lb", w: 158, h: 66 };
  if (col === 3 || col === 7) return { kind: "diamond", w: 136, h: 72 };
  if (col === 4 || col === 8) return { kind: "queue", w: 162, h: 64 };
  if (col === 5) return { kind: "cache", w: 156, h: 66 };
  if (col === 9) return { kind: "database", w: 156, h: 72 };
  if (col === 2 && row % 4 === 0) return { kind: "external", w: 160, h: 66 };
  return { kind: "node", w: 164, h: 66 };
}

/**
 * Generates a deterministic, realistic distributed-systems architectural board of `nodeCount` nodes
 * (~1.5x edges, organized into framed domain clusters) for 10,000-node spatial engine benchmarking.
 */
export function generateStressArchitectureBoard(
  rawNodeCount = 10_000,
  opts?: { seed?: number; includeMarkdownNodes?: boolean }
): StressBoardResult {
  const nodeCount = Math.max(10, Math.min(25_000, Math.floor(rawNodeCount)));
  const rng = mulberry32(opts?.seed ?? 20261212);
  const includeMarkdown = opts?.includeMarkdownNodes ?? true;

  const nodesPerCluster = Math.min(100, nodeCount);
  const clusterCount = Math.ceil(nodeCount / nodesPerCluster);
  const macroCols = Math.ceil(Math.sqrt(clusterCount));

  const colsPerCluster = Math.min(10, Math.ceil(Math.sqrt(nodesPerCluster)));
  const rowsPerCluster = Math.ceil(nodesPerCluster / colsPerCluster);

  const stepX = 212;
  const stepY = 122;
  const padX = 44;
  const padTop = 58;
  const padBottom = 38;
  const frameW = (colsPerCluster - 1) * stepX + 176 + padX * 2;
  const frameH = (rowsPerCluster - 1) * stepY + 78 + padTop + padBottom;
  const clusterStrideX = frameW + 220;
  const clusterStrideY = frameH + 200;

  const frames: JevElement[] = [];
  const shapes: JevElement[] = [];
  const arrows: JevElement[] = [];
  const clusterNodeIds: string[][] = [];

  const baseTs = 1_760_000_000_000;
  let seq = 1;
  let placedNodes = 0;
  let markdownCount = 0;

  for (let c = 0; c < clusterCount; c++) {
    const domain = DOMAIN_CLUSTERS[c % DOMAIN_CLUSTERS.length];
    const regionIdx = Math.floor(c / DOMAIN_CLUSTERS.length) + 1;
    const gc = c % macroCols;
    const gr = Math.floor(c / macroCols);
    const fx = gc * clusterStrideX;
    const fy = gr * clusterStrideY;

    const remaining = nodeCount - placedNodes;
    const countInCluster = Math.min(nodesPerCluster, remaining);
    if (countInCluster <= 0) break;

    frames.push({
      id: `bench_frm_${c}`,
      kind: "frame",
      x: fx,
      y: fy,
      width: frameW,
      height: frameH,
      label: `${domain.name} · R${regionIdx}`,
      tone: domain.tone,
      seed: seq,
      createdAt: baseTs + seq,
      updatedAt: baseTs + seq,
      rev: 1,
    });
    seq += 1;

    const cIds: string[] = new Array(countInCluster);
    for (let local = 0; local < countInCluster; local++) {
      const col = local % colsPerCluster;
      const row = Math.floor(local / colsPerCluster);
      const isMd = includeMarkdown && local === 0 && c % 2 === 0;
      const { kind, w, h } = kindForSlot(col, row, isMd);
      if (isMd) markdownCount += 1;

      const x = fx + padX + col * stepX;
      const y = fy + padTop + row * stepY;
      const svcName = domain.services[(local + c) % domain.services.length];
      const id = `bench_n_${placedNodes}`;
      cIds[local] = id;

      shapes.push({
        id,
        kind,
        x,
        y,
        width: w,
        height: h,
        label: isMd ? `${domain.name} SLO` : `${svcName} ${local + 1}`,
        sublabel: isMd
          ? `- [x] R-Tree indexed\n- [ ] p99 < 14ms`
          : kind === "database"
            ? `shard-${(c % 8) + 1}`
            : undefined,
        tone: col === 9 ? "teal" : col === 4 ? "ochre" : col === 3 ? "plum" : domain.tone,
        seed: seq,
        createdAt: baseTs + seq,
        updatedAt: baseTs + seq,
        rev: 1,
      });
      seq += 1;
      placedNodes += 1;
    }

    clusterNodeIds.push(cIds);

    // Intra-cluster DAG connectors (~1.45 edges per node)
    for (let local = 0; local < countInCluster; local++) {
      const col = local % colsPerCluster;
      const fromId = cIds[local];

      // Horizontal tier flow (col -> col + 1)
      if (col + 1 < colsPerCluster && local + 1 < countInCluster) {
        const labeled = (local + c) % 7 === 0;
        arrows.push({
          id: `bench_e_${arrows.length}`,
          kind: "arrow",
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          label: labeled ? EDGE_LABELS[(local + c) % EDGE_LABELS.length] : "",
          tone: domain.tone,
          seed: seq,
          fromId,
          toId: cIds[local + 1],
          arrowStyle: "straight",
          createdAt: baseTs + seq,
          updatedAt: baseTs + seq,
          rev: 1,
        });
        seq += 1;
      }

      // Vertical fanout / replication edge (row -> row + 1 on 60% of slots)
      const below = local + colsPerCluster;
      if (below < countInCluster && (col % 2 === 0 || rng() < 0.22)) {
        arrows.push({
          id: `bench_e_${arrows.length}`,
          kind: "arrow",
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          label: "",
          tone: "slate",
          seed: seq,
          fromId,
          toId: cIds[below],
          arrowStyle: "straight",
          dashed: col === 4 || col === 8,
          createdAt: baseTs + seq,
          updatedAt: baseTs + seq,
          rev: 1,
        });
        seq += 1;
      }
    }
  }

  // Cross-cluster backbone highways linking adjacent clusters (horizontal + vertical)
  const macroRows = Math.ceil(clusterNodeIds.length / macroCols);
  for (let c = 0; c < clusterNodeIds.length; c++) {
    const gc = c % macroCols;
    const gr = Math.floor(c / macroCols);
    const srcCluster = clusterNodeIds[c];

    if (gc + 1 < macroCols && c + 1 < clusterNodeIds.length) {
      const rightCluster = clusterNodeIds[c + 1];
      const lanes = Math.min(3, rowsPerCluster);
      for (let lane = 0; lane < lanes; lane++) {
        const r = Math.min(rowsPerCluster - 1, lane * 3 + 1);
        const fromIdx = Math.min(srcCluster.length - 1, r * colsPerCluster + (colsPerCluster - 1));
        const toIdx = Math.min(rightCluster.length - 1, r * colsPerCluster);
        if (srcCluster[fromIdx] && rightCluster[toIdx]) {
          arrows.push({
            id: `bench_e_${arrows.length}`,
            kind: "arrow",
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            label: lane === 0 ? "mesh" : "",
            tone: "ink",
            seed: seq,
            fromId: srcCluster[fromIdx],
            toId: rightCluster[toIdx],
            arrowStyle: "straight",
            createdAt: baseTs + seq,
            updatedAt: baseTs + seq,
            rev: 1,
          });
          seq += 1;
        }
      }
    }

    if (gr + 1 < macroRows && c + macroCols < clusterNodeIds.length) {
      const bottomCluster = clusterNodeIds[c + macroCols];
      const lanes = Math.min(2, colsPerCluster);
      for (let lane = 0; lane < lanes; lane++) {
        const col = Math.min(colsPerCluster - 1, lane * 4 + 2);
        const fromIdx = Math.min(srcCluster.length - 1, (rowsPerCluster - 1) * colsPerCluster + col);
        const toIdx = Math.min(bottomCluster.length - 1, col);
        if (srcCluster[fromIdx] && bottomCluster[toIdx]) {
          arrows.push({
            id: `bench_e_${arrows.length}`,
            kind: "arrow",
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            label: "",
            tone: "slate",
            seed: seq,
            fromId: srcCluster[fromIdx],
            toId: bottomCluster[toIdx],
            arrowStyle: "straight",
            dashed: true,
            createdAt: baseTs + seq,
            updatedAt: baseTs + seq,
            rev: 1,
          });
          seq += 1;
        }
      }
    }
  }

  const elements: JevElement[] = [...frames, ...shapes, ...arrows];
  const worldWidth = macroCols * clusterStrideX - 220;
  const worldHeight = macroRows * clusterStrideY - 200;

  return {
    elements,
    boardTitle: `Skot ${nodeCount.toLocaleString()}-Node Spatial Architecture`,
    stats: {
      nodeCount: shapes.length,
      edgeCount: arrows.length,
      frameCount: frames.length,
      markdownCount,
      totalElements: elements.length,
      worldWidth,
      worldHeight,
    },
  };
}
