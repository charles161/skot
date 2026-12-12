import {
  computeMaxKnownRev,
  elementsContentEqual,
  pruneTombstonesWithHorizon,
  type BoardSyncState,
} from "./board-sync";
import { ALL_TONES } from "./colors";
import { isContainerKind } from "./notation-kinds";
import { hasForbiddenOwnKeys, MAX_TOMBSTONES, type StoredBoardSnapshot } from "./sync-validation";
import {
  ARROW_ENDS,
  ELEMENT_KINDS,
  type ArrowEnd,
  type ColorTone,
  type ElementKind,
  type ElementMorphMeta,
  type ElementTombstone,
  type JevElement,
  type Point,
  type TombstoneMap,
} from "./types";

const DELTA_MAGIC = [0x53, 0x4b, 0x44, 0x31] as const; // "SKD1"
const SNAPSHOT_MAGIC = [0x53, 0x4b, 0x53, 0x31] as const; // "SKS1"
const CODEC_VERSION = 1;
const MAX_DECODE_ELEMENTS = 100_000;
const MAX_DECODE_STRING_BYTES = 2 * 1024 * 1024;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const KIND_TO_CODE = new Map<ElementKind, number>(ELEMENT_KINDS.map((k, i) => [k, i]));
const TONE_TO_CODE = new Map<ColorTone, number>(ALL_TONES.map((t, i) => [t, i]));
const ARROW_END_TO_CODE = new Map<ArrowEnd, number>(ARROW_ENDS.map((e, i) => [e, i]));

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Element optional-field bit flags (uint16)
const F_SUBLABEL = 1 << 0;
const F_FROM_ID = 1 << 1;
const F_TO_ID = 1 << 2;
const F_FROM_POINT = 1 << 3;
const F_TO_POINT = 1 << 4;
const F_STRAIGHT = 1 << 5;
const F_DASHED = 1 << 6;
const F_BIDIR = 1 << 7;
const F_START_END = 1 << 8;
const F_END_END = 1 << 9;
const F_POINTS = 1 << 10;
const F_MORPH = 1 << 11;
const F_CREATED_BY = 1 << 12;
const F_UPDATED_BY = 1 << 13;
const F_REV = 1 << 14;
const F_ARROW_CURVED = 1 << 15;

export interface BoardTitlePatch {
  boardTitle: string;
  titleRev: number;
  titleUpdatedBy: string;
  titleUpdatedAt: number;
}

export interface BoardDelta {
  version: 1;
  senderPeerId: string;
  lamportClock: number;
  baseRev: number;
  headRev: number;
  boardEpoch?: string;
  boardEpochCreatedAt?: number;
  titlePatch?: BoardTitlePatch;
  upserts: JevElement[];
  tombstones: Array<{ id: string; tombstone: ElementTombstone }>;
  tombstoneHorizonRev?: number;
  tombstoneHorizonAt?: number;
}

export interface MergeDeltaOptions {
  verifiedSenderPeerId?: string;
  maxTombstones?: number;
  now?: number;
}

export interface MergeDeltaResult {
  state: BoardSyncState;
  changed: boolean;
  appliedUpserts: number;
  appliedDeletes: number;
  changeRatio: number;
  removalRatio: number;
}

class BinWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialBytes = 256) {
    this.buf = new Uint8Array(Math.max(64, initialBytes));
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  writeByte(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  writeUint16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, v & 0xffff, true);
    this.pos += 2;
  }

  writeInt32(v: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }

  writeFloat32(v: number): void {
    this.ensure(4);
    this.view.setFloat32(this.pos, v, true);
    this.pos += 4;
  }

  writeFloat64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  writeVarUint(value: number): void {
    let v = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
    this.ensure(10);
    while (v >= 0x80) {
      this.buf[this.pos++] = (v % 0x80) | 0x80;
      v = Math.floor(v / 0x80);
    }
    this.buf[this.pos++] = v;
  }

  writeString(str: string): void {
    if (!str) {
      this.writeVarUint(0);
      return;
    }
    const encoded = textEncoder.encode(str);
    this.writeVarUint(encoded.byteLength);
    this.ensure(encoded.byteLength);
    this.buf.set(encoded, this.pos);
    this.pos += encoded.byteLength;
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

class BinReader {
  private readonly view: DataView;
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  private assertBytes(n: number): void {
    if (n < 0 || this.pos + n > this.buf.byteLength) {
      throw new RangeError("Truncated binary frame");
    }
  }

  readByte(): number {
    this.assertBytes(1);
    return this.buf[this.pos++];
  }

  readUint16(): number {
    this.assertBytes(2);
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  readInt32(): number {
    this.assertBytes(4);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readFloat32(): number {
    this.assertBytes(4);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readFloat64(): number {
    this.assertBytes(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  readVarUint(): number {
    let result = 0;
    let multiplier = 1;
    for (let i = 0; i < 9; i++) {
      const b = this.readByte();
      result += (b & 0x7f) * multiplier;
      if ((b & 0x80) === 0) return result;
      multiplier *= 128;
    }
    throw new RangeError("Varint overflow");
  }

  readString(): string {
    const len = this.readVarUint();
    if (len === 0) return "";
    if (len > MAX_DECODE_STRING_BYTES) {
      throw new RangeError("String exceeds decode limit");
    }
    this.assertBytes(len);
    const out = textDecoder.decode(this.buf.subarray(this.pos, this.pos + len));
    this.pos += len;
    return out;
  }
}

function isSafeKey(id: string): boolean {
  return id.length > 0 && id.length <= 128 && !FORBIDDEN_KEYS.has(id);
}

function writeElement(w: BinWriter, el: JevElement): void {
  let flags = 0;
  if (el.sublabel !== undefined) flags |= F_SUBLABEL;
  if (el.fromId !== undefined) flags |= F_FROM_ID;
  if (el.toId !== undefined) flags |= F_TO_ID;
  if (el.fromPoint !== undefined) flags |= F_FROM_POINT;
  if (el.toPoint !== undefined) flags |= F_TO_POINT;
  if (el.arrowStyle === "straight") flags |= F_STRAIGHT;
  else if (el.arrowStyle === "curved") flags |= F_ARROW_CURVED;
  if (el.dashed) flags |= F_DASHED;
  if (el.bidirectional) flags |= F_BIDIR;
  if (el.startEnd !== undefined) flags |= F_START_END;
  if (el.endEnd !== undefined) flags |= F_END_END;
  if (el.points && el.points.length > 0) flags |= F_POINTS;
  if (el.morphMeta !== undefined) flags |= F_MORPH;
  if (el.createdBy !== undefined) flags |= F_CREATED_BY;
  if (el.updatedBy !== undefined) flags |= F_UPDATED_BY;
  if (el.rev !== undefined) flags |= F_REV;

  w.writeUint16(flags);
  w.writeByte(KIND_TO_CODE.get(el.kind) ?? 0);
  w.writeByte(TONE_TO_CODE.get(el.tone) ?? 0);
  w.writeString(el.id);
  w.writeFloat32(el.x);
  w.writeFloat32(el.y);
  w.writeFloat32(el.width);
  w.writeFloat32(el.height);
  w.writeString(el.label);
  w.writeInt32(el.seed);
  w.writeFloat64(el.createdAt);
  w.writeFloat64(el.updatedAt);

  if (flags & F_SUBLABEL) w.writeString(el.sublabel!);
  if (flags & F_FROM_ID) w.writeString(el.fromId!);
  if (flags & F_TO_ID) w.writeString(el.toId!);
  if (flags & F_FROM_POINT) {
    w.writeFloat32(el.fromPoint!.x);
    w.writeFloat32(el.fromPoint!.y);
  }
  if (flags & F_TO_POINT) {
    w.writeFloat32(el.toPoint!.x);
    w.writeFloat32(el.toPoint!.y);
  }
  if (flags & F_START_END) w.writeByte(ARROW_END_TO_CODE.get(el.startEnd!) ?? 0);
  if (flags & F_END_END) w.writeByte(ARROW_END_TO_CODE.get(el.endEnd!) ?? 0);
  if (flags & F_POINTS) {
    const pts = el.points!;
    w.writeVarUint(pts.length);
    for (let i = 0; i < pts.length; i++) {
      w.writeFloat32(pts[i].x);
      w.writeFloat32(pts[i].y);
    }
  }
  if (flags & F_MORPH) w.writeString(JSON.stringify(el.morphMeta));
  if (flags & F_CREATED_BY) w.writeString(el.createdBy!);
  if (flags & F_UPDATED_BY) w.writeString(el.updatedBy!);
  if (flags & F_REV) w.writeVarUint(el.rev!);
}

function readElement(r: BinReader): JevElement {
  const flags = r.readUint16();
  const kindCode = r.readByte();
  const toneCode = r.readByte();
  const kind = ELEMENT_KINDS[kindCode];
  const tone = ALL_TONES[toneCode];
  if (!kind || !tone) throw new RangeError("Invalid element kind/tone code");

  const id = r.readString();
  if (!isSafeKey(id)) throw new RangeError("Unsafe element id");

  const x = r.readFloat32();
  const y = r.readFloat32();
  const width = r.readFloat32();
  const height = r.readFloat32();
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new RangeError("Non-finite element coordinates");
  }

  const label = r.readString();
  const seed = r.readInt32();
  const createdAt = r.readFloat64();
  const updatedAt = r.readFloat64();

  const el: JevElement = {
    id,
    kind,
    x,
    y,
    width,
    height,
    label,
    tone,
    seed,
    createdAt,
    updatedAt,
  };

  if (flags & F_SUBLABEL) el.sublabel = r.readString();
  if (flags & F_FROM_ID) {
    const fromId = r.readString();
    if (!isSafeKey(fromId)) throw new RangeError("Unsafe fromId");
    el.fromId = fromId;
  }
  if (flags & F_TO_ID) {
    const toId = r.readString();
    if (!isSafeKey(toId)) throw new RangeError("Unsafe toId");
    el.toId = toId;
  }
  if (flags & F_FROM_POINT) {
    el.fromPoint = { x: r.readFloat32(), y: r.readFloat32() };
  }
  if (flags & F_TO_POINT) {
    el.toPoint = { x: r.readFloat32(), y: r.readFloat32() };
  }
  if (flags & F_STRAIGHT) el.arrowStyle = "straight";
  else if (flags & F_ARROW_CURVED) el.arrowStyle = "curved";
  if (flags & F_DASHED) el.dashed = true;
  if (flags & F_BIDIR) el.bidirectional = true;
  if (flags & F_START_END) {
    const se = ARROW_ENDS[r.readByte()];
    if (!se) throw new RangeError("Invalid startEnd");
    el.startEnd = se;
  }
  if (flags & F_END_END) {
    const ee = ARROW_ENDS[r.readByte()];
    if (!ee) throw new RangeError("Invalid endEnd");
    el.endEnd = ee;
  }
  if (flags & F_POINTS) {
    const count = r.readVarUint();
    if (count > 50_000) throw new RangeError("Excessive freedraw points");
    const pts: Point[] = new Array(count);
    for (let i = 0; i < count; i++) {
      pts[i] = { x: r.readFloat32(), y: r.readFloat32() };
    }
    el.points = pts;
  }
  if (flags & F_MORPH) {
    const parsed = JSON.parse(r.readString()) as ElementMorphMeta;
    if (hasForbiddenOwnKeys(parsed)) throw new RangeError("Forbidden key in morphMeta");
    el.morphMeta = parsed;
  }
  if (flags & F_CREATED_BY) el.createdBy = r.readString();
  if (flags & F_UPDATED_BY) el.updatedBy = r.readString();
  if (flags & F_REV) el.rev = r.readVarUint();

  return el;
}

/**
 * Computes a minimal incremental CRDT delta between two board states.
 * Unchanged element references skip comparison in O(1), keeping single-node edits tiny (~100 bytes).
 */
export function computeBoardDelta(
  prev: BoardSyncState,
  next: BoardSyncState,
  senderPeerId: string
): BoardDelta {
  const upserts: JevElement[] = [];
  let alignedFastPath = false;
  if (prev.elements.length === next.elements.length && prev.elements.length > 500) {
    alignedFastPath = true;
    for (let i = 0; i < next.elements.length; i++) {
      const prevEl = prev.elements[i];
      const nextEl = next.elements[i];
      if (prevEl === nextEl) continue;
      if (prevEl.id !== nextEl.id) {
        alignedFastPath = false;
        upserts.length = 0;
        break;
      }
      if (
        !elementsContentEqual(prevEl, nextEl) ||
        (prevEl.rev ?? 0) !== (nextEl.rev ?? 0) ||
        prevEl.updatedAt !== nextEl.updatedAt
      ) {
        upserts.push(nextEl);
      }
    }
  }

  if (!alignedFastPath) {
    const prevById = new Map<string, JevElement>();
    for (let i = 0; i < prev.elements.length; i++) {
      const el = prev.elements[i];
      prevById.set(el.id, el);
    }

    for (let i = 0; i < next.elements.length; i++) {
      const nextEl = next.elements[i];
      const prevEl = prevById.get(nextEl.id);
      if (
        !prevEl ||
        (prevEl !== nextEl &&
          (!elementsContentEqual(prevEl, nextEl) ||
            (prevEl.rev ?? 0) !== (nextEl.rev ?? 0) ||
            prevEl.updatedAt !== nextEl.updatedAt))
      ) {
        upserts.push(nextEl);
      }
    }
  }

  const tombstones: Array<{ id: string; tombstone: ElementTombstone }> = [];
  for (const [id, nextTomb] of Object.entries(next.tombstones)) {
    const prevTomb = prev.tombstones[id];
    if (
      !prevTomb ||
      prevTomb.rev !== nextTomb.rev ||
      prevTomb.deletedAt !== nextTomb.deletedAt
    ) {
      tombstones.push({ id, tombstone: nextTomb });
    }
  }

  const baseRev = computeMaxKnownRev(prev);
  const headRev = computeMaxKnownRev(next);
  const lamportClock = Math.max(baseRev, headRev) + 1;

  const titleChanged =
    prev.boardTitle !== next.boardTitle ||
    (prev.titleRev ?? 0) !== (next.titleRev ?? 0);

  return {
    version: 1,
    senderPeerId,
    lamportClock,
    baseRev,
    headRev,
    ...(next.boardEpoch ? { boardEpoch: next.boardEpoch } : {}),
    ...(next.boardEpochCreatedAt !== undefined
      ? { boardEpochCreatedAt: next.boardEpochCreatedAt }
      : {}),
    ...(titleChanged
      ? {
          titlePatch: {
            boardTitle: next.boardTitle,
            titleRev: next.titleRev ?? headRev,
            titleUpdatedBy: next.titleUpdatedBy ?? senderPeerId,
            titleUpdatedAt: next.titleUpdatedAt ?? Date.now(),
          },
        }
      : {}),
    upserts,
    tombstones,
    ...(next.tombstoneHorizonRev !== undefined
      ? { tombstoneHorizonRev: next.tombstoneHorizonRev }
      : {}),
    ...(next.tombstoneHorizonAt !== undefined
      ? { tombstoneHorizonAt: next.tombstoneHorizonAt }
      : {}),
  };
}

export function isEmptyDelta(delta: BoardDelta): boolean {
  return (
    delta.upserts.length === 0 &&
    delta.tombstones.length === 0 &&
    delta.titlePatch === undefined
  );
}

/** Encodes a BoardDelta into a compact binary wire frame (`SKD1`). */
export function encodeDelta(delta: BoardDelta): Uint8Array {
  const approxSize = 64 + delta.upserts.length * 96 + delta.tombstones.length * 32;
  const w = new BinWriter(approxSize);

  for (let i = 0; i < 4; i++) w.writeByte(DELTA_MAGIC[i]);
  w.writeByte(CODEC_VERSION);

  let headerFlags = 0;
  if (delta.boardEpoch) headerFlags |= 1 << 0;
  if (delta.boardEpochCreatedAt !== undefined) headerFlags |= 1 << 1;
  if (delta.titlePatch) headerFlags |= 1 << 2;
  if (delta.tombstoneHorizonRev !== undefined) headerFlags |= 1 << 3;
  if (delta.tombstoneHorizonAt !== undefined) headerFlags |= 1 << 4;
  w.writeByte(headerFlags);

  w.writeString(delta.senderPeerId);
  w.writeVarUint(delta.lamportClock);
  w.writeVarUint(delta.baseRev);
  w.writeVarUint(delta.headRev);

  if (headerFlags & (1 << 0)) w.writeString(delta.boardEpoch!);
  if (headerFlags & (1 << 1)) w.writeFloat64(delta.boardEpochCreatedAt!);
  if (headerFlags & (1 << 2)) {
    const tp = delta.titlePatch!;
    w.writeString(tp.boardTitle);
    w.writeVarUint(tp.titleRev);
    w.writeString(tp.titleUpdatedBy);
    w.writeFloat64(tp.titleUpdatedAt);
  }
  if (headerFlags & (1 << 3)) w.writeVarUint(delta.tombstoneHorizonRev!);
  if (headerFlags & (1 << 4)) w.writeFloat64(delta.tombstoneHorizonAt!);

  w.writeVarUint(delta.upserts.length);
  for (let i = 0; i < delta.upserts.length; i++) {
    writeElement(w, delta.upserts[i]);
  }

  w.writeVarUint(delta.tombstones.length);
  for (let i = 0; i < delta.tombstones.length; i++) {
    const { id, tombstone } = delta.tombstones[i];
    w.writeString(id);
    w.writeVarUint(tombstone.rev);
    w.writeFloat64(tombstone.deletedAt);
    w.writeString(tombstone.deletedBy ?? "");
  }

  return w.toUint8Array();
}

/** Decodes a binary delta frame (`SKD1`). Returns `null` if truncated, invalid magic, or malformed. */
export function decodeDelta(bytes: Uint8Array | ArrayBuffer): BoardDelta | null {
  try {
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (buf.byteLength < 10) return null;
    for (let i = 0; i < 4; i++) {
      if (buf[i] !== DELTA_MAGIC[i]) return null;
    }
    const r = new BinReader(buf);
    r.readByte();
    r.readByte();
    r.readByte();
    r.readByte();

    const version = r.readByte();
    if (version !== CODEC_VERSION) return null;

    const headerFlags = r.readByte();
    const senderPeerId = r.readString();
    if (!isSafeKey(senderPeerId)) return null;

    const lamportClock = r.readVarUint();
    const baseRev = r.readVarUint();
    const headRev = r.readVarUint();

    const boardEpoch = headerFlags & (1 << 0) ? r.readString() : undefined;
    const boardEpochCreatedAt = headerFlags & (1 << 1) ? r.readFloat64() : undefined;
    let titlePatch: BoardTitlePatch | undefined;
    if (headerFlags & (1 << 2)) {
      const boardTitle = r.readString();
      const titleRev = r.readVarUint();
      const titleUpdatedBy = r.readString();
      const titleUpdatedAt = r.readFloat64();
      titlePatch = { boardTitle, titleRev, titleUpdatedBy, titleUpdatedAt };
    }
    const tombstoneHorizonRev = headerFlags & (1 << 3) ? r.readVarUint() : undefined;
    const tombstoneHorizonAt = headerFlags & (1 << 4) ? r.readFloat64() : undefined;

    const upsertCount = r.readVarUint();
    if (upsertCount > MAX_DECODE_ELEMENTS) return null;
    const upserts: JevElement[] = new Array(upsertCount);
    for (let i = 0; i < upsertCount; i++) {
      upserts[i] = readElement(r);
    }

    const tombCount = r.readVarUint();
    if (tombCount > MAX_DECODE_ELEMENTS) return null;
    const tombstones: Array<{ id: string; tombstone: ElementTombstone }> = new Array(tombCount);
    for (let i = 0; i < tombCount; i++) {
      const id = r.readString();
      if (!isSafeKey(id)) return null;
      const rev = r.readVarUint();
      const deletedAt = r.readFloat64();
      const deletedBy = r.readString();
      tombstones[i] = {
        id,
        tombstone: {
          rev,
          deletedAt,
          ...(deletedBy ? { deletedBy } : {}),
        },
      };
    }

    return {
      version: 1,
      senderPeerId,
      lamportClock,
      baseRev,
      headRev,
      ...(boardEpoch ? { boardEpoch } : {}),
      ...(boardEpochCreatedAt !== undefined ? { boardEpochCreatedAt } : {}),
      ...(titlePatch ? { titlePatch } : {}),
      upserts,
      tombstones,
      ...(tombstoneHorizonRev !== undefined ? { tombstoneHorizonRev } : {}),
      ...(tombstoneHorizonAt !== undefined ? { tombstoneHorizonAt } : {}),
    };
  } catch {
    return null;
  }
}

/** Encodes a full compacted board snapshot into a compact binary buffer (`SKS1`) for IndexedDB. */
export function encodeBinarySnapshot(snapshot: StoredBoardSnapshot): Uint8Array {
  const approxSize = 128 + snapshot.elements.length * 88;
  const w = new BinWriter(approxSize);
  for (let i = 0; i < 4; i++) w.writeByte(SNAPSHOT_MAGIC[i]);
  w.writeByte(CODEC_VERSION);

  let flags = 0;
  if (snapshot.boardTitle !== undefined) flags |= 1 << 0;
  if (snapshot.titleRev !== undefined) flags |= 1 << 1;
  if (snapshot.titleUpdatedBy !== undefined) flags |= 1 << 2;
  if (snapshot.titleUpdatedAt !== undefined) flags |= 1 << 3;
  if (snapshot.tombstoneHorizonRev !== undefined) flags |= 1 << 4;
  if (snapshot.tombstoneHorizonAt !== undefined) flags |= 1 << 5;
  if (snapshot.boardEpoch !== undefined) flags |= 1 << 6;
  if (snapshot.boardEpochCreatedAt !== undefined) flags |= 1 << 7;
  if (snapshot.baseTimestamp !== undefined) flags |= 1 << 8;
  if (snapshot.hasLocalEdits) flags |= 1 << 9;
  w.writeUint16(flags);

  if (flags & (1 << 0)) w.writeString(snapshot.boardTitle!);
  if (flags & (1 << 1)) w.writeVarUint(snapshot.titleRev!);
  if (flags & (1 << 2)) w.writeString(snapshot.titleUpdatedBy!);
  if (flags & (1 << 3)) w.writeFloat64(snapshot.titleUpdatedAt!);
  if (flags & (1 << 4)) w.writeVarUint(snapshot.tombstoneHorizonRev!);
  if (flags & (1 << 5)) w.writeFloat64(snapshot.tombstoneHorizonAt!);
  if (flags & (1 << 6)) w.writeString(snapshot.boardEpoch!);
  if (flags & (1 << 7)) w.writeFloat64(snapshot.boardEpochCreatedAt!);
  if (flags & (1 << 8)) w.writeFloat64(snapshot.baseTimestamp!);

  w.writeVarUint(snapshot.elements.length);
  for (let i = 0; i < snapshot.elements.length; i++) {
    writeElement(w, snapshot.elements[i]);
  }

  const tombs = Object.entries(snapshot.tombstones ?? {});
  w.writeVarUint(tombs.length);
  for (let i = 0; i < tombs.length; i++) {
    const [id, t] = tombs[i];
    w.writeString(id);
    w.writeVarUint(t.rev);
    w.writeFloat64(t.deletedAt);
    w.writeString(t.deletedBy ?? "");
  }

  return w.toUint8Array();
}

/** Decodes a compacted binary snapshot (`SKS1`). Returns `null` on corruption. */
export function decodeBinarySnapshot(bytes: Uint8Array | ArrayBuffer): StoredBoardSnapshot | null {
  try {
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (buf.byteLength < 8) return null;
    for (let i = 0; i < 4; i++) {
      if (buf[i] !== SNAPSHOT_MAGIC[i]) return null;
    }
    const r = new BinReader(buf);
    r.readByte();
    r.readByte();
    r.readByte();
    r.readByte();
    if (r.readByte() !== CODEC_VERSION) return null;

    const flags = r.readUint16();
    const out: StoredBoardSnapshot = {
      elements: [],
      ...(flags & (1 << 9) ? { hasLocalEdits: true } : {}),
    };

    if (flags & (1 << 0)) out.boardTitle = r.readString();
    if (flags & (1 << 1)) out.titleRev = r.readVarUint();
    if (flags & (1 << 2)) out.titleUpdatedBy = r.readString();
    if (flags & (1 << 3)) out.titleUpdatedAt = r.readFloat64();
    if (flags & (1 << 4)) out.tombstoneHorizonRev = r.readVarUint();
    if (flags & (1 << 5)) out.tombstoneHorizonAt = r.readFloat64();
    if (flags & (1 << 6)) out.boardEpoch = r.readString();
    if (flags & (1 << 7)) out.boardEpochCreatedAt = r.readFloat64();
    if (flags & (1 << 8)) out.baseTimestamp = r.readFloat64();

    const elCount = r.readVarUint();
    if (elCount > MAX_DECODE_ELEMENTS) return null;
    const elements: JevElement[] = new Array(elCount);
    for (let i = 0; i < elCount; i++) {
      elements[i] = readElement(r);
    }
    out.elements = elements;

    const tombCount = r.readVarUint();
    if (tombCount > MAX_DECODE_ELEMENTS) return null;
    if (tombCount > 0) {
      const tombstones: TombstoneMap = {};
      for (let i = 0; i < tombCount; i++) {
        const id = r.readString();
        if (!isSafeKey(id)) return null;
        const rev = r.readVarUint();
        const deletedAt = r.readFloat64();
        const deletedBy = r.readString();
        tombstones[id] = {
          rev,
          deletedAt,
          ...(deletedBy ? { deletedBy } : {}),
        };
      }
      out.tombstones = tombstones;
    }

    return out;
  } catch {
    return null;
  }
}

interface LamportVersion {
  rev: number;
  ts: number;
  actor: string;
}

function compareVersions(a: LamportVersion, b: LamportVersion): number {
  if (a.rev !== b.rev) return a.rev - b.rev;
  if (a.ts !== b.ts) return a.ts - b.ts;
  if (a.actor !== b.actor) return a.actor < b.actor ? -1 : 1;
  return 0;
}

function elementVer(el: JevElement, fallbackActor: string): LamportVersion {
  return {
    rev: el.rev ?? 0,
    ts: el.updatedAt ?? 0,
    actor: el.updatedBy ?? el.createdBy ?? fallbackActor,
  };
}

function tombstoneVer(t: ElementTombstone, fallbackActor: string): LamportVersion {
  return {
    rev: t.rev,
    ts: t.deletedAt,
    actor: t.deletedBy ?? fallbackActor,
  };
}

function sortElementsDeterministically(elements: JevElement[]): JevElement[] {
  return elements.sort((a, b) => {
    const af = isContainerKind(a.kind) ? 0 : 1;
    const bf = isContainerKind(b.kind) ? 0 : 1;
    if (af !== bf) return af - bf;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * Deterministic LWW-Element-Set + Lamport CRDT delta merge.
 * Strictly commutative, associative, and idempotent across arbitrary network delivery orders.
 */
export function mergeDelta(
  local: BoardSyncState,
  delta: BoardDelta,
  opts: MergeDeltaOptions = {}
): MergeDeltaResult {
  const actorFallback = opts.verifiedSenderPeerId ?? delta.senderPeerId;
  const byId = new Map<string, JevElement>();
  for (let i = 0; i < local.elements.length; i++) {
    byId.set(local.elements[i].id, local.elements[i]);
  }
  const tombstones: TombstoneMap = { ...local.tombstones };
  let horizonRev = Math.max(local.tombstoneHorizonRev ?? 0, delta.tombstoneHorizonRev ?? 0);
  let horizonAt = Math.max(local.tombstoneHorizonAt ?? 0, delta.tombstoneHorizonAt ?? 0);

  let appliedUpserts = 0;
  let appliedDeletes = 0;
  let changed = false;

  // 1. Merge incoming tombstones (delete wins on equal version)
  for (let i = 0; i < delta.tombstones.length; i++) {
    const { id, tombstone } = delta.tombstones[i];
    const incomingTomb: ElementTombstone = {
      ...tombstone,
      deletedBy: tombstone.deletedBy ?? actorFallback,
    };
    const inVer = tombstoneVer(incomingTomb, actorFallback);
    const prevTomb = tombstones[id];
    if (prevTomb && compareVersions(inVer, tombstoneVer(prevTomb, "local")) <= 0) {
      continue;
    }

    const existingEl = byId.get(id);
    if (existingEl && compareVersions(inVer, elementVer(existingEl, "local")) < 0) {
      // Existing live element is strictly newer than incoming tombstone
      continue;
    }

    tombstones[id] = incomingTomb;
    changed = true;
    if (existingEl) {
      byId.delete(id);
      appliedDeletes += 1;
    }
  }

  // 2. Merge incoming upserts (strictly newer version resurrects over older tombstones)
  for (let i = 0; i < delta.upserts.length; i++) {
    const rawUpsert = delta.upserts[i];
    const incoming: JevElement = {
      ...rawUpsert,
      updatedBy: rawUpsert.updatedBy ?? actorFallback,
    };
    const inVer = elementVer(incoming, actorFallback);

    // Ignore elements superseded by tombstone horizon
    if (horizonRev > 0 && inVer.rev <= horizonRev) {
      continue;
    }

    const existingTomb = tombstones[incoming.id];
    if (existingTomb && compareVersions(inVer, tombstoneVer(existingTomb, "local")) <= 0) {
      continue;
    }

    const existingEl = byId.get(incoming.id);
    if (existingEl) {
      const cmp = compareVersions(inVer, elementVer(existingEl, "local"));
      if (cmp <= 0) continue;
    }

    if (existingTomb) {
      delete tombstones[incoming.id];
    }
    byId.set(incoming.id, incoming);
    appliedUpserts += 1;
    changed = true;
  }

  // 3. Merge board title LWW
  let boardTitle = local.boardTitle;
  let titleRev = local.titleRev ?? 0;
  let titleUpdatedBy = local.titleUpdatedBy;
  let titleUpdatedAt = local.titleUpdatedAt ?? 0;
  if (delta.titlePatch) {
    const localTitleVer: LamportVersion = {
      rev: titleRev,
      ts: titleUpdatedAt,
      actor: titleUpdatedBy ?? "",
    };
    const inTitleVer: LamportVersion = {
      rev: delta.titlePatch.titleRev,
      ts: delta.titlePatch.titleUpdatedAt,
      actor: delta.titlePatch.titleUpdatedBy || actorFallback,
    };
    if (compareVersions(inTitleVer, localTitleVer) > 0) {
      boardTitle = delta.titlePatch.boardTitle;
      titleRev = delta.titlePatch.titleRev;
      titleUpdatedBy = delta.titlePatch.titleUpdatedBy || actorFallback;
      titleUpdatedAt = delta.titlePatch.titleUpdatedAt;
      changed = true;
    }
  }

  const pruned = pruneTombstonesWithHorizon(tombstones, horizonRev, {
    maxTombstones: opts.maxTombstones ?? MAX_TOMBSTONES,
    currentHorizonAt: horizonAt,
    now: opts.now,
  });
  horizonRev = pruned.tombstoneHorizonRev;
  horizonAt = pruned.tombstoneHorizonAt;

  const localCount = local.elements.length;
  const changedCount = appliedUpserts + appliedDeletes;
  const nextElements = changed
    ? sortElementsDeterministically(Array.from(byId.values()))
    : local.elements;

  const nextState: BoardSyncState = {
    ...local,
    elements: nextElements,
    boardTitle,
    titleRev,
    ...(titleUpdatedBy ? { titleUpdatedBy } : {}),
    ...(titleUpdatedAt > 0 ? { titleUpdatedAt } : {}),
    tombstones: pruned.tombstones,
    tombstoneHorizonRev: horizonRev,
    ...(horizonAt > 0 ? { tombstoneHorizonAt: horizonAt } : {}),
    baseRev: Math.max(local.baseRev ?? 0, delta.headRev, computeMaxKnownRev({
      elements: nextElements,
      tombstones: pruned.tombstones,
      titleRev,
      tombstoneHorizonRev: horizonRev,
    })),
    hasLocalEdits: local.hasLocalEdits || changed,
  };

  return {
    state: nextState,
    changed,
    appliedUpserts,
    appliedDeletes,
    changeRatio: localCount > 0 ? changedCount / localCount : 0,
    removalRatio: localCount > 0 ? appliedDeletes / localCount : 0,
  };
}
