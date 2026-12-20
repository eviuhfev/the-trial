// BOON computer use, the Mac side of one action: run by screen-control.js (inside the desktop icon app) as
//   osascript -l JavaScript screen-input.js '<request JSON>'
// and prints one JSON reply. It posts real mouse/keyboard events through CoreGraphics (CGEventPost), so macOS asks
// for Accessibility permission once, for the app that started it: the desktop icon ("Electron" in System Settings),
// because osascript runs as its child. Nothing here reads the screen's pixels; screen-control.js takes the pictures.
//
// This is the last place that can say no, so every check here runs on what is really on screen right before the
// event is posted, and fails CLOSED: if macOS can't say which app is in front, what is under the pointer, or what
// Return or Space would press, the answer is no.
//
// Requests (x/y are global screen points, the space Electron's screen module uses):
//   {cmd: "check"}                         trust, the front app and its window title
//   {cmd: "info", x, y}                    what is under a point, for the page's safety check; does nothing
//   {cmd: "click", x, y, button, count, expect}
//   {cmd: "key", code, flags, name}        one key or shortcut, with real modifier key presses around it
//   {cmd: "paste", text}                   types text by pasting it, then puts the clipboard back exactly as it was
//   {cmd: "scroll", x, y, dy, dx}
// Every action request also carries the policy from screen-control.js: block (apps never acted in, by name and
// bundle id), blockReturn (apps where Return sends), browsers, risky (the risky-words pattern) and card (card numbers).
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
ObjC.import("ApplicationServices");
ObjC.import("Carbon");

// CoreGraphics numbers, written out instead of read from the bridge so a missing constant can't become undefined.
const HID_TAP = 0;                         // kCGHIDEventTap
const MOUSE_MOVED = 5, LEFT_DOWN = 1, LEFT_UP = 2, RIGHT_DOWN = 3, RIGHT_UP = 4, SCROLL_WHEEL = 22;
const CLICK_STATE = 1;                     // kCGMouseEventClickState
const SCROLL_AXIS1 = 11, SCROLL_AXIS2 = 12; // kCGScrollWheelEventDeltaAxis1/2 (lines)
const MODS = [[0x100000, 55], [0x40000, 59], [0x80000, 58], [0x20000, 56]];   // cmd, ctrl, option, shift: flag, key code
const BUTTONS = /^AX(Button|CheckBox|RadioButton|MenuItem|MenuBarItem|Link|PopUpButton|MenuButton|DisclosureTriangle|Cell|Row)$/;
const TEXT_INPUTS = /^AX(TextField|TextArea|ComboBox|SearchField)$/;
const SEARCHY = /search|address|url|find|filter|look ?up|go to|spotlight|검색|주소/i;

function pause(ms) { delay(ms / 1000); }
function post(ev) { $.CGEventPost(HID_TAP, ev); }
function mouse(type, x, y, button) { return $.CGEventCreateMouseEvent($(), type, { x, y }, button); }
const str = (v) => { try { const s = ObjC.unwrap(v); return typeof s === "string" ? s : ""; } catch (e) { return ""; } };

function frontApp() {
  const a = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (!a || a.isNil()) return { app: "", bundle: "", pid: 0 };
  return { app: str(a.localizedName), bundle: str(a.bundleIdentifier), pid: Number(a.processIdentifier) };
}
function appOfPid(pid) {
  try {
    const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    if (a && !a.isNil()) return { app: str(a.localizedName), bundle: str(a.bundleIdentifier) };
  } catch (e) {}
  return { app: "", bundle: "" };
}

// The app whose window is on top at (x, y), and that window's title: the window list comes front to back, so the
// first one containing the point is what a click there would land on. Titles need Screen Recording, which the icon
// app has (it takes the pictures); owner names need nothing.
function appAt(x, y) {
  try {
    const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || [];
    for (const w of list) {
      const b = w.kCGWindowBounds || {};
      if ((w.kCGWindowAlpha ?? 1) <= 0) continue;
      if (x >= b.X && x < b.X + b.Width && y >= b.Y && y < b.Y + b.Height) {
        const owner = appOfPid(w.kCGWindowOwnerPID);
        return { app: owner.app || String(w.kCGWindowOwnerName || ""), bundle: owner.bundle, title: String(w.kCGWindowName || "") };
      }
    }
  } catch (e) {}
  return { app: "", bundle: "", title: "" };
}

// ----- the accessibility tree: what macOS itself says a thing is -----
function axRef(el, attr) {
  try {
    const out = Ref();
    if ($.AXUIElementCopyAttributeValue(el, $(attr), out) !== 0) return null;
    return out[0] || null;
  } catch (e) { return null; }
}
function axString(el, attr) {
  const v = axRef(el, attr);
  return v ? str(ObjC.castRefToObject(v)) : "";
}
function describe(el) {
  if (!el) return null;
  const words = ["AXTitle", "AXDescription", "AXHelp", "AXPlaceholderValue"].map((a) => axString(el, a));
  return { role: axString(el, "AXRole"), subrole: axString(el, "AXSubrole"), text: words.filter(Boolean).join(" ").slice(0, 200) };
}
// Chrome, and apps built like it (Electron), only build their accessibility tree for web content once asked to.
function wakeAccessibility(pid) {
  try { $.AXUIElementSetAttributeValue($.AXUIElementCreateApplication(pid), $("AXManualAccessibility"), $.NSNumber.numberWithBool(true)); } catch (e) {}
}
function elementAt(x, y) {
  try {
    const out = Ref();
    if ($.AXUIElementCopyElementAtPosition($.AXUIElementCreateSystemWide(), x, y, out) !== 0) return null;
    return describe(out[0]);
  } catch (e) { return null; }
}
function focusedElement() { return describe(axRef($.AXUIElementCreateSystemWide(), "AXFocusedUIElement")); }
// The app that has the keyboard, which isn't always the "front" app: Spotlight, for one, takes the keyboard while
// the app behind it stays in front. Falls back to the front app if macOS won't say.
function keyboardApp(front) {
  try {
    const el = axRef($.AXUIElementCreateSystemWide(), "AXFocusedApplication");
    const pid = Ref();
    if (el && $.AXUIElementGetPid(el, pid) === 0 && Number(pid[0]) > 0) {
      const a = appOfPid(Number(pid[0]));
      if (a.app || a.bundle) return Object.assign(a, { pid: Number(pid[0]) });
    }
  } catch (e) {}
  return front;
}
function frontWindow(pid) {
  const win = axRef($.AXUIElementCreateApplication(pid), "AXFocusedWindow");
  if (!win) return { title: "", defaultButton: null };
  return { title: axString(win, "AXTitle"), defaultButton: describe(axRef(win, "AXDefaultButton")) };
}
// macOS turns on Secure Input whenever a password box has the keyboard, whichever app it's in.
function secureInput() { try { return !!$.IsSecureEventInputEnabled(); } catch (e) { return false; } }
const isPasswordBox = (el) => !!el && (el.subrole === "AXSecureTextField" || /pass(word|code)|비밀번호|암호/i.test(el.text));

// ----- policy -----
function inList(a, policy) {
  policy = policy || {};
  const names = (policy.names || []).map((n) => n.toLowerCase());
  const bundles = policy.bundles || [];
  return !!((a.app && names.includes(a.app.toLowerCase())) || (a.bundle && bundles.some((b) => a.bundle === b || (b.endsWith(".") && a.bundle.indexOf(b) === 0))));
}
const BOON_TAB = "BOON's own tab is in front, so first bring the app to work in to the front (press cmd+tab, or open it)";
// A click or scroll lands on whatever window is under the point; a key or paste goes to the app with the keyboard.
// Either way that app is checked against the block list, and against BOON's own tab (a key or click there acts on
// BOON itself: Cmd+R reloads it and ends the task).
function refuseWhere(req, front, where) {
  if (where) {
    const under = appAt(where.x, where.y);
    if (!under.app && !under.bundle) return "macOS didn't say what's at that spot";
    if (inList(under, req.block)) return `that spot is on ${under.app || under.bundle}, which BOON doesn't touch`;
    if (inList(under, req.browsers) && /\bBOON\b/.test(under.title)) return "that spot is on BOON's own tab";
    return { under, target: under };
  }
  const kb = keyboardApp(front);
  if (!kb.app && !kb.bundle) return "macOS didn't say which app has the keyboard";
  if (inList(kb, req.block)) return `BOON doesn't act in ${kb.app || kb.bundle}`;
  if (!req.allowOnBoon && inList(kb, req.browsers) && kb.pid && /\bBOON\b/.test(frontWindow(kb.pid).title)) return BOON_TAB;
  return { under: null, target: kb };
}
const risky = (req, text) => !!text && !!req.risky && new RegExp(req.risky, "i").test(text);

// What Return or Space would do right now, judged on the focused element. Returns a reason to refuse, or "".
// `front` here is the app with the keyboard.
function keyRisk(req, front) {
  const name = req.name;
  if (name !== "return" && name !== "enter" && name !== "space") return "";
  const f = focusedElement();
  if (!f || !f.role) return `macOS can't say what ${name} would press here`;
  if (BUTTONS.test(f.role)) {
    if (!f.text) return `${name} would press an unlabelled button`;
    if (risky(req, f.text)) return `${name} would press "${f.text.slice(0, 60)}"`;
    return "";
  }
  if (name === "space") return "";   // a space in a box, or scrolling a page
  const browser = inList(front, req.browsers);
  if (inList(front, req.blockReturn)) return "Return sends the message in this app";
  if (TEXT_INPUTS.test(f.role) || f.subrole === "AXSearchField") {
    if (f.subrole === "AXSearchField" || SEARCHY.test(f.text)) return "";
    // On a web page, Return in a box can send a message or submit a form, and nothing says which.
    if (browser) return "Return in this box on a web page could send or submit it";
    if (f.role === "AXTextArea") return "";   // a new line in Notes, TextEdit, Pages...
  } else if (browser) {
    return "Return on this web page could press something BOON can't see";
  }
  // Elsewhere Return presses the window's default button, if it has one.
  const def = frontWindow(front.pid).defaultButton;
  if (def && risky(req, def.text)) return `Return would press "${def.text.slice(0, 60)}"`;
  return "";
}

// ----- events -----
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
}
// Real modifier key presses go down first and up last, the way a hand does it, so shortcuts like Cmd+Tab and
// Cmd+Space work like they do from the keyboard and no modifier is left looking held down.
function key(code, flags) {
  const mods = MODS.filter(([f]) => flags & f);
  let held = 0;
  const keyEvent = (c, down, f) => { const ev = $.CGEventCreateKeyboardEvent($(), c, down); $.CGEventSetFlags(ev, f); post(ev); pause(15); };
  for (const [f, c] of mods) { held |= f; keyEvent(c, true, held); }
  keyEvent(code, true, held);
  keyEvent(code, false, held);
  for (const [f, c] of mods.slice().reverse()) { held &= ~f; keyEvent(c, false, held); }
}
function scroll(req) {
  const x = Number(req.x), y = Number(req.y);
  post(mouse(MOUSE_MOVED, x, y, 0));   // macOS scrolls whatever is under the pointer
  pause(60);
  const steps = Math.min(20, Math.max(1, Math.abs(Number(req.dy) || Number(req.dx) || 3)));
  const sy = Math.sign(Number(req.dy) || 0), sx = Math.sign(Number(req.dx) || 0);
  for (let i = 0; i < steps; i++) {
    // Built from a blank event: CGEventCreateScrollWheelEvent takes a variable number of arguments, which the
    // JavaScript bridge can't call.
    const ev = $.CGEventCreate($());
    $.CGEventSetType(ev, SCROLL_WHEEL);
    $.CGEventSetLocation(ev, { x, y });
    $.CGEventSetIntegerValueField(ev, SCROLL_AXIS1, sy);
    $.CGEventSetIntegerValueField(ev, SCROLL_AXIS2, sx);
    post(ev);
    pause(15);
  }
}
// Typing is a paste: it handles every language and emoji the same and can't press Return by accident (a line break
// in pasted text is just a line break). Every item and type on the clipboard (text, pictures, files, rich text) is
// saved first and put back after, unless the user copied something new in the meantime.
function paste(text) {
  const pb = $.NSPasteboard.generalPasteboard;
  const saved = [];
  const items = pb.pasteboardItems;
  const n = items && !items.isNil() ? Number(items.count) : 0;
  for (let i = 0; i < n; i++) {
    const it = items.objectAtIndex(i), types = it.types, entry = [];
    for (let j = 0; j < Number(types.count); j++) {
      const t = types.objectAtIndex(j), d = it.dataForType(t);
      if (d && !d.isNil()) entry.push([t, d]);
    }
    saved.push(entry);
  }
  pb.clearContents;
  pb.setStringForType($(text), $.NSPasteboardTypeString);
  const ours = Number(pb.changeCount);
  key(9, 0x100000);   // Cmd+V
  pause(600);         // the app reads the clipboard when it handles the paste
  if (Number(pb.changeCount) !== ours) return;
  pb.clearContents;
  if (!saved.length) return;
  const restored = saved.map((entry) => {
    const it = $.NSPasteboardItem.alloc.init;
    for (const [t, d] of entry) it.setDataForType(d, t);
    return it;
  });
  pb.writeObjects($(restored));
}

function dispatch(req) {
  const trusted = !!$.AXIsProcessTrusted();
  const front = frontApp();
  if (front.pid) wakeAccessibility(front.pid);
  const out = (o) => Object.assign({ trusted, front: { app: front.app, bundle: front.bundle } }, o);
  if (req.cmd === "check") return out({ title: front.pid ? frontWindow(front.pid).title : "" });
  if (req.cmd === "info") {
    const x = Number(req.x), y = Number(req.y);
    const under = appAt(x, y);
    return out({ under: { app: under.app, bundle: under.bundle }, element: elementAt(x, y) });
  }
  // Without Accessibility permission macOS drops posted events silently, so say so instead of "done".
  if (!trusted) return out({ refused: "needs_accessibility" });
  const where = req.cmd === "click" || req.cmd === "scroll" ? { x: Number(req.x), y: Number(req.y) } : null;
  const place = refuseWhere(req, front, where);
  if (typeof place === "string") return out({ refused: place });

  if (req.cmd === "click") {
    const el = elementAt(where.x, where.y);
    // The screen may have changed while the vision model was looking at the picture: same app in front, same app
    // under the point, and (when macOS named it) the same thing there, or no click.
    const ex = req.expect || {};
    if (ex.under && ex.under !== place.under.bundle && ex.under !== place.under.app) return out({ refused: "something else is at that spot now; look again" });
    if (ex.text && (!el || el.text !== ex.text)) return out({ refused: "what's at that spot changed since BOON looked; look again" });
    if (isPasswordBox(el)) return out({ refused: "that's a password box" });
    if (el && risky(req, el.text)) return out({ refused: `that looks like "${el.text.slice(0, 60)}"` });
    click(req);
    return out({ element: el });
  }
  if (req.cmd === "key") {
    const why = keyRisk(req, place.target);
    if (why) return out({ refused: why });
    // Delete on its own erases a letter in a box, but in a list (Mail, Notes, Photos, Finder) it throws away the
    // selected item. Only pressed when macOS says the keyboard is in something you type into.
    if (req.textOnly) {
      const f = focusedElement();
      if (!f || !(TEXT_INPUTS.test(f.role) || f.subrole === "AXSearchField")) return out({ refused: "Delete there could throw away the selected item, not a letter" });
    }
    if (req.name === "v" && req.flags === 0x100000) {
      // Cmd+V on its own pastes whatever the user last copied: same checks as typing.
      if (secureInput() || isPasswordBox(focusedElement())) return out({ refused: "the box in focus is a password box" });
      const clip = str($.NSPasteboard.generalPasteboard.stringForType($.NSPasteboardTypeString));
      if (req.card && new RegExp(req.card).test(clip)) return out({ refused: "the clipboard holds what looks like a card number" });
    }
    key(Number(req.code), Number(req.flags) || 0);
    return out({});
  }
  if (req.cmd === "paste") {
    if (secureInput() || isPasswordBox(focusedElement())) return out({ refused: "the box in focus is a password box" });
    paste(String(req.text || ""));
    return out({});
  }
  if (req.cmd === "scroll") { scroll(req); return out({}); }
  throw new Error("no such command: " + req.cmd);
}

function run(argv) {
  let req;
  try { req = JSON.parse(argv[0]); }
  catch (e) { return JSON.stringify({ ok: false, error: "the request wasn't valid JSON" }); }
  try { return JSON.stringify(Object.assign({ ok: true }, dispatch(req))); }
  catch (e) { return JSON.stringify({ ok: false, error: String((e && e.message) || e) }); }
}
