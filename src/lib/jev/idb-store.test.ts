import { describe, expect, it } from "vitest";
import type { BoardSyncState } from "./board-sync";
import { computeBoardDelta } from "./delta-codec";
import { MemoryIdbDriver, SkotIndexedDBStore } from "./idb-store";
import type { JevElement } from "./types";

function makeNode(id: string, x: number, y: number, rev = 1, updatedAt = 1000): JevElement {
  return {
    id,
    kind: "node",
    x,
    y,
    width: 160,
    height: 72,
    label: id,
    tone: "teal",
    seed: 7,
    createdAt: 1000,
    updatedAt,
    updatedBy: "local",
    rev,
  };
}

describe("SkotIndexedDBStore (delta-compacted persistence)", () => {
  it("appends incremental binary deltas fast and replays them cleanly on reload", async () => {
    const store = new SkotIndexedDBStore({
      driver: new MemoryIdbDriver(),
      compactionThreshold: 10,
    });

    const baseEls: JevElement[] = [];
    for (let i = 0; i < 2_000; i++) {
      baseEls.push(makeNode(`n_${i}`, (i % 50) * 200, Math.floor(i / 50) * 120));
    }

    const baseSnap = {
      elements: baseEls,
      boardTitle: "Large Board",
      titleRev: 1,
      boardEpoch: "bep_idb1",
      hasLocalEdits: true,
    };
    const saved = await store.saveCompactedSnapshot("room_1", baseSnap);
    expect(saved.snapshotBytes).toBeGreaterThan(10_000);

    // Apply 5 incremental edits without re-serializing all 2,000 nodes
    let prevState: BoardSyncState = {
      elements: baseEls,
      boardTitle: "Large Board",
      titleRev: 1,
      tombstones: {},
      boardEpoch: "bep_idb1",
      hasLocalEdits: true,
    };

    for (let step = 1; step <= 5; step++) {
      const nextEls = prevState.elements.slice();
      const idx = step * 10;
      nextEls[idx] = {
        ...nextEls[idx],
        x: 5000 + step,
        rev: step + 1,
        updatedAt: 2000 + step,
      };
      const nextState: BoardSyncState = { ...prevState, elements: nextEls };
      const delta = computeBoardDelta(prevState, nextState, "local");
      const res = await store.appendDelta("room_1", delta);
      expect(res.deltaBytes).toBeLessThan(180);
      expect(res.compacted).toBe(false);
      prevState = nextState;
    }

    const loaded = await store.loadBoard("room_1");
    expect(loaded.found).toBe(true);
    expect(loaded.deltaReplayCount).toBe(5);
    expect(loaded.snapshot!.elements.length).toBe(2_000);
    expect(loaded.snapshot!.elements.find((e) => e.id === "n_50")?.x).toBe(5005);
  });

  it("automatically compacts delta op log into a fresh binary snapshot once threshold is reached", async () => {
    const store = new SkotIndexedDBStore({
      driver: new MemoryIdbDriver(),
      compactionThreshold: 4,
    });

    const el = makeNode("a", 10, 20, 1, 1000);
    await store.saveCompactedSnapshot("room_c", {
      elements: [el],
      boardTitle: "Compact Me",
      hasLocalEdits: true,
    });

    let prev: BoardSyncState = {
      elements: [el],
      boardTitle: "Compact Me",
      tombstones: {},
      hasLocalEdits: true,
    };

    for (let i = 1; i <= 4; i++) {
      const nextEl = { ...prev.elements[0], x: 10 + i * 100, rev: i + 1, updatedAt: 1000 + i };
      const next: BoardSyncState = { ...prev, elements: [nextEl] };
      const delta = computeBoardDelta(prev, next, "local");
      const appendRes = await store.appendDelta("room_c", delta, {
        elements: next.elements,
        boardTitle: next.boardTitle,
        tombstones: next.tombstones,
        hasLocalEdits: true,
      });
      if (i < 4) expect(appendRes.compacted).toBe(false);
      else expect(appendRes.compacted).toBe(true);
      prev = next;
    }

    const stats = await store.getStats("room_c");
    expect(stats.hasSnapshot).toBe(true);
    expect(stats.pendingDeltas).toBe(0);

    const reloaded = await store.loadBoard("room_c");
    expect(reloaded.found).toBe(true);
    expect(reloaded.deltaReplayCount).toBe(0);
    expect(reloaded.snapshot!.elements[0].x).toBe(410);
  });
});
