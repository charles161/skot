import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyWorkspaceGesture,
  classifyWorkspaceWheel,
  hasScrollableAncestor,
  isInsideBlockedModal,
  isZoomWheelEvent,
  type ComputedOverflow,
} from "@/lib/jev/viewport-scroll-lock";

interface StubElement {
  tagName: string;
  attrs: Record<string, string>;
  scrollHeight: number;
  clientHeight: number;
  scrollWidth: number;
  clientWidth: number;
  overflow: ComputedOverflow;
  parentElement: StubElement | null;
  closest: (selector: string) => StubElement | null;
}

function matchesSimpleSelector(el: StubElement, part: string): boolean {
  const s = part.trim();
  const tagAttr = s.match(/^([a-z]+)?\[([^=\]]+)="([^"]+)"\]$/i);
  if (tagAttr) {
    const [, tag, attr, val] = tagAttr;
    if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    return el.attrs[attr] === val;
  }
  return el.tagName.toLowerCase() === s.toLowerCase();
}

function makeEl(opts: {
  tagName?: string;
  attrs?: Record<string, string>;
  scrollHeight?: number;
  clientHeight?: number;
  scrollWidth?: number;
  clientWidth?: number;
  overflowX?: string;
  overflowY?: string;
  parent?: StubElement | null;
}): StubElement {
  const el: StubElement = {
    tagName: (opts.tagName ?? "DIV").toUpperCase(),
    attrs: opts.attrs ?? {},
    scrollHeight: opts.scrollHeight ?? 100,
    clientHeight: opts.clientHeight ?? 100,
    scrollWidth: opts.scrollWidth ?? 100,
    clientWidth: opts.clientWidth ?? 100,
    overflow: { overflowX: opts.overflowX ?? "visible", overflowY: opts.overflowY ?? "visible" },
    parentElement: opts.parent ?? null,
    closest(selector: string) {
      const parts = selector.split(",");
      let cur: StubElement | null = el;
      while (cur) {
        if (parts.some((p) => matchesSimpleSelector(cur!, p))) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
  };
  return el;
}

const getStubStyle = (el: Element): ComputedOverflow =>
  (el as unknown as StubElement).overflow;

describe("viewport-scroll-lock classification", () => {
  it("recognizes ctrl+wheel and meta+wheel as browser zoom gestures", () => {
    expect(isZoomWheelEvent({ ctrlKey: true, metaKey: false })).toBe(true);
    expect(isZoomWheelEvent({ ctrlKey: false, metaKey: true })).toBe(true);
    expect(isZoomWheelEvent({ ctrlKey: false, metaKey: false })).toBe(false);
  });

  it("forwards pinch/ctrl+wheel and plain wheel over non-scrollable HUD overlays (and text nodes) to canvas", () => {
    const root = makeEl({ tagName: "DIV" });
    const header = makeEl({ tagName: "HEADER", parent: root });
    const button = makeEl({ tagName: "BUTTON", parent: header });
    const textNode = { parentElement: button } as unknown as EventTarget;

    expect(
      classifyWorkspaceWheel(
        button as unknown as EventTarget,
        { ctrlKey: true, metaKey: false, deltaX: 0, deltaY: -20 },
        { stopAt: root as unknown as Element, getStyle: getStubStyle }
      )
    ).toBe("canvas");
    expect(
      classifyWorkspaceWheel(
        textNode,
        { ctrlKey: false, metaKey: false, deltaX: 12, deltaY: 80 },
        { stopAt: root as unknown as Element, getStyle: getStubStyle }
      )
    ).toBe("canvas");
    expect(classifyWorkspaceGesture(button as unknown as EventTarget)).toBe("canvas");
  });

  it("allows native vertical scrolling inside overflowing drawers/dialogs, while blocking browser pinch-zoom", () => {
    const root = makeEl({ tagName: "DIV" });
    const dialog = makeEl({
      tagName: "DIV",
      attrs: { role: "dialog" },
      overflowY: "auto",
      scrollHeight: 900,
      clientHeight: 400,
      parent: root,
    });
    const item = makeEl({ tagName: "DIV", parent: dialog });

    expect(
      hasScrollableAncestor(item as unknown as EventTarget, 0, 120, {
        stopAt: root as unknown as Element,
        getStyle: getStubStyle,
      })
    ).toBe(true);
    expect(
      classifyWorkspaceWheel(
        item as unknown as EventTarget,
        { ctrlKey: false, metaKey: false, deltaX: 0, deltaY: 120 },
        { stopAt: root as unknown as Element, getStyle: getStubStyle }
      )
    ).toBe("native-scroll");
    // Pinch over an open dialog MUST block browser zoom without zooming the canvas behind the modal
    expect(
      classifyWorkspaceWheel(
        item as unknown as EventTarget,
        { ctrlKey: true, metaKey: false, deltaX: 0, deltaY: -25 },
        { stopAt: root as unknown as Element, getStyle: getStubStyle }
      )
    ).toBe("block");
    expect(classifyWorkspaceGesture(item as unknown as EventTarget)).toBe("block");
  });

  it("blocks stray wheel inside non-overflowing dialogs/menus/editors without moving the canvas", () => {
    const dialog = makeEl({
      tagName: "DIV",
      attrs: { "data-slot": "dialog-content" },
      overflowY: "auto",
      scrollHeight: 300,
      clientHeight: 300,
    });
    const heading = makeEl({ tagName: "H2", parent: dialog });

    expect(isInsideBlockedModal(heading as unknown as EventTarget)).toBe(true);
    expect(
      classifyWorkspaceWheel(
        heading as unknown as EventTarget,
        { ctrlKey: false, metaKey: false, deltaX: 0, deltaY: 120 },
        { getStyle: getStubStyle }
      )
    ).toBe("block");
  });

  it("allows native scroll on overflowing textarea and select, but blocks ctrl+wheel zoom", () => {
    const editor = makeEl({ tagName: "DIV", attrs: { "data-testid": "markdown-editor" } });
    const textarea = makeEl({
      tagName: "TEXTAREA",
      scrollHeight: 600,
      clientHeight: 180,
      parent: editor,
    });

    expect(
      classifyWorkspaceWheel(
        textarea as unknown as EventTarget,
        { ctrlKey: false, metaKey: false, deltaX: 0, deltaY: 60 },
        { getStyle: getStubStyle }
      )
    ).toBe("native-scroll");
    expect(
      classifyWorkspaceWheel(
        textarea as unknown as EventTarget,
        { ctrlKey: true, metaKey: false, deltaX: 0, deltaY: -20 },
        { getStyle: getStubStyle }
      )
    ).toBe("block");

    const select = makeEl({ tagName: "SELECT" });
    expect(
      classifyWorkspaceWheel(
        select as unknown as EventTarget,
        { ctrlKey: false, metaKey: false, deltaX: 0, deltaY: 40 },
        { getStyle: getStubStyle }
      )
    ).toBe("native-scroll");
  });

  it("lets horizontally-overflowing toolbars scroll horizontally while forwarding vertical wheel to canvas", () => {
    const root = makeEl({ tagName: "DIV" });
    const nav = makeEl({
      tagName: "NAV",
      overflowX: "auto",
      overflowY: "hidden",
      scrollWidth: 640,
      clientWidth: 320,
      scrollHeight: 40,
      clientHeight: 40,
      parent: root,
    });
    const btn = makeEl({ tagName: "BUTTON", parent: nav });

    expect(
      classifyWorkspaceWheel(
        btn as unknown as EventTarget,
        { ctrlKey: false, metaKey: false, deltaX: 40, deltaY: 0 },
        { stopAt: root as unknown as Element, getStyle: getStubStyle }
      )
    ).toBe("native-scroll");
    expect(
      classifyWorkspaceWheel(
        btn as unknown as EventTarget,
        { ctrlKey: false, metaKey: false, deltaX: 0, deltaY: 80 },
        { stopAt: root as unknown as Element, getStyle: getStubStyle }
      )
    ).toBe("canvas");
  });
});

describe("viewport lock deterministic wiring", () => {
  it("locks workspace root viewport and registers global non-passive wheel & Safari gesture guards", () => {
    const workspace = readFileSync(
      path.resolve(__dirname, "../../components/jev/JevWorkspace.tsx"),
      "utf8"
    );
    const canvas = readFileSync(
      path.resolve(__dirname, "../../components/jev/JevCanvas.tsx"),
      "utf8"
    );
    const css = readFileSync(path.resolve(__dirname, "../../app/globals.css"), "utf8");

    expect(workspace).toMatch(/fixed inset-0 h-dvh w-screen overflow-hidden overscroll-none/);
    expect(workspace).toMatch(/skot-workspace-lock/);
    expect(workspace).toMatch(/window\.addEventListener\("wheel",\s*onWindowWheel,\s*\{\s*passive:\s*false\s*\}\)/);
    expect(workspace).toMatch(/window\.addEventListener\("gesturestart"/);
    expect(workspace).toMatch(/window\.addEventListener\("gesturechange"/);
    expect(workspace).toMatch(/window\.addEventListener\("gestureend"/);
    expect(workspace).toMatch(/viewportInputRef=\{canvasViewportInputRef\}/);
    expect(canvas).toMatch(/viewportInputRef/);
    expect(css).toMatch(/html\.skot-workspace-lock/);
  });
});
