/**
 * Pure classification logic for global workspace wheel & Safari gesture guards.
 *
 * Prevents trackpad pinch-zoom (ctrl/meta+wheel or Safari gesturestart/change)
 * and stray 2-finger scrolling over HUD overlays from zooming the browser's
 * visualViewport or scrolling the document (which pushed fixed toolbars off-screen),
 * while preserving smooth native scrolling inside explicitly scrollable drawers,
 * dialogs, menus, panels, and editors.
 */

export type WorkspaceWheelAction = "native-scroll" | "canvas" | "block";
export type WorkspaceGestureAction = "canvas" | "block";

const BLOCKED_MODAL_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="listbox"]',
  '[data-slot="dialog-content"]',
  '[data-slot="dialog-overlay"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-testid="markdown-editor"]',
  'aside[aria-label="Notation packs"]',
  'section[aria-label="Practice review"]',
].join(", ");

const SCROLLABLE_OVERFLOW_VALUES = new Set(["auto", "scroll", "overlay"]);
const SCROLL_EPSILON_PX = 1;

function resolveElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== "object") return null;
  if ("closest" in target && typeof (target as Element).closest === "function") {
    return target as Element;
  }
  if ("parentElement" in target) {
    return (target as Node).parentElement;
  }
  return null;
}

export function isZoomWheelEvent(event: { ctrlKey: boolean; metaKey: boolean }): boolean {
  return Boolean(event.ctrlKey || event.metaKey);
}

export function isInsideBlockedModal(target: EventTarget | null): boolean {
  const el = resolveElement(target);
  return Boolean(el?.closest(BLOCKED_MODAL_SELECTOR));
}

export type ComputedOverflow = { overflowX: string; overflowY: string };

export interface ScrollLockOptions {
  stopAt?: Element | null;
  getStyle?: (el: Element) => ComputedOverflow | null;
}

const defaultGetStyle = (el: Element): ComputedOverflow | null =>
  typeof window !== "undefined" && typeof window.getComputedStyle === "function"
    ? window.getComputedStyle(el)
    : null;

/**
 * Returns true if `target` sits inside an explicitly scrollable container (below the
 * document root / workspace root) that actually has overflow along the wheel's scroll axis.
 */
export function hasScrollableAncestor(
  target: EventTarget | null,
  deltaX: number,
  deltaY: number,
  options?: Element | null | ScrollLockOptions
): boolean {
  const stopAt =
    options && typeof options === "object" && "stopAt" in options
      ? options.stopAt
      : (options as Element | null | undefined);
  const getStyle =
    options && typeof options === "object" && "getStyle" in options && options.getStyle
      ? options.getStyle
      : defaultGetStyle;

  let el = resolveElement(target);
  const body = typeof document !== "undefined" ? document.body : null;
  const docEl = typeof document !== "undefined" ? document.documentElement : null;

  while (el && el !== stopAt && el !== body && el !== docEl) {
    const tag = el.tagName?.toUpperCase();
    if (tag === "SELECT") return true;

    const style = getStyle(el);
    const overflowY = style?.overflowY ?? "";
    const overflowX = style?.overflowX ?? "";

    const allowsY = SCROLLABLE_OVERFLOW_VALUES.has(overflowY) || tag === "TEXTAREA";
    const allowsX = SCROLLABLE_OVERFLOW_VALUES.has(overflowX) || tag === "TEXTAREA";

    const canScrollY = allowsY && el.scrollHeight > el.clientHeight + SCROLL_EPSILON_PX;
    const canScrollX = allowsX && el.scrollWidth > el.clientWidth + SCROLL_EPSILON_PX;

    if (canScrollY && (deltaY !== 0 || deltaX === 0)) {
      return true;
    }
    if (canScrollX && Math.abs(deltaX) > Math.abs(deltaY)) {
      return true;
    }

    el = el.parentElement;
  }

  return false;
}

/**
 * Decides how the workspace's global non-passive `wheel` listener should handle an event
 * that was not already handled by `JevCanvas`:
 * - `"native-scroll"`: do NOT preventDefault; let the overflowing panel/modal/editor scroll.
 * - `"block"`: call preventDefault without moving the canvas (e.g. pinch or non-overflowing
 *   wheel inside a modal/menu/editor).
 * - `"canvas"`: call preventDefault and forward pan/zoom to the canvas camera.
 */
export function classifyWorkspaceWheel(
  target: EventTarget | null,
  event: { ctrlKey: boolean; metaKey: boolean; deltaX: number; deltaY: number },
  options?: Element | null | ScrollLockOptions
): WorkspaceWheelAction {
  if (isZoomWheelEvent(event)) {
    return isInsideBlockedModal(target) ? "block" : "canvas";
  }

  if (hasScrollableAncestor(target, event.deltaX, event.deltaY, options)) {
    return "native-scroll";
  }

  if (isInsideBlockedModal(target)) {
    return "block";
  }

  return "canvas";
}

/**
 * Decides how the workspace's global non-passive Safari `gesturestart`/`gesturechange`/`gestureend`
 * listener should handle an event not already handled by `JevCanvas`.
 * Always calls `preventDefault()` so Safari never zooms the visualViewport.
 */
export function classifyWorkspaceGesture(target: EventTarget | null): WorkspaceGestureAction {
  return isInsideBlockedModal(target) ? "block" : "canvas";
}
