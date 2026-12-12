import { isShapeElement, resolveArrowEndpoints, type ArrowGeometry } from "./geometry";
import { layoutArrowLabels } from "./ghost-geometry";
import { isContainerKind } from "./notation-kinds";
import { BoardSpatialIndex } from "./spatial-index";
import type { JevElement, Point } from "./types";

/**
 * Maintains derived board structures (elementsById, arrowGeometries, labelSpots, layer buckets,
 * and BoardSpatialIndex) incrementally: single-node drag/edit updates touch only O(changed) elements
 * and their directly attached arrows (<1ms on a 25,000-element board).
 */
export class IncrementalSceneIndex {
  elements: readonly JevElement[] = [];
  elementsById = new Map<string, JevElement>();
  arrowGeometries = new Map<string, ArrowGeometry>();
  labelSpots = new Map<string, Point>();
  frames: JevElement[] = [];
  arrows: JevElement[] = [];
  freedraws: JevElement[] = [];
  shapes: JevElement[] = [];
  markdownNodes: JevElement[] = [];
  spatialIndex = new BoardSpatialIndex([], this.elementsById, this.arrowGeometries);
  revision = 0;

  private incidentArrows = new Map<string, Array<{ el: JevElement; order: number }>>();
  private bucketSlot = new Map<
    string,
    { bucket: "frame" | "arrow" | "freedraw" | "shape"; idx: number; mdIdx?: number }
  >();

  sync(nextElements: readonly JevElement[]): number {
    if (nextElements === this.elements) return this.revision;

    // Incremental fast-path: same length, large board, <= 64 in-place modified elements
    if (this.elements.length === nextElements.length && nextElements.length > 500) {
      let aligned = true;
      const changed: Array<{ el: JevElement; order: number }> = [];
      for (let i = 0; i < nextElements.length; i++) {
        const prevEl = this.elements[i];
        const nextEl = nextElements[i];
        if (prevEl === nextEl) continue;
        if (prevEl.id !== nextEl.id || prevEl.kind !== nextEl.kind) {
          aligned = false;
          break;
        }
        changed.push({ el: nextEl, order: i });
        if (changed.length > 64) {
          aligned = false;
          break;
        }
      }

      if (aligned && changed.length > 0) {
        const dirtyForTree: Array<{ el: JevElement; order: number }> = [];
        const dirtyArrowIds = new Set<string>();

        for (let i = 0; i < changed.length; i++) {
          const { el, order } = changed[i];
          this.elementsById.set(el.id, el);
          const slot = this.bucketSlot.get(el.id);
          if (slot) {
            if (slot.bucket === "frame") this.frames[slot.idx] = el;
            else if (slot.bucket === "arrow") this.arrows[slot.idx] = el;
            else if (slot.bucket === "freedraw") this.freedraws[slot.idx] = el;
            else {
              this.shapes[slot.idx] = el;
              if (slot.mdIdx !== undefined) this.markdownNodes[slot.mdIdx] = el;
            }
          }
          dirtyForTree.push({ el, order });
          if (el.kind === "arrow") {
            dirtyArrowIds.add(el.id);
          } else {
            const attached = this.incidentArrows.get(el.id);
            if (attached) {
              for (let a = 0; a < attached.length; a++) {
                const entry = attached[a];
                if (!dirtyArrowIds.has(entry.el.id)) {
                  dirtyArrowIds.add(entry.el.id);
                  const latestArrow = this.elementsById.get(entry.el.id) ?? entry.el;
                  dirtyForTree.push({ el: latestArrow, order: entry.order });
                }
              }
            }
          }
        }

        // Recompute geometry & label midpoint ONLY for affected arrows
        for (const arrowId of dirtyArrowIds) {
          const arrow = this.elementsById.get(arrowId);
          if (!arrow || arrow.kind !== "arrow") continue;
          const geom = resolveArrowEndpoints(arrow, this.elementsById);
          this.arrowGeometries.set(arrow.id, geom);
          if (arrow.label?.trim()) {
            this.labelSpots.set(arrow.id, {
              x: 0.25 * geom.start.x + 0.5 * geom.control.x + 0.25 * geom.end.x,
              y: 0.25 * geom.start.y + 0.5 * geom.control.y + 0.25 * geom.end.y,
            });
          } else {
            this.labelSpots.delete(arrow.id);
          }
        }

        this.spatialIndex.updateElements(dirtyForTree, this.elementsById, this.arrowGeometries);
        this.elements = nextElements;
        this.revision += 1;
        return this.revision;
      }
    }

    // Full rebuild path (initial mount, additions/deletions, or bulk Worker layout)
    const byId = new Map<string, JevElement>();
    const frames: JevElement[] = [];
    const arrows: JevElement[] = [];
    const freedraws: JevElement[] = [];
    const shapes: JevElement[] = [];
    const markdownNodes: JevElement[] = [];
    const incidentArrows = new Map<string, Array<{ el: JevElement; order: number }>>();
    const bucketSlot = new Map<
      string,
      { bucket: "frame" | "arrow" | "freedraw" | "shape"; idx: number; mdIdx?: number }
    >();

    for (let i = 0; i < nextElements.length; i++) {
      const e = nextElements[i];
      byId.set(e.id, e);
      if (isContainerKind(e.kind)) {
        bucketSlot.set(e.id, { bucket: "frame", idx: frames.length });
        frames.push(e);
      } else if (e.kind === "arrow") {
        bucketSlot.set(e.id, { bucket: "arrow", idx: arrows.length });
        arrows.push(e);
        if (e.fromId) {
          let list = incidentArrows.get(e.fromId);
          if (!list) {
            list = [];
            incidentArrows.set(e.fromId, list);
          }
          list.push({ el: e, order: i });
        }
        if (e.toId && e.toId !== e.fromId) {
          let list = incidentArrows.get(e.toId);
          if (!list) {
            list = [];
            incidentArrows.set(e.toId, list);
          }
          list.push({ el: e, order: i });
        }
      } else if (e.kind === "freedraw") {
        bucketSlot.set(e.id, { bucket: "freedraw", idx: freedraws.length });
        freedraws.push(e);
      } else if (isShapeElement(e)) {
        let mdIdx: number | undefined;
        if (e.kind === "markdown") {
          mdIdx = markdownNodes.length;
          markdownNodes.push(e);
        }
        bucketSlot.set(e.id, { bucket: "shape", idx: shapes.length, mdIdx });
        shapes.push(e);
      }
    }

    const arrowGeometries = new Map<string, ArrowGeometry>();
    for (let i = 0; i < arrows.length; i++) {
      const a = arrows[i];
      arrowGeometries.set(a.id, resolveArrowEndpoints(a, byId));
    }

    // For massive boards (> 1,000 arrows), place arrow labels directly at curve midpoints in O(E)
    // while keeping full collision-sliding layoutArrowLabels for interactive diagrams.
    let labelSpots: Map<string, Point>;
    if (arrows.length > 1000) {
      labelSpots = new Map<string, Point>();
      for (let i = 0; i < arrows.length; i++) {
        const a = arrows[i];
        if (!a.label?.trim()) continue;
        const g = arrowGeometries.get(a.id)!;
        labelSpots.set(a.id, {
          x: 0.25 * g.start.x + 0.5 * g.control.x + 0.25 * g.end.x,
          y: 0.25 * g.start.y + 0.5 * g.control.y + 0.25 * g.end.y,
        });
      }
    } else {
      labelSpots = layoutArrowLabels(nextElements, byId);
    }

    this.elements = nextElements;
    this.elementsById = byId;
    this.arrowGeometries = arrowGeometries;
    this.labelSpots = labelSpots;
    this.frames = frames;
    this.arrows = arrows;
    this.freedraws = freedraws;
    this.shapes = shapes;
    this.markdownNodes = markdownNodes;
    this.incidentArrows = incidentArrows;
    this.bucketSlot = bucketSlot;
    this.spatialIndex = new BoardSpatialIndex(nextElements, byId, arrowGeometries);
    this.revision += 1;
    return this.revision;
  }
}
