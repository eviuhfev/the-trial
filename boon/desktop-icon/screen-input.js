// BOON computer use, the Mac side of one action: run by screen-control.js (inside the desktop icon app) as
//   osascript -l JavaScript screen-input.js '<request JSON>'
// and prints one JSON reply. It posts real mouse/keyboard events through CoreGraphics (CGEventPost), so macOS asks
// for Accessibility permission once, for the app that started it: the desktop icon ("Electron" in System Settings),
// because osascript runs as its child. Nothing here reads the screen itself; screen-control.js takes the pictures.
//
// Every request also carries the app names it must refuse to act in ("block") and, for a Return press, the chat and
// mail apps where Return sends a message ("blockReturn"). Both checks run here, right before the event is posted,
// against the app that is actually in front and the window actually under the pointer, so the last line that can
// say no is the one that knows what is really there.
//
// Requests: {cmd: "check"} reports trust and the front app; {cmd: "click", x, y, button: "left"|"right",
// count: 1|2}; {cmd: "key", code, flags, name}; {cmd: "scroll", x, y, dy, dx}; {cmd: "info", x, y} reads the
// element under a point for the safety check without doing anything. x/y are global screen points (top-left of the
// main display is 0,0), the same space screen-control.js gets from Electron's screen module.
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
ObjC.import("ApplicationServices");

// CoreGraphics numbers, written out instead of read from the bridge so a missing constant can't turn into undefined.
const HID_TAP = 0;                         // kCGHIDEventTap
const MOUSE_MOVED = 5, LEFT_DOWN = 1, LEFT_UP = 2, RIGHT_DOWN = 3, RIGHT_UP = 4, SCROLL_WHEEL = 22;
const CLICK_STATE = 1;                     // kCGMouseEventClickState
const SCROLL_AXIS1 = 11, SCROLL_AXIS2 = 12; // kCGScrollWheelEventDeltaAxis1/2 (lines)

function frontApp() {
  const a = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (!a || a.isNil()) return { app: "", bundle: "" };
  return { app: ObjC.unwrap(a.localizedName) || "", bundle: ObjC.unwrap(a.bundleIdentifier) || "" };
}

// The app whose window is on top at (x, y): the window list comes front to back, so the first one containing the
// point is what a click there would land on. Needs no permission for owner names (only window titles need Screen
// Recording). Returns "" if the list can't be read, and the caller treats that as unknown, not as safe.
function appAt(x, y) {
  try {
    const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || [];
    for (const w of list) {
      const b = w.kCGWindowBounds || {};
      if ((w.kCGWindowAlpha ?? 1) <= 0) continue;
      if (x >= b.X && x < b.X + b.Width && y >= b.Y && y < b.Y + b.Height) return String(w.kCGWindowOwnerName || "");
    }
  } catch (e) {}
  return "";
}

// What macOS's accessibility tree says is under (x, y), or focused: its role, subrole (AXSecureTextField means a
// password box) and visible words. Best effort: any app can leave these empty, so an empty answer proves nothing.
function axString(el, attr) {
  try {
    const out = Ref();
    if ($.AXUIElementCopyAttributeValue(el, $(attr), out) !== 0) return "";
    const v = ObjC.castRefToObject(out[0]);
    const s = ObjC.unwrap(v);
    return typeof s === "string" ? s : "";
  } catch (e) { return ""; }
}
function describe(el) {
  if (!el) return null;
  return {
    role: axString(el, "AXRole"),
    subrole: axString(el, "AXSubrole"),
    text: [axString(el, "AXTitle"), axString(el, "AXDescription"), axString(el, "AXHelp")].filter(Boolean).join(" ").slice(0, 160),
  };
}
function elementAt(x, y) {
  try {
    const sys = $.AXUIElementCreateSystemWide();
    const out = Ref();
    if ($.AXUIElementCopyElementAtPosition(sys, x, y, out) !== 0) return null;
    return describe(out[0]);
  } catch (e) { return null; }
}
function focusedElement() {
  try {
    const sys = $.AXUIElementCreateSystemWide();
    const out = Ref();
    if ($.AXUIElementCopyAttributeValue(sys, $("AXFocusedUIElement"), out) !== 0) return null;
    return describe(out[0]);
  } catch (e) { return null; }
}
const isPasswordBox = (el) => !!el && (el.subrole === "AXSecureTextField" || /pass(word|code)/i.test(el.text));

function post(ev) { $.CGEventPost(HID_TAP, ev); }
function pause(ms) { delay(ms / 1000); }
function mouse(type, x, y, button) {
  return $.CGEventCreateMouseEvent($(), type, { x, y }, button);
}

function refuseIn(names, where) {
  const lower = (names || []).map((n) => String(n).toLowerCase());
  const front = frontApp();
  if (front.app && lower.includes(front.app.toLowerCase())) return `BOON doesn't act in ${front.app}`;
  if (where) {
    const under = appAt(where.x, where.y);
    if (under && lower.includes(under.toLowerCase())) return `that spot is on ${under}, which BOON doesn't touch`;
  }
  return "";
}

function click(req) {
  const x = Number(req.x), y = Number(req.y);
  const right = req.button === "right";
  const count = req.count === 2 ? 2 : 1;
  post(mouse(MOUSE_MOVED, x, y, 0));
  pause(60);
  for (let i = 1; i <= count; i++) {
    const down = mouse(right ? RIGHT_DOWN : LEFT_DOWN, x, y, right ? 1 : 0);
    const up = mouse(right ? RIGHT_UP : LEFT_UP, x, y, right ? 1 : 0);
    $.CGEventSetIntegerValueField(down, CLICK_STATE, i);
    $.CGEventSetIntegerValueField(up, CLICK_STATE, i);
    post(down);
    pause(30);
    post(up);
    if (i < count) pause(80);
  }
  return {};
}

function key(req) {
  const code = Number(req.code), flags = Number(req.flags) || 0;
  const down = $.CGEventCreateKeyboardEvent($(), code, true);
  const up = $.CGEventCreateKeyboardEvent($(), code, false);
  $.CGEventSetFlags(down, flags);
  $.CGEventSetFlags(up, flags);
  post(down);
  pause(20);
  post(up);
  return {};
}

// A wheel event is built as a blank event turned into one, since CGEventCreateScrollWheelEvent takes a variable
// number of arguments, which the JavaScript bridge can't call. The pointer is moved there first: macOS scrolls
// whatever is under the pointer, not the focused window.
function scroll(req) {
  const x = Number(req.x), y = Number(req.y);
  post(mouse(MOUSE_MOVED, x, y, 0));
  pause(60);
  const steps = Math.min(20, Math.max(1, Math.abs(Number(req.dy) || Number(req.dx) || 3)));
  const sy = Math.sign(Number(req.dy) || 0), sx = Math.sign(Number(req.dx) || 0);
  for (let i = 0; i < steps; i++) {
    const ev = $.CGEventCreate($());
    $.CGEventSetType(ev, SCROLL_WHEEL);
    $.CGEventSetLocation(ev, { x, y });
    $.CGEventSetIntegerValueField(ev, SCROLL_AXIS1, sy);
    $.CGEventSetIntegerValueField(ev, SCROLL_AXIS2, sx);
    post(ev);
    pause(15);
  }
  return {};
}

function dispatch(req) {
  const trusted = !!$.AXIsProcessTrusted();
  const front = frontApp();
  if (req.cmd === "check") return { trusted, front };
  if (req.cmd === "info") return { trusted, front, under: appAt(Number(req.x), Number(req.y)), element: elementAt(Number(req.x), Number(req.y)), focused: focusedElement() };
  // Without Accessibility permission macOS drops posted events silently, so say so instead of "done".
  if (!trusted) return { trusted, front, refused: "needs_accessibility" };
  const where = req.cmd === "click" || req.cmd === "scroll" ? { x: Number(req.x), y: Number(req.y) } : null;
  const no = refuseIn(req.block, where);
  if (no) return { trusted, front, refused: no };
  if (req.cmd === "click") {
    const el = elementAt(Number(req.x), Number(req.y));
    if (isPasswordBox(el)) return { trusted, front, refused: "that's a password box" };
    // The same risky-words rule the page already applied to the model's own reading of the picture, re-run here on
    // what macOS itself says the thing under the pointer is called.
    if (el && el.text && req.risky && new RegExp(req.risky, "i").test(el.text)) return { trusted, front, refused: `that looks like "${el.text.slice(0, 60)}"` };
    return Object.assign({ trusted, front, element: el }, click(req));
  }
  if (req.cmd === "key") {
    if (req.name === "return" || req.name === "enter") {
      const chat = refuseIn(req.blockReturn, null);
      if (chat) return { trusted, front, refused: `${chat} with Return, since Return sends the message there` };
    }
    // Typing goes in as a paste (Cmd+V) from screen-control.js; a password box never gets one.
    if (req.paste && isPasswordBox(focusedElement())) return { trusted, front, refused: "the box in focus is a password box" };
    // Delete on its own erases a character in a text box, but in a list (Mail, Notes, Photos) it throws away the
    // selected item. Only allowed when macOS says the focus is in something you type into, or can't say at all.
    if (req.textOnly) {
      const f = focusedElement();
      if (f && f.role && !/^AX(TextField|TextArea|ComboBox|WebArea)$/.test(f.role)) return { trusted, front, refused: "Delete there would throw away the selected item, not a letter" };
    }
    return Object.assign({ trusted, front }, key(req));
  }
  if (req.cmd === "scroll") return Object.assign({ trusted, front }, scroll(req));
  throw new Error("no such command: " + req.cmd);
}

function run(argv) {
  let req;
  try { req = JSON.parse(argv[0]); }
  catch (e) { return JSON.stringify({ ok: false, error: "the request wasn't valid JSON" }); }
  try { return JSON.stringify(Object.assign({ ok: true }, dispatch(req))); }
  catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e) }); }
}
