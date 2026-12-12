import {
  distanceBetween,
  isShapeElement,
  pointToArrowDistance,
  rectsOverlap,
  resolveArrowEndpoints,
  type ArrowGeometry,
  type Rect,
} from "./geometry";
import { isContainerKind } from "./notation-kinds";
import type { ElementBox, JevElement, Point } from "./types";

/** Axis-aligned 2D bounding box used by the R-Tree spatial index. */
export interface SpatialBBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Indexed leaf entry storing an element's world-space AABB, stable id, and z-order index. */
export interface SpatialEntry<T> extends SpatialBBox {
  id: string;
  item: T;
  order: number;
}

interface RTreeNode<T> extends SpatialBBox {
  leaf: boolean;
  height: number;
  children: Array<RTreeNode<T> | SpatialEntry<T>>;
}

export interface SpatialIndexStats {
  size: number;
  height: number;
  nodeCount: number;
}

const DEFAULT_MAX_ENTRIES = 9;

function bboxesIntersect(a: SpatialBBox, b: SpatialBBox): boolean {
  return (
    b.minX <= a.maxX &&
    b.minY <= a.maxY &&
    b.maxX >= a.minX &&
    b.maxY >= a.minY
  );
}

function bboxArea(b: SpatialBBox): number {
  return Math.max(0, b.maxX - b.minX) * Math.max(0, b.maxY - b.minY);
}

function bboxMargin(b: SpatialBBox): number {
  return Math.max(0, b.maxX - b.minX) + Math.max(0, b.maxY - b.minY);
}

function enlargedArea(a: SpatialBBox, b: SpatialBBox): number {
  return (
    (Math.max(a.maxX, b.maxX) - Math.min(a.minX, b.minX)) *
    (Math.max(a.maxY, b.maxY) - Math.min(a.minY, b.minY))
  );
}

function intersectionArea(a: SpatialBBox, b: SpatialBBox): number {
  const minX = Math.max(a.minX, b.minX);
  const minY = Math.max(a.minY, b.minY);
  const maxX = Math.min(a.maxX, b.maxX);
  const maxY = Math.min(a.maxY, b.maxY);
  return Math.max(0, maxX - minX) * Math.max(0, maxY - minY);
}

function extendBBox(target: SpatialBBox, src: SpatialBBox): void {
  if (src.minX < target.minX) target.minX = src.minX;
  if (src.minY < target.minY) target.minY = src.minY;
  if (src.maxX > target.maxX) target.maxX = src.maxX;
  if (src.maxY > target.maxY) target.maxY = src.maxY;
}

function calcNodeBBox<T>(node: RTreeNode<T>): void {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const children = node.children;
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (c.minX < minX) minX = c.minX;
    if (c.minY < minY) minY = c.minY;
    if (c.maxX > maxX) maxX = c.maxX;
    if (c.maxY > maxY) maxY = c.maxY;
  }
  node.minX = minX;
  node.minY = minY;
  node.maxX = maxX;
  node.maxY = maxY;
}

function distBBox<T>(node: RTreeNode<T>, start: number, end: number): SpatialBBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const children = node.children;
  for (let i = start; i < end; i++) {
    const c = children[i];
    if (c.minX < minX) minX = c.minX;
    if (c.minY < minY) minY = c.minY;
    if (c.maxX > maxX) maxX = c.maxX;
    if (c.maxY > maxY) maxY = c.maxY;
  }
  return { minX, minY, maxX, maxY };
}

function createNode<T>(
  children: Array<RTreeNode<T> | SpatialEntry<T>>,
  leaf: boolean,
  height: number
): RTreeNode<T> {
  const node: RTreeNode<T> = {
    children,
    leaf,
    height,
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  };
  if (children.length > 0) calcNodeBBox(node);
  return node;
}

function compareMinX(a: SpatialBBox, b: SpatialBBox): number {
  return a.minX - b.minX;
}

function compareMinY(a: SpatialBBox, b: SpatialBBox): number {
  return a.minY - b.minY;
}

/** Floyd-Rivest / quickselect partition to build STR-packed R-Trees in O(N log N) without full sorts. */
function multiSelect<T extends SpatialBBox>(
  arr: T[],
  left: number,
  right: number,
  n: number,
  compare: (a: T, b: T) => number
): void {
  const stack = [left, right];
  while (stack.length > 0) {
    const r = stack.pop()!;
    const l = stack.pop()!;
    if (r - l <= n) continue;
    const mid = l + Math.ceil((r - l) / n / 2) * n;
    quickselect(arr, mid, l, r, compare);
    stack.push(l, mid, mid, r);
  }
}

function quickselect<T>(
  arr: T[],
  k: number,
  left: number,
  right: number,
  compare: (a: T, b: T) => number
): void {
  let l = left;
  let r = right;
  while (r > l) {
    if (r - l > 600) {
      const n = r - l + 1;
      const m = k - l + 1;
      const z = Math.log(n);
      const s = 0.5 * Math.exp((2 * z) / 3);
      const sd = 0.5 * Math.sqrt((z * s * (n - s)) / n) * (m - n / 2 < 0 ? -1 : 1);
      const newLeft = Math.max(l, Math.floor(k - (m * s) / n + sd));
      const newRight = Math.min(r, Math.floor(k + ((n - m) * s) / n + sd));
      quickselect(arr, k, newLeft, newRight, compare);
    }
    const t = arr[k];
    let i = l;
    let j = r;
    swap(arr, l, k);
    if (compare(arr[r], t) > 0) swap(arr, l, r);
    while (i < j) {
      swap(arr, i, j);
      i++;
      j--;
      while (compare(arr[i], t) < 0) i++;
      while (compare(arr[j], t) > 0) j--;
    }
    if (compare(arr[l], t) === 0) swap(arr, l, j);
    else {
      j++;
      swap(arr, j, r);
    }
    if (j <= k) l = j + 1;
    if (k <= j) r = j - 1;
  }
}

function swap<T>(arr: T[], i: number, j: number): void {
  const tmp = arr[i];
  arr[i] = arr[j];
  arr[j] = tmp;
}

/**
 * RBush-style 2D R-Tree with OMT/STR bulk loading, O(log N) viewport/point/rect queries,
 * and O(log N) dynamic insert/remove/update by stable element id.
 */
export class SpatialIndex<T> {
  private readonly maxEntries: number;
  private readonly minEntries: number;
  private root: RTreeNode<T>;
  private byId = new Map<string, SpatialEntry<T>>();

  constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.maxEntries = Math.max(4, maxEntries);
    this.minEntries = Math.max(2, Math.ceil(this.maxEntries * 0.4));
    this.root = createNode<T>([], true, 1);
  }

  get size(): number {
    return this.byId.size;
  }

  clear(): void {
    this.root = createNode<T>([], true, 1);
    this.byId.clear();
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  getEntry(id: string): SpatialEntry<T> | undefined {
    return this.byId.get(id);
  }

  /** STR / OMT bulk-loads entries in O(N log N) with tight non-overlapping MBRs. */
  load(entries: ReadonlyArray<SpatialEntry<T>>): this {
    this.clear();
    if (entries.length === 0) return this;

    const deduped: SpatialEntry<T>[] = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!this.byId.has(e.id)) {
        this.byId.set(e.id, e);
        deduped.push(e);
      } else {
        // Replace duplicate id cleanly
        const prev = this.byId.get(e.id)!;
        const idx = deduped.indexOf(prev);
        if (idx >= 0) deduped[idx] = e;
        this.byId.set(e.id, e);
      }
    }

    if (deduped.length <= this.maxEntries) {
      this.root = createNode<T>(deduped, true, 1);
      return this;
    }

    this.root = this.buildBulk(deduped, 0, deduped.length - 1, 0);
    return this;
  }

  insert(entry: SpatialEntry<T>): this {
    if (this.byId.has(entry.id)) {
      this.remove(entry.id);
    }
    this.byId.set(entry.id, entry);
    this.insertNode(entry, this.root.height - 1);
    return this;
  }

  remove(id: string): boolean {
    const target = this.byId.get(id);
    if (!target) return false;
    this.byId.delete(id);

    let node: RTreeNode<T> | undefined = this.root;
    const path: RTreeNode<T>[] = [];
    const indexes: number[] = [];
    let i = 0;
    let goingUp = false;

    while (node || path.length > 0) {
      if (!node) {
        node = path.pop()!;
        i = indexes.pop()!;
        goingUp = true;
      }

      if (node.leaf) {
        const idx = (node.children as SpatialEntry<T>[]).indexOf(target);
        if (idx !== -1) {
          node.children.splice(idx, 1);
          path.push(node);
          this.condense(path);
          return true;
        }
      }

      if (!goingUp && !node.leaf && bboxesIntersect(node, target)) {
        path.push(node);
        indexes.push(i);
        i = 0;
        node = node.children[0] as RTreeNode<T>;
      } else if (path.length > 0) {
        const parent = path[path.length - 1];
        i++;
        if (i < parent.children.length) {
          node = parent.children[i] as RTreeNode<T>;
          goingUp = false;
        } else {
          node = undefined;
        }
      } else {
        node = undefined;
      }
    }

    return true;
  }

  update(entry: SpatialEntry<T>): this {
    return this.insert(entry);
  }

  /** Returns all entries whose AABB intersects `bounds` (optionally expanded by `padding`), sorted by `order`. */
  queryViewport(bounds: SpatialBBox, padding = 0): SpatialEntry<T>[] {
    const query: SpatialBBox =
      padding > 0
        ? {
            minX: bounds.minX - padding,
            minY: bounds.minY - padding,
            maxX: bounds.maxX + padding,
            maxY: bounds.maxY + padding,
          }
        : bounds;

    const results = this.searchUnordered(query);
    if (results.length > 1) {
      results.sort((a, b) => a.order - b.order);
    }
    return results;
  }

  /** Raw unsorted intersection query for hot loops that handle ordering or filtering themselves. */
  searchUnordered(query: SpatialBBox): SpatialEntry<T>[] {
    const result: SpatialEntry<T>[] = [];
    if (this.byId.size === 0 || !bboxesIntersect(this.root, query)) return result;

    const stack: RTreeNode<T>[] = [this.root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      const children = node.children;
      if (node.leaf) {
        for (let i = 0; i < children.length; i++) {
          const entry = children[i] as SpatialEntry<T>;
          if (bboxesIntersect(entry, query)) {
            result.push(entry);
          }
        }
      } else {
        for (let i = 0; i < children.length; i++) {
          const child = children[i] as RTreeNode<T>;
          if (bboxesIntersect(child, query)) {
            stack.push(child);
          }
        }
      }
    }
    return result;
  }

  /** Fast O(log N) existence check: returns true if ANY entry intersects `query` (padded by `pad`). */
  collides(query: SpatialBBox, pad = 0): boolean {
    if (this.byId.size === 0) return false;
    const box: SpatialBBox =
      pad > 0
        ? {
            minX: query.minX - pad,
            minY: query.minY - pad,
            maxX: query.maxX + pad,
            maxY: query.maxY + pad,
          }
        : query;
    if (!bboxesIntersect(this.root, box)) return false;

    const stack: RTreeNode<T>[] = [this.root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      const children = node.children;
      if (node.leaf) {
        for (let i = 0; i < children.length; i++) {
          if (bboxesIntersect(children[i], box)) return true;
        }
      } else {
        for (let i = 0; i < children.length; i++) {
          const child = children[i] as RTreeNode<T>;
          if (bboxesIntersect(child, box)) stack.push(child);
        }
      }
    }
    return false;
  }

  /** O(log N) point hit-test candidates (returned in ascending z-order). */
  queryPoint(x: number, y: number, pad = 0): SpatialEntry<T>[] {
    return this.queryViewport({ minX: x, minY: y, maxX: x, maxY: y }, pad);
  }

  /** O(log N + K) rectangular marquee query (returned in ascending z-order). */
  queryRect(rect: Rect): SpatialEntry<T>[] {
    return this.queryViewport({
      minX: rect.x,
      minY: rect.y,
      maxX: rect.x + rect.width,
      maxY: rect.y + rect.height,
    });
  }

  stats(): SpatialIndexStats {
    let nodeCount = 0;
    const stack: RTreeNode<T>[] = [this.root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      nodeCount += 1;
      if (!node.leaf) {
        for (let i = 0; i < node.children.length; i++) {
          stack.push(node.children[i] as RTreeNode<T>);
        }
      }
    }
    return {
      size: this.byId.size,
      height: this.root.height,
      nodeCount,
    };
  }

  private buildBulk(
    items: SpatialEntry<T>[],
    left: number,
    right: number,
    height: number
  ): RTreeNode<T> {
    const N = right - left + 1;
    let M = this.maxEntries;

    if (N <= M) {
      return createNode<T>(items.slice(left, right + 1), true, 1);
    }

    let targetHeight = height;
    if (!targetHeight) {
      targetHeight = Math.ceil(Math.log(N) / Math.log(M));
      M = Math.ceil(N / Math.pow(M, targetHeight - 1));
    }

    const node = createNode<T>([], false, targetHeight);
    const N2 = Math.ceil(N / M);
    const N1 = N2 * Math.ceil(Math.sqrt(M));

    multiSelect(items, left, right, N1, compareMinX);

    for (let i = left; i <= right; i += N1) {
      const right2 = Math.min(i + N1 - 1, right);
      multiSelect(items, i, right2, N2, compareMinY);
      for (let j = i; j <= right2; j += N2) {
        const right3 = Math.min(j + N2 - 1, right2);
        node.children.push(this.buildBulk(items, j, right3, targetHeight - 1));
      }
    }

    calcNodeBBox(node);
    return node;
  }

  private insertNode(item: RTreeNode<T> | SpatialEntry<T>, level: number): void {
    const insertPath: RTreeNode<T>[] = [];
    const node = this.chooseSubtree(item, this.root, level, insertPath);
    node.children.push(item);
    extendBBox(node, item);

    let currLevel = level;
    while (currLevel >= 0) {
      if (insertPath[currLevel].children.length > this.maxEntries) {
        this.split(insertPath, currLevel);
        currLevel--;
      } else {
        break;
      }
    }

    for (let i = currLevel; i >= 0; i--) {
      extendBBox(insertPath[i], item);
    }
  }

  private chooseSubtree(
    bbox: SpatialBBox,
    startNode: RTreeNode<T>,
    level: number,
    path: RTreeNode<T>[]
  ): RTreeNode<T> {
    let node = startNode;
    while (true) {
      path.push(node);
      if (node.leaf || path.length - 1 === level) break;

      let minArea = Infinity;
      let minEnlargement = Infinity;
      let targetNode: RTreeNode<T> = node.children[0] as RTreeNode<T>;

      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i] as RTreeNode<T>;
        const area = bboxArea(child);
        const enlargement = enlargedArea(bbox, child) - area;
        if (enlargement < minEnlargement) {
          minEnlargement = enlargement;
          minArea = area < minArea ? area : minArea;
          targetNode = child;
        } else if (enlargement === minEnlargement && area < minArea) {
          minArea = area;
          targetNode = child;
        }
      }
      node = targetNode;
    }
    return node;
  }

  private split(insertPath: RTreeNode<T>[], level: number): void {
    const node = insertPath[level];
    const M = node.children.length;
    const m = this.minEntries;

    this.chooseSplitAxis(node, m, M);
    const splitIndex = this.chooseSplitIndex(node, m, M);

    const newNode = createNode<T>(
      node.children.splice(splitIndex, node.children.length - splitIndex),
      node.leaf,
      node.height
    );
    calcNodeBBox(node);

    if (level > 0) {
      insertPath[level - 1].children.push(newNode);
    } else {
      this.root = createNode<T>([node, newNode], false, node.height + 1);
    }
  }

  private chooseSplitAxis(node: RTreeNode<T>, m: number, M: number): void {
    const xMargin = this.allDistMargin(node, m, M, compareMinX);
    const yMargin = this.allDistMargin(node, m, M, compareMinY);
    if (xMargin < yMargin) {
      node.children.sort(compareMinX);
    }
  }

  private allDistMargin(
    node: RTreeNode<T>,
    m: number,
    M: number,
    compare: (a: SpatialBBox, b: SpatialBBox) => number
  ): number {
    node.children.sort(compare);
    const leftBBox = distBBox(node, 0, m);
    const rightBBox = distBBox(node, M - m, M);
    let margin = bboxMargin(leftBBox) + bboxMargin(rightBBox);

    for (let i = m; i < M - m; i++) {
      extendBBox(leftBBox, node.children[i]);
      margin += bboxMargin(leftBBox);
    }
    for (let i = M - m - 1; i >= m; i--) {
      extendBBox(rightBBox, node.children[i]);
      margin += bboxMargin(rightBBox);
    }
    return margin;
  }

  private chooseSplitIndex(node: RTreeNode<T>, m: number, M: number): number {
    let minOverlap = Infinity;
    let minArea = Infinity;
    let index = m;

    for (let i = m; i <= M - m; i++) {
      const bbox1 = distBBox(node, 0, i);
      const bbox2 = distBBox(node, i, M);
      const overlap = intersectionArea(bbox1, bbox2);
      const area = bboxArea(bbox1) + bboxArea(bbox2);
      if (overlap < minOverlap) {
        minOverlap = overlap;
        index = i;
        minArea = area < minArea ? area : minArea;
      } else if (overlap === minOverlap && area < minArea) {
        minArea = area;
        index = i;
      }
    }
    return index;
  }

  private condense(path: RTreeNode<T>[]): void {
    for (let i = path.length - 1; i >= 0; i--) {
      if (path[i].children.length === 0) {
        if (i > 0) {
          const siblings = path[i - 1].children;
          const idx = siblings.indexOf(path[i]);
          if (idx !== -1) siblings.splice(idx, 1);
        } else {
          this.root = createNode<T>([], true, 1);
        }
      } else {
        calcNodeBBox(path[i]);
      }
    }
    while (!this.root.leaf && this.root.children.length === 1) {
      this.root = this.root.children[0] as RTreeNode<T>;
    }
  }
}

/** Computes a tight world-space AABB for any Skot board element (shape, frame, arrow, or freedraw). */
export function computeElementBBox(
  el: JevElement,
  elementsById: Map<string, JevElement>,
  arrowGeometries?: Map<string, ArrowGeometry>
): SpatialBBox {
  if (el.kind === "arrow") {
    const geom = arrowGeometries?.get(el.id) ?? resolveArrowEndpoints(el, elementsById);
    const { start, control, end } = geom;
    const pad = 16;
    const minX = Math.min(start.x, control.x, end.x) - pad;
    const minY = Math.min(start.y, control.y, end.y) - pad;
    const maxX = Math.max(start.x, control.x, end.x) + pad;
    const maxY = Math.max(start.y, control.y, end.y) + pad;
    return { minX, minY, maxX, maxY };
  }

  if (el.kind === "freedraw" && el.points && el.points.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < el.points.length; i++) {
      const p = el.points[i];
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    return { minX: minX - 10, minY: minY - 10, maxX: maxX + 10, maxY: maxY + 10 };
  }

  const padX = el.kind === "actor" ? 20 : 6;
  const padBottom = el.kind === "actor" ? 24 : 6;
  return {
    minX: el.x - padX,
    minY: el.y - 6,
    maxX: el.x + Math.max(0, el.width) + padX,
    maxY: el.y + Math.max(0, el.height) + padBottom,
  };
}

export interface ViewportVisibleBuckets {
  frames: JevElement[];
  arrows: JevElement[];
  freedraws: JevElement[];
  shapes: JevElement[];
  markdownNodes: JevElement[];
  totalVisible: number;
}

/**
 * Board-level spatial index wrapping a packed 2D R-Tree over every element on the whiteboard.
 * Provides O(log N + K) frustum culling, O(log N) hit-testing, marquee queries, and snap-guide lookup.
 */
export class BoardSpatialIndex {
  private readonly tree: SpatialIndex<JevElement>;
  private readonly allCount: number;

  constructor(
    elements: readonly JevElement[],
    elementsById: Map<string, JevElement>,
    arrowGeometries?: Map<string, ArrowGeometry>
  ) {
    this.tree = new SpatialIndex<JevElement>(DEFAULT_MAX_ENTRIES);
    this.allCount = elements.length;
    const entries: SpatialEntry<JevElement>[] = new Array(elements.length);
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const box = computeElementBBox(el, elementsById, arrowGeometries);
      entries[i] = {
        id: el.id,
        item: el,
        order: i,
        minX: box.minX,
        minY: box.minY,
        maxX: box.maxX,
        maxY: box.maxY,
      };
    }
    this.tree.load(entries);
  }

  get size(): number {
    return this.allCount;
  }

  stats(): SpatialIndexStats {
    return this.tree.stats();
  }

  /**
   * Incrementally updates a small set of modified elements in O(K log N) instead of
   * rebuilding the entire 25,000-element R-Tree after dragging or editing a single node.
   */
  updateElements(
    changedElements: ReadonlyArray<{ el: JevElement; order: number }>,
    elementsById: Map<string, JevElement>,
    arrowGeometries?: Map<string, ArrowGeometry>
  ): void {
    for (let i = 0; i < changedElements.length; i++) {
      const { el, order } = changedElements[i];
      const box = computeElementBBox(el, elementsById, arrowGeometries);
      this.tree.update({
        id: el.id,
        item: el,
        order,
        minX: box.minX,
        minY: box.minY,
        maxX: box.maxX,
        maxY: box.maxY,
      });
    }
  }

  /** Returns only elements intersecting the padded world-space viewport frustum, partitioned by render layer. */
  queryViewportBuckets(
    viewBounds: SpatialBBox,
    padding = 80,
    dragOverrides?: Map<string, ElementBox> | null
  ): ViewportVisibleBuckets {
    const entries = this.tree.queryViewport(viewBounds, padding);
    const frames: JevElement[] = [];
    const arrows: JevElement[] = [];
    const freedraws: JevElement[] = [];
    const shapes: JevElement[] = [];
    const markdownNodes: JevElement[] = [];
    const seen = dragOverrides && dragOverrides.size > 0 ? new Set<string>() : null;

    for (let i = 0; i < entries.length; i++) {
      const el = entries[i].item;
      if (seen) seen.add(el.id);
      if (isContainerKind(el.kind)) frames.push(el);
      else if (el.kind === "arrow") arrows.push(el);
      else if (el.kind === "freedraw") freedraws.push(el);
      else if (isShapeElement(el)) {
        shapes.push(el);
        if (el.kind === "markdown") markdownNodes.push(el);
      }
    }

    // Ensure actively dragged elements whose live override moved into view are never dropped
    if (dragOverrides && dragOverrides.size > 0 && seen) {
      const expanded: SpatialBBox = {
        minX: viewBounds.minX - padding,
        minY: viewBounds.minY - padding,
        maxX: viewBounds.maxX + padding,
        maxY: viewBounds.maxY + padding,
      };
      for (const [id, ov] of dragOverrides) {
        if (seen.has(id)) continue;
        const ovBox: SpatialBBox = {
          minX: ov.x,
          minY: ov.y,
          maxX: ov.x + ov.width,
          maxY: ov.y + ov.height,
        };
        if (!bboxesIntersect(ovBox, expanded)) continue;
        const entry = this.tree.getEntry(id);
        if (!entry) continue;
        const el = entry.item;
        if (isContainerKind(el.kind)) frames.push(el);
        else if (isShapeElement(el)) {
          shapes.push(el);
          if (el.kind === "markdown") markdownNodes.push(el);
        }
      }
    }

    return {
      frames,
      arrows,
      freedraws,
      shapes,
      markdownNodes,
      totalVisible: frames.length + arrows.length + freedraws.length + shapes.length,
    };
  }

  /** O(log N) hit-test matching Skot's exact pointer selection priority (shapes -> arrows -> freedraw -> container edges). */
  hitTest(
    pt: Point,
    arrowGeometry: (arrow: JevElement) => ArrowGeometry,
    ignoreId?: string
  ): JevElement | null {
    const candidates = this.tree.queryPoint(pt.x, pt.y, 16);
    if (candidates.length === 0) return null;

    // 1. Non-container shapes (topmost z-order first)
    for (let i = candidates.length - 1; i >= 0; i--) {
      const el = candidates[i].item;
      if (el.id === ignoreId || !isShapeElement(el) || isContainerKind(el.kind)) continue;
      if (
        pt.x >= el.x - 4 &&
        pt.x <= el.x + el.width + 4 &&
        pt.y >= el.y - 4 &&
        pt.y <= el.y + el.height + 4
      ) {
        return el;
      }
    }

    // 2. Arrows within 12px curve distance
    for (let i = candidates.length - 1; i >= 0; i--) {
      const arr = candidates[i].item;
      if (arr.id === ignoreId || arr.kind !== "arrow") continue;
      if (pointToArrowDistance(pt, arrowGeometry(arr)) < 12) return arr;
    }

    // 3. Freedraw strokes within 14px of any sample point
    for (let i = candidates.length - 1; i >= 0; i--) {
      const dr = candidates[i].item;
      if (dr.id === ignoreId || dr.kind !== "freedraw" || !dr.points) continue;
      if (dr.points.some((p) => distanceBetween(p, pt) < 14)) return dr;
    }

    // 4. Container border / header band
    for (let i = candidates.length - 1; i >= 0; i--) {
      const f = candidates[i].item;
      if (f.id === ignoreId || !isContainerKind(f.kind)) continue;
      const inOuter =
        pt.x >= f.x - 6 &&
        pt.x <= f.x + f.width + 6 &&
        pt.y >= f.y - 6 &&
        pt.y <= f.y + f.height + 6;
      const inInner =
        pt.x >= f.x + 16 &&
        pt.x <= f.x + f.width - 16 &&
        pt.y >= f.y + 34 &&
        pt.y <= f.y + f.height - 16;
      if (inOuter && !inInner) return f;
    }

    return null;
  }

  /** O(log N + K) marquee drag-selection matching Skot's exact overlap rules. */
  queryMarquee(
    marqueeRect: Rect,
    arrowGeometry: (arrow: JevElement) => ArrowGeometry
  ): string[] {
    if (marqueeRect.width <= 4 && marqueeRect.height <= 4) return [];
    const candidates = this.tree.queryRect(marqueeRect);
    const matched: string[] = [];

    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i].item;
      if (isShapeElement(el)) {
        if (
          rectsOverlap(
            marqueeRect,
            { x: el.x, y: el.y, width: el.width, height: el.height },
            0
          )
        ) {
          matched.push(el.id);
        }
      } else if (el.kind === "arrow") {
        const { start, end } = arrowGeometry(el);
        const arrowRect: Rect = {
          x: Math.min(start.x, end.x),
          y: Math.min(start.y, end.y),
          width: Math.max(1, Math.abs(end.x - start.x)),
          height: Math.max(1, Math.abs(end.y - start.y)),
        };
        if (rectsOverlap(marqueeRect, arrowRect, 0)) matched.push(el.id);
      } else if (el.kind === "freedraw" && el.points && el.points.length > 0) {
        if (
          el.points.some(
            (p) =>
              p.x >= marqueeRect.x &&
              p.x <= marqueeRect.x + marqueeRect.width &&
              p.y >= marqueeRect.y &&
              p.y <= marqueeRect.y + marqueeRect.height
          )
        ) {
          matched.push(el.id);
        }
      }
    }

    return matched;
  }

  /**
   * O(log N) alignment snap candidates along horizontal & vertical center strips within the visible viewport.
   */
  querySnapCandidates(
    cx: number,
    cy: number,
    threshold: number,
    movingIds: Set<string>,
    viewBounds: SpatialBBox
  ): JevElement[] {
    const hStrip = this.tree.searchUnordered({
      minX: viewBounds.minX,
      minY: cy - threshold - 200,
      maxX: viewBounds.maxX,
      maxY: cy + threshold + 200,
    });
    const vStrip = this.tree.searchUnordered({
      minX: cx - threshold - 200,
      minY: viewBounds.minY,
      maxX: cx + threshold + 200,
      maxY: viewBounds.maxY,
    });

    const seen = new Set<string>();
    const out: JevElement[] = [];
    for (const list of [hStrip, vStrip]) {
      for (let i = 0; i < list.length; i++) {
        const el = list[i].item;
        if (seen.has(el.id) || movingIds.has(el.id)) continue;
        if (!isShapeElement(el) || isContainerKind(el.kind)) continue;
        seen.add(el.id);
        out.push(el);
      }
    }
    return out;
  }
}
