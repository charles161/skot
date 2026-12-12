"""Regression check: scrolling or pinching over any workspace overlay must NEVER scroll the document
or trigger native browser pinch-zoom (which pushed top toolbar, bottom command bar, and zoom pill
off-screen while leaving only the blank-sheet prompt visible).

Meanwhile, explicitly scrollable dialogs, drawers, panels, and the Markdown editor must still scroll
smoothly under wheel input.
"""
from conftest import assert_no_console_errors, check
from test_features import shot


HUD_SELECTORS = {
    "topbar_menu": '[data-testid="topbar-menu-btn"]',
    "topbar_tools": 'nav[aria-label="Drawing tools"]',
    "topbar_right": '[data-testid="suggestions-mode-btn"]',
    "thought_bar": 'input[aria-label="Describe a component or diagram flow to draw"]',
    "zoom_pill": '[role="group"][aria-label="Canvas zoom controls"]',
}


def read_viewport_lock_state(page):
    return page.evaluate(
        """(selectors) => {
            const vv = window.visualViewport;
            const hud = {};
            for (const [name, sel] of Object.entries(selectors)) {
                const el = document.querySelector(sel);
                if (!el) {
                    hud[name] = null;
                    continue;
                }
                const r = el.getBoundingClientRect();
                const cs = getComputedStyle(el);
                const opacity = parseFloat(cs.opacity || "0");
                const visible = cs.display !== "none" && cs.visibility !== "hidden" && opacity > 0 && r.width > 0 && r.height > 0;
                const inLayout =
                    r.left >= -1 &&
                    r.top >= -1 &&
                    r.right <= window.innerWidth + 1 &&
                    r.bottom <= window.innerHeight + 1;
                const inVisual = vv
                    ? (
                        r.left >= vv.offsetLeft - 1 &&
                        r.top >= vv.offsetTop - 1 &&
                        r.right <= vv.offsetLeft + vv.width + 1 &&
                        r.bottom <= vv.offsetTop + vv.height + 1
                    )
                    : inLayout;
                hud[name] = {
                    top: Math.round(r.top),
                    left: Math.round(r.left),
                    right: Math.round(r.right),
                    bottom: Math.round(r.bottom),
                    width: Math.round(r.width),
                    height: Math.round(r.height),
                    opacity,
                    visible,
                    inLayout,
                    inVisual,
                };
            }
            return {
                scrollX: window.scrollX,
                scrollY: window.scrollY,
                docScrollTop: document.documentElement.scrollTop,
                docScrollLeft: document.documentElement.scrollLeft,
                bodyScrollTop: document.body.scrollTop,
                bodyScrollLeft: document.body.scrollLeft,
                innerWidth: window.innerWidth,
                innerHeight: window.innerHeight,
                vv: vv
                    ? {
                        scale: Math.round(vv.scale * 1000) / 1000,
                        offsetTop: Math.round(vv.offsetTop),
                        offsetLeft: Math.round(vv.offsetLeft),
                        width: Math.round(vv.width),
                        height: Math.round(vv.height),
                    }
                    : null,
                hud,
            };
        }""",
        HUD_SELECTORS,
    )


def assert_hud_locked(page, label, check_zoom_pill=True):
    st = read_viewport_lock_state(page)
    assert st["scrollX"] == 0 and st["scrollY"] == 0, f"{label}: window scrolled: {st}"
    assert st["docScrollTop"] == 0 and st["docScrollLeft"] == 0, f"{label}: documentElement scrolled: {st}"
    assert st["bodyScrollTop"] == 0 and st["bodyScrollLeft"] == 0, f"{label}: body scrolled: {st}"
    if st["vv"] is not None:
        assert abs(st["vv"]["scale"] - 1.0) <= 0.01, f"{label}: native browser pinch-zoom leaked (visualViewport={st['vv']})"
        assert abs(st["vv"]["offsetTop"]) <= 1 and abs(st["vv"]["offsetLeft"]) <= 1, (
            f"{label}: visualViewport drifted (visualViewport={st['vv']})"
        )
    for name, box in st["hud"].items():
        if name == "zoom_pill" and not check_zoom_pill:
            continue
        assert box is not None, f"{label}: HUD element {name} missing from DOM"
        assert box["visible"], f"{label}: HUD element {name} not visible: {box}"
        assert box["inLayout"], f"{label}: HUD element {name} outside layout viewport ({st['innerWidth']}x{st['innerHeight']}): {box}"
        assert box["inVisual"], f"{label}: HUD element {name} pushed outside visual viewport ({st['vv']}): {box}"
    return st


def box_center(locator):
    box = locator.bounding_box()
    assert box is not None, f"Could not get bounding box for {locator}"
    return box["x"] + box["width"] / 2.0, box["y"] + box["height"] / 2.0


def aggressive_scroll_and_pinch(page, cdp, x, y):
    """Simulate real trackpad 2-finger scroll + pinch-zoom + Ctrl+wheel at screen point (x, y)."""
    page.mouse.move(x, y)
    for dx, dy in ((0, 240), (160, 180), (-120, -200), (0, 320)):
        cdp.send(
            "Input.dispatchMouseEvent",
            {"type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy},
        )
    cdp.send(
        "Input.synthesizePinchGesture",
        {"x": x, "y": y, "scaleFactor": 2.2, "relativeSpeed": 300, "gestureSourceType": "mouse"},
    )
    cdp.send(
        "Input.dispatchMouseEvent",
        {"type": "mouseWheel", "x": x, "y": y, "deltaX": 0, "deltaY": -80, "modifiers": 2},
    )
    page.wait_for_timeout(250)


@check("viewport-overlay-scroll-lock")
def test_viewport_overlay_scroll_lock(page, base_url, skot, evidence):
    cdp = page.context.new_cdp_session(page)

    # 1. Visit `/` (which routes to a fresh blank board `/b/<id>`)
    page.set_viewport_size({"width": 1440, "height": 900})
    page.goto(base_url + "/", wait_until="load", timeout=60000)
    skot.wait_board()
    page.wait_for_timeout(400)
    assert_hud_locked(page, "initial /")
    shot(page, evidence, "viewport-overlay-scroll-lock", "1-initial")

    # 2. Aggressive scroll + trackpad pinch directly over EVERY overlay surface on `/b/...`
    board_url = page.url
    page.goto(board_url, wait_until="load", timeout=60000)
    skot.wait_board()
    page.wait_for_timeout(400)

    surfaces = [
        ("blank-sheet heading", page.get_by_role("heading", level=1)),
        ("blank-sheet Examples button", page.get_by_role("region", name="Start sketching on Skot").get_by_role("button", name="Examples", exact=True)),
        ("top menu bar", page.get_by_test_id("topbar-menu-btn")),
        ("top tool dock", page.locator('nav[aria-label="Drawing tools"]')),
        ("bottom ThoughtBar", page.locator('input[aria-label="Describe a component or diagram flow to draw"]')),
        ("bottom-right zoom pill", page.locator('[role="group"][aria-label="Canvas zoom controls"]')),
    ]

    canvas_moved = {}
    for surface_name, loc in surfaces:
        vp_before = skot.viewport()
        x, y = box_center(loc)
        aggressive_scroll_and_pinch(page, cdp, x, y)
        assert_hud_locked(page, f"after gestures over {surface_name}")
        vp_after = skot.viewport()
        canvas_moved[surface_name] = (
            abs(vp_after["zoom"] - vp_before["zoom"]) > 0.05
            or abs(vp_after["x"] - vp_before["x"]) > 5
            or abs(vp_after["y"] - vp_before["y"]) > 5
        )
        assert canvas_moved[surface_name], (
            f"Expected pinch/scroll over {surface_name} to control canvas camera instead of leaking or dropping: "
            f"before={vp_before}, after={vp_after}"
        )

    # Also test over open canvas
    aggressive_scroll_and_pinch(page, cdp, 260, 420)
    assert_hud_locked(page, "after gestures over canvas")
    shot(page, evidence, "viewport-overlay-scroll-lock", "2-after-overlay-gestures")

    # 3. Explicitly scrollable overlays MUST still scroll smoothly AND never leak browser zoom!
    # 3a. Examples panel on a compact laptop viewport (620px tall so Examples overflows vertically)
    page.set_viewport_size({"width": 1280, "height": 600})
    page.wait_for_timeout(200)
    skot.open_examples()
    page.wait_for_timeout(200)
    examples_scroll = page.locator('[role="region"][aria-label="Start sketching on Skot"] > div')
    ex_metrics = examples_scroll.evaluate("el => ({ sh: el.scrollHeight, ch: el.clientHeight, st: el.scrollTop })")
    assert ex_metrics["sh"] > ex_metrics["ch"], f"Examples container did not overflow at 1280x600: {ex_metrics}"
    ex_x, ex_y = box_center(examples_scroll)
    for _ in range(6):
        cdp.send("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": ex_x, "y": ex_y, "deltaX": 0, "deltaY": 120})
    page.wait_for_timeout(200)
    ex_st = examples_scroll.evaluate("el => el.scrollTop")
    assert ex_st > 0, f"Examples panel failed to scroll under wheel input (scrollTop={ex_st})"
    # Pinch over Examples must still block native browser zoom
    cdp.send("Input.synthesizePinchGesture", {"x": ex_x, "y": ex_y, "scaleFactor": 1.8, "relativeSpeed": 300, "gestureSourceType": "mouse"})
    page.wait_for_timeout(250)
    assert_hud_locked(page, "after scroll+pinch over Examples")
    page.keyboard.press("Escape")
    page.wait_for_timeout(150)

    # 3b. My Boards dialog with many boards -> scrolls smoothly & blocks browser zoom
    page.evaluate(
        """() => {
            const now = Date.now();
            for (let i = 0; i < 18; i++) {
                const id = 'scroll-test-board-' + i;
                localStorage.setItem('jev_board_' + id, JSON.stringify({
                    version: 1,
                    boardTitle: 'Scrollable Board #' + i,
                    elements: [],
                    updatedAt: now - i * 60000,
                }));
            }
        }"""
    )
    page.get_by_test_id("topbar-boards-btn").click()
    boards_dialog = page.get_by_role("dialog", name="My boards")
    boards_dialog.wait_for(state="visible", timeout=5000)
    page.wait_for_timeout(150)
    bd_metrics = boards_dialog.evaluate("el => ({ sh: el.scrollHeight, ch: el.clientHeight, st: el.scrollTop })")
    assert bd_metrics["sh"] > bd_metrics["ch"], f"My boards dialog did not overflow: {bd_metrics}"
    bd_x, bd_y = box_center(boards_dialog)
    for _ in range(6):
        cdp.send("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": bd_x, "y": bd_y, "deltaX": 0, "deltaY": 120})
    page.wait_for_timeout(200)
    bd_st = boards_dialog.evaluate("el => el.scrollTop")
    assert bd_st > 0, f"My boards dialog failed to scroll under wheel input (scrollTop={bd_st})"
    cdp.send("Input.synthesizePinchGesture", {"x": bd_x, "y": bd_y, "scaleFactor": 1.8, "relativeSpeed": 300, "gestureSourceType": "mouse"})
    page.wait_for_timeout(250)
    assert_hud_locked(page, "after scroll+pinch over My boards dialog")
    page.keyboard.press("Escape")
    page.wait_for_timeout(150)

    # 3c. Practice picker dialog on compact viewport -> scrolls smoothly & blocks browser zoom
    page.set_viewport_size({"width": 1280, "height": 380})
    page.wait_for_timeout(150)
    page.get_by_test_id("topbar-practice-btn").click()
    practice_dialog = page.get_by_role("dialog", name="Practice a problem")
    practice_dialog.wait_for(state="visible", timeout=5000)
    page.wait_for_timeout(150)
    pr_metrics = practice_dialog.evaluate("el => ({ sh: el.scrollHeight, ch: el.clientHeight, st: el.scrollTop })")
    assert pr_metrics["sh"] > pr_metrics["ch"], f"Practice dialog did not overflow at 1280x380: {pr_metrics}"
    pr_x, pr_y = box_center(practice_dialog)
    for _ in range(6):
        cdp.send("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": pr_x, "y": pr_y, "deltaX": 0, "deltaY": 120})
    page.wait_for_timeout(200)
    pr_st = practice_dialog.evaluate("el => el.scrollTop")
    assert pr_st > 0, f"Practice dialog failed to scroll under wheel input (scrollTop={pr_st})"
    cdp.send("Input.synthesizePinchGesture", {"x": pr_x, "y": pr_y, "scaleFactor": 1.8, "relativeSpeed": 300, "gestureSourceType": "mouse"})
    page.wait_for_timeout(250)
    assert_hud_locked(page, "after scroll+pinch over Practice dialog")
    page.keyboard.press("Escape")
    page.wait_for_timeout(150)

    # 3d. Markdown editor textarea -> scrolls smoothly & blocks browser zoom
    page.set_viewport_size({"width": 1440, "height": 900})
    page.wait_for_timeout(150)
    page.get_by_role("button", name="Markdown tool (Alt+M)").click()
    page.mouse.click(520, 380)
    md_editor = page.get_by_test_id("markdown-editor")
    md_editor.wait_for(state="visible", timeout=5000)
    md_textarea = md_editor.locator("textarea")
    long_md = "\n".join([f"- Checklist line {i}: verify scrollable markdown body" for i in range(1, 35)])
    md_textarea.fill(long_md)
    page.wait_for_timeout(150)
    # Reset scrollTop to 0 after fill
    md_textarea.evaluate("el => { el.scrollTop = 0; }")
    md_metrics = md_textarea.evaluate("el => ({ sh: el.scrollHeight, ch: el.clientHeight, st: el.scrollTop })")
    assert md_metrics["sh"] > md_metrics["ch"], f"Markdown textarea did not overflow: {md_metrics}"
    md_x, md_y = box_center(md_textarea)
    for _ in range(6):
        cdp.send("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": md_x, "y": md_y, "deltaX": 0, "deltaY": 120})
    page.wait_for_timeout(200)
    md_st = md_textarea.evaluate("el => el.scrollTop")
    assert md_st > 0, f"Markdown editor textarea failed to scroll under wheel input (scrollTop={md_st})"
    cdp.send("Input.synthesizePinchGesture", {"x": md_x, "y": md_y, "scaleFactor": 1.8, "relativeSpeed": 300, "gestureSourceType": "mouse"})
    page.wait_for_timeout(250)
    assert_hud_locked(page, "after scroll+pinch over Markdown editor")
    shot(page, evidence, "viewport-overlay-scroll-lock", "3-markdown-editor-scroll")

    evidence.note(canvas_moved=canvas_moved, scroll_tops={"examples": ex_st, "boards": bd_st, "practice": pr_st, "markdown": md_st})
    assert_no_console_errors(evidence)
