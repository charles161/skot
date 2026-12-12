import {
  decodeBinarySnapshot,
  decodeDelta,
  encodeBinarySnapshot,
  encodeDelta,
  mergeDelta,
  type BoardDelta,
} from "./delta-codec";
import { computeMaxKnownRev, type BoardSyncState } from "./board-sync";
import type { StoredBoardSnapshot } from "./sync-validation";

const IDB_DB_NAME = "skot-spatial-v1";
const IDB_DB_VERSION = 1;
const SNAPSHOTS_STORE = "snapshots";
const DELTAS_STORE = "deltas";
const DELTAS_ROOM_INDEX = "by_room";

export const DEFAULT_COMPACTION_THRESHOLD = 64;

export interface StoredSnapshotRecord {
  roomId: string;
  format: "binary-v1";
  snapshotBytes: Uint8Array;
  elementCount: number;
  headRev: number;
  compactedAt: number;
  boardTitle: string;
}

export interface StoredDeltaRecord {
  seq?: number;
  roomId: string;
  deltaBytes: Uint8Array;
  headRev: number;
  createdAt: number;
}

export interface IdbLoadResult {
  found: boolean;
  snapshot: StoredBoardSnapshot | null;
  deltaReplayCount: number;
  snapshotBytes: number;
  deltaBytes: number;
  totalLoadMs: number;
}

export interface IdbAppendResult {
  deltaBytes: number;
  pendingDeltas: number;
  compacted: boolean;
  durationMs: number;
}

export interface IdbBoardStats {
  hasSnapshot: boolean;
  snapshotBytes: number;
  pendingDeltas: number;
  pendingDeltaBytes: number;
  totalBytes: number;
  headRev: number;
}

export interface IdbDriver {
  getSnapshot(roomId: string): Promise<StoredSnapshotRecord | null>;
  putSnapshotAndClearDeltas(record: StoredSnapshotRecord): Promise<void>;
  appendDelta(record: StoredDeltaRecord): Promise<number>;
  getDeltas(roomId: string): Promise<StoredDeltaRecord[]>;
  deleteRoom(roomId: string): Promise<void>;
}

/** Deterministic in-memory driver matching exact IndexedDB semantics (for Vitest / SSR). */
export class MemoryIdbDriver implements IdbDriver {
  private snapshots = new Map<string, StoredSnapshotRecord>();
  private deltas = new Map<string, StoredDeltaRecord[]>();
  private nextSeq = 1;

  async getSnapshot(roomId: string): Promise<StoredSnapshotRecord | null> {
    const rec = this.snapshots.get(roomId);
    return rec ? { ...rec, snapshotBytes: new Uint8Array(rec.snapshotBytes) } : null;
  }

  async putSnapshotAndClearDeltas(record: StoredSnapshotRecord): Promise<void> {
    this.snapshots.set(record.roomId, {
      ...record,
      snapshotBytes: new Uint8Array(record.snapshotBytes),
    });
    this.deltas.set(record.roomId, []);
  }

  async appendDelta(record: StoredDeltaRecord): Promise<number> {
    const list = this.deltas.get(record.roomId) ?? [];
    list.push({
      ...record,
      seq: this.nextSeq++,
      deltaBytes: new Uint8Array(record.deltaBytes),
    });
    this.deltas.set(record.roomId, list);
    return list.length;
  }

  async getDeltas(roomId: string): Promise<StoredDeltaRecord[]> {
    const list = this.deltas.get(roomId) ?? [];
    return list.map((d) => ({ ...d, deltaBytes: new Uint8Array(d.deltaBytes) }));
  }

  async deleteRoom(roomId: string): Promise<void> {
    this.snapshots.delete(roomId);
    this.deltas.delete(roomId);
  }
}

/** Real asynchronous browser IndexedDB driver using single-transaction atomic compaction. */
export class BrowserIdbDriver implements IdbDriver {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly dbName = IDB_DB_NAME) {}

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const req = indexedDB.open(this.dbName, IDB_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SNAPSHOTS_STORE)) {
          db.createObjectStore(SNAPSHOTS_STORE, { keyPath: "roomId" });
        }
        if (!db.objectStoreNames.contains(DELTAS_STORE)) {
          const deltaStore = db.createObjectStore(DELTAS_STORE, {
            keyPath: "seq",
            autoIncrement: true,
          });
          deltaStore.createIndex(DELTAS_ROOM_INDEX, "roomId", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
    });
    return this.dbPromise;
  }

  async getSnapshot(roomId: string): Promise<StoredSnapshotRecord | null> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(SNAPSHOTS_STORE, "readonly");
      const req = tx.objectStore(SNAPSHOTS_STORE).get(roomId);
      req.onsuccess = () => resolve((req.result as StoredSnapshotRecord | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB getSnapshot failed"));
    });
  }

  async putSnapshotAndClearDeltas(record: StoredSnapshotRecord): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([SNAPSHOTS_STORE, DELTAS_STORE], "readwrite");
      tx.objectStore(SNAPSHOTS_STORE).put(record);
      const idx = tx.objectStore(DELTAS_STORE).index(DELTAS_ROOM_INDEX);
      const cursorReq = idx.openKeyCursor(IDBKeyRange.only(record.roomId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          tx.objectStore(DELTAS_STORE).delete(cursor.primaryKey);
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB compaction tx failed"));
    });
  }

  async appendDelta(record: StoredDeltaRecord): Promise<number> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(DELTAS_STORE, "readwrite");
      const store = tx.objectStore(DELTAS_STORE);
      store.add({
        roomId: record.roomId,
        deltaBytes: record.deltaBytes,
        headRev: record.headRev,
        createdAt: record.createdAt,
      });
      const countReq = store.index(DELTAS_ROOM_INDEX).count(IDBKeyRange.only(record.roomId));
      let count = 1;
      countReq.onsuccess = () => {
        count = countReq.result;
      };
      tx.oncomplete = () => resolve(count);
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB appendDelta failed"));
    });
  }

  async getDeltas(roomId: string): Promise<StoredDeltaRecord[]> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(DELTAS_STORE, "readonly");
      const req = tx
        .objectStore(DELTAS_STORE)
        .index(DELTAS_ROOM_INDEX)
        .getAll(IDBKeyRange.only(roomId));
      req.onsuccess = () => resolve((req.result as StoredDeltaRecord[] | undefined) ?? []);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB getDeltas failed"));
    });
  }

  async deleteRoom(roomId: string): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([SNAPSHOTS_STORE, DELTAS_STORE], "readwrite");
      tx.objectStore(SNAPSHOTS_STORE).delete(roomId);
      const idx = tx.objectStore(DELTAS_STORE).index(DELTAS_ROOM_INDEX);
      const cursorReq = idx.openKeyCursor(IDBKeyRange.only(roomId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          tx.objectStore(DELTAS_STORE).delete(cursor.primaryKey);
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB deleteRoom failed"));
    });
  }
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * Delta-compacted IndexedDB persistence store for large Skot spatial boards (10,000+ nodes).
 * Incremental edits write tiny binary delta frames (~100 bytes) asynchronously without blocking
 * the main thread, and automatically compact into a single binary snapshot every N operations.
 */
export class SkotIndexedDBStore {
  private readonly driver: IdbDriver;
  private readonly compactionThreshold: number;

  constructor(opts?: { driver?: IdbDriver; compactionThreshold?: number; dbName?: string }) {
    this.driver =
      opts?.driver ??
      (typeof indexedDB !== "undefined"
        ? new BrowserIdbDriver(opts?.dbName ?? IDB_DB_NAME)
        : new MemoryIdbDriver());
    this.compactionThreshold = Math.max(4, opts?.compactionThreshold ?? DEFAULT_COMPACTION_THRESHOLD);
  }

  async saveCompactedSnapshot(
    roomId: string,
    snapshot: StoredBoardSnapshot,
    now = Date.now()
  ): Promise<{ snapshotBytes: number; durationMs: number }> {
    const t0 = nowMs();
    const bytes = encodeBinarySnapshot(snapshot);
    const headRev = computeMaxKnownRev({
      elements: snapshot.elements,
      tombstones: snapshot.tombstones,
      titleRev: snapshot.titleRev,
      tombstoneHorizonRev: snapshot.tombstoneHorizonRev,
    });
    await this.driver.putSnapshotAndClearDeltas({
      roomId,
      format: "binary-v1",
      snapshotBytes: bytes,
      elementCount: snapshot.elements.length,
      headRev,
      compactedAt: now,
      boardTitle: snapshot.boardTitle ?? "",
    });
    return { snapshotBytes: bytes.byteLength, durationMs: nowMs() - t0 };
  }

  async appendDelta(
    roomId: string,
    delta: BoardDelta,
    currentSnapshotForAutoCompact?: StoredBoardSnapshot
  ): Promise<IdbAppendResult> {
    const t0 = nowMs();
    const deltaBytes = encodeDelta(delta);
    const pendingDeltas = await this.driver.appendDelta({
      roomId,
      deltaBytes,
      headRev: delta.headRev,
      createdAt: Date.now(),
    });

    let compacted = false;
    if (pendingDeltas >= this.compactionThreshold) {
      if (currentSnapshotForAutoCompact) {
        await this.saveCompactedSnapshot(roomId, currentSnapshotForAutoCompact);
        compacted = true;
      } else {
        await this.compact(roomId);
        compacted = true;
      }
    }

    return {
      deltaBytes: deltaBytes.byteLength,
      pendingDeltas: compacted ? 0 : pendingDeltas,
      compacted,
      durationMs: nowMs() - t0,
    };
  }

  async loadBoard(roomId: string): Promise<IdbLoadResult> {
    const t0 = nowMs();
    const [snapRec, deltaRecs] = await Promise.all([
      this.driver.getSnapshot(roomId),
      this.driver.getDeltas(roomId),
    ]);

    if (!snapRec && deltaRecs.length === 0) {
      return {
        found: false,
        snapshot: null,
        deltaReplayCount: 0,
        snapshotBytes: 0,
        deltaBytes: 0,
        totalLoadMs: nowMs() - t0,
      };
    }

    const baseSnapshot: StoredBoardSnapshot = snapRec
      ? (decodeBinarySnapshot(snapRec.snapshotBytes) ?? { elements: [] })
      : { elements: [] };

    let state: BoardSyncState = {
      elements: baseSnapshot.elements,
      boardTitle: baseSnapshot.boardTitle ?? "Untitled Board",
      titleRev: baseSnapshot.titleRev,
      titleUpdatedBy: baseSnapshot.titleUpdatedBy,
      titleUpdatedAt: baseSnapshot.titleUpdatedAt,
      tombstones: baseSnapshot.tombstones ?? {},
      tombstoneHorizonRev: baseSnapshot.tombstoneHorizonRev,
      tombstoneHorizonAt: baseSnapshot.tombstoneHorizonAt,
      boardEpoch: baseSnapshot.boardEpoch,
      boardEpochCreatedAt: baseSnapshot.boardEpochCreatedAt,
      baseTimestamp: baseSnapshot.baseTimestamp,
      hasLocalEdits: baseSnapshot.hasLocalEdits ?? true,
    };

    let deltaBytes = 0;
    let replayed = 0;
    for (let i = 0; i < deltaRecs.length; i++) {
      deltaBytes += deltaRecs[i].deltaBytes.byteLength;
      const decoded = decodeDelta(deltaRecs[i].deltaBytes);
      if (!decoded) continue;
      state = mergeDelta(state, decoded).state;
      replayed += 1;
    }

    const snapshot: StoredBoardSnapshot = {
      elements: state.elements,
      boardTitle: state.boardTitle,
      titleRev: state.titleRev,
      titleUpdatedBy: state.titleUpdatedBy,
      titleUpdatedAt: state.titleUpdatedAt,
      tombstones: state.tombstones,
      tombstoneHorizonRev: state.tombstoneHorizonRev,
      tombstoneHorizonAt: state.tombstoneHorizonAt,
      boardEpoch: state.boardEpoch,
      boardEpochCreatedAt: state.boardEpochCreatedAt,
      baseTimestamp: state.baseTimestamp,
      hasLocalEdits: state.hasLocalEdits,
    };

    return {
      found: true,
      snapshot,
      deltaReplayCount: replayed,
      snapshotBytes: snapRec?.snapshotBytes.byteLength ?? 0,
      deltaBytes,
      totalLoadMs: nowMs() - t0,
    };
  }

  async compact(
    roomId: string,
    explicitSnapshot?: StoredBoardSnapshot
  ): Promise<{ compactedOps: number; snapshotBytes: number; durationMs: number }> {
    const t0 = nowMs();
    if (explicitSnapshot) {
      const priorDeltas = await this.driver.getDeltas(roomId);
      const saved = await this.saveCompactedSnapshot(roomId, explicitSnapshot);
      return {
        compactedOps: priorDeltas.length,
        snapshotBytes: saved.snapshotBytes,
        durationMs: nowMs() - t0,
      };
    }
    const loaded = await this.loadBoard(roomId);
    if (!loaded.found || !loaded.snapshot) {
      return { compactedOps: 0, snapshotBytes: 0, durationMs: nowMs() - t0 };
    }
    const saved = await this.saveCompactedSnapshot(roomId, loaded.snapshot);
    return {
      compactedOps: loaded.deltaReplayCount,
      snapshotBytes: saved.snapshotBytes,
      durationMs: nowMs() - t0,
    };
  }

  async getStats(roomId: string): Promise<IdbBoardStats> {
    const [snapRec, deltaRecs] = await Promise.all([
      this.driver.getSnapshot(roomId),
      this.driver.getDeltas(roomId),
    ]);
    const snapshotBytes = snapRec?.snapshotBytes.byteLength ?? 0;
    let pendingDeltaBytes = 0;
    let headRev = snapRec?.headRev ?? 0;
    for (let i = 0; i < deltaRecs.length; i++) {
      pendingDeltaBytes += deltaRecs[i].deltaBytes.byteLength;
      if (deltaRecs[i].headRev > headRev) headRev = deltaRecs[i].headRev;
    }
    return {
      hasSnapshot: snapRec !== null,
      snapshotBytes,
      pendingDeltas: deltaRecs.length,
      pendingDeltaBytes,
      totalBytes: snapshotBytes + pendingDeltaBytes,
      headRev,
    };
  }

  async deleteBoard(roomId: string): Promise<void> {
    await this.driver.deleteRoom(roomId);
  }
}
