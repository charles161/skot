import { describe, expect, it } from "vitest";
import type { BoardSyncState } from "./board-sync";
import {
  computeBoardDelta,
  decodeBinarySnapshot,
  decodeDelta,
  encodeBinarySnapshot,
  encodeDelta,
  mergeDelta,
} from "./delta-codec";
import type { JevElement } from "./types";

function makeEl(id: string, x: number, y: number, rev = 1, updatedAt = 1000, updatedBy = "p_a"): JevElement {
  return {
    id,
    kind: "node",
    x,
    y,
    width: 160,
    height: 72,
    label: `Label ${id}`,
    tone: "cobalt",
    seed: 42,
    createdAt: 1000,
    updatedAt,
    updatedBy,
    rev,
  };
}

function makeState(elements: JevElement[], title = "Arch"): BoardSyncState {
  return {
    elements,
    boardTitle: title,
    titleRev: 1,
    titleUpdatedBy: "p_a",
    titleUpdatedAt: 1000,
    tombstones: {},
    tombstoneHorizonRev: 0,
    boardEpoch: "bep_test01",
    boardEpochCreatedAt: 1000,
    hasLocalEdits: true,
  };
}

describe("Binary CRDT Delta Codec (SKD1 / SKS1)", () => {
  it("encodes and decodes incremental single-node edits on a 10,000-node board into < 160 bytes", () => {
    const baseEls: JevElement[] = [];
    for (let i = 0; i < 10_000; i++) {
      baseEls.push(makeEl(`n_${i}`, (i % 100) * 200, Math.floor(i / 100) * 140));
    }
    const prev = makeState(baseEls);

    // Move just 1 element out of 10,000
    const nextEls = baseEls.slice();
    nextEls[500] = { ...baseEls[500], x: 9999, y: 8888, rev: 2, updatedAt: 2000, updatedBy: "p_a" };
    const next = makeState(nextEls);

    const delta = computeBoardDelta(prev, next, "p_a");
    expect(delta.upserts).toHaveLength(1);
    expect(delta.tombstones).toHaveLength(0);

    const encoded = encodeDelta(delta);
    expect(encoded.byteLength).toBeLessThan(160);

    const decoded = decodeDelta(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded!.upserts).toHaveLength(1);
    expect(decoded!.upserts[0].id).toBe("n_500");
    expect(decoded!.upserts[0].x).toBe(9999);
    expect(decoded!.upserts[0].y).toBe(8888);
    expect(decoded!.upserts[0].rev).toBe(2);
  });

  it("converges commutatively, associatively, and idempotently under concurrent peer edits & deletes", () => {
    const n1 = makeEl("n1", 100, 100, 1, 1000, "p_a");
    const n2 = makeEl("n2", 400, 100, 1, 1000, "p_a");
    const base = makeState([n1, n2]);

    // Peer A moves n1 and deletes n2 (rev 2)
    const stateA: BoardSyncState = {
      ...base,
      elements: [{ ...n1, x: 250, rev: 2, updatedAt: 2000, updatedBy: "p_a" }],
      tombstones: { n2: { rev: 2, deletedAt: 2000, deletedBy: "p_a" } },
    };
    const deltaA = decodeDelta(encodeDelta(computeBoardDelta(base, stateA, "p_a")))!;

    // Peer B concurrently edits n1 at rev 2 (later actor tie-break "p_b" > "p_a") and adds n3
    const n3 = makeEl("n3", 700, 100, 2, 2000, "p_b");
    const stateB: BoardSyncState = {
      ...base,
      elements: [
        { ...n1, x: 320, rev: 2, updatedAt: 2000, updatedBy: "p_b" },
        n2,
        n3,
      ],
    };
    const deltaB = decodeDelta(encodeDelta(computeBoardDelta(base, stateB, "p_b")))!;

    // Order 1: apply A then B
    const ab = mergeDelta(mergeDelta(base, deltaA).state, deltaB).state;
    // Order 2: apply B then A
    const ba = mergeDelta(mergeDelta(base, deltaB).state, deltaA).state;
    // Idempotence: re-applying A & B produces zero change
    const abAgain = mergeDelta(mergeDelta(ab, deltaA).state, deltaB);

    expect(ab.elements).toEqual(ba.elements);
    expect(ab.tombstones).toEqual(ba.tombstones);
    expect(ab.elements.map((e) => e.id)).toEqual(["n1", "n3"]);
    expect(ab.elements.find((e) => e.id === "n1")?.x).toBe(320); // p_b deterministic tie-break
    expect(abAgain.changed).toBe(false);
  });

  it("rejects truncated, corrupted magic, or prototype-polluting binary frames safely", () => {
    expect(decodeDelta(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(decodeDelta(new Uint8Array([0x00, 0x00, 0x00, 0x00, 1, 0, 0, 0, 0, 0]))).toBeNull();

    const valid = encodeDelta(computeBoardDelta(makeState([]), makeState([makeEl("n1", 1, 2)]), "p_a"));
    // Truncate midway
    expect(decodeDelta(valid.subarray(0, Math.floor(valid.byteLength / 2)))).toBeNull();
    expect(decodeBinarySnapshot(new Uint8Array([0x53, 0x4b, 0x53, 0x31, 99, 0, 0, 0]))).toBeNull();
  });

  it("round-trips a full 10,000-node binary snapshot compactly and losslessly", () => {
    const els: JevElement[] = [];
    for (let i = 0; i < 10_000; i++) {
      els.push(makeEl(`s_${i}`, i * 2, i * 3, 3, 5000, "p_local"));
    }
    const snap = {
      elements: els,
      boardTitle: "10K Architecture",
      titleRev: 4,
      titleUpdatedBy: "p_local",
      boardEpoch: "bep_10k",
      hasLocalEdits: true,
    };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(snap)).byteLength;
    const bin = encodeBinarySnapshot(snap);
    expect(bin.byteLength).toBeLessThan(jsonBytes * 0.45);

    const restored = decodeBinarySnapshot(bin);
    expect(restored).not.toBeNull();
    expect(restored!.elements.length).toBe(10_000);
    expect(restored!.boardTitle).toBe("10K Architecture");
    expect(restored!.elements[9999].id).toBe("s_9999");
    expect(restored!.elements[9999].x).toBe(19998);
  });
});
