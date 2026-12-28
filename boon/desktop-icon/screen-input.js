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
//   {cmd: "find", names}                   where things with one of these names are in the front window; does nothing
//   {cmd: "click", x, y, button, count, expect}
//   {cmd: "key", code, flags, name}        one key or shortcut, with real modifier key presses around it
//   {cmd: "paste", text}                   types text by pasting it (and puts the clipboard back, where macOS lets it)
//   {cmd: "scroll", x, y, dy, dx}
//   {cmd: "rest", pids}                    turns the browsers' screen-reader mode back off when a task ends
// Every action request also carries the policy from screen-control.js: block (apps never acted in, by name and
// bundle id), blockReturn (apps where Return sends), browsers, risky (the risky-words pattern), card (card numbers)
// and boonTitle (BOON's tab title right now, to recognise its own tab).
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
// Containers: a window's, page's or group's name is the name of everything in it, not of the spot clicked, so it
// doesn't count ("Checkout" as a page title says nothing about the button under the pointer).
const CONTAINERS = /^AX(Window|Sheet|Drawer|Popover|Application|WebArea|ScrollArea|SplitGroup|LayoutArea|Group|Unknown)$/;
// A button-like parent whose name an icon or a line of text inside it takes. Not a cell or row: those hold several
// controls (a row's trash icon isn't the row).
const PRESS_PARENTS = /^AX(Button|CheckBox|RadioButton|MenuItem|MenuBarItem|Link|PopUpButton|MenuButton|DisclosureTriangle)$/;
// A menu item under one of these runs a workflow, a shortcut or a script.
const RUNS_THINGS = /^(services|quick actions|서비스|빠른\s*동작)$/i;
const TEXT_INPUTS = /^AX(TextField|TextArea|ComboBox|SearchField)$/;
// Boxes where Return only searches or goes to an address: a browser's address bar, a search box, a find bar.
// Narrow on purpose: "Email address" or "Shipping address" boxes are part of a form Return would submit.
const SEARCH_BOX = /\bsearch\b|address and search|address bar|smart search|^find\b|find in page|검색|주소창/i;
// Where Return or Space does nothing worse than move, open a line, or scroll (anything else is refused).
const RETURN_OK = /^AX(List|Outline|Table|Group|ScrollArea|Window|Application|Browser|Column|LayoutArea|SplitGroup|TabGroup|Image|StaticText)$/;
const SPACE_OK = /^AX(WebArea|ScrollArea|Group|List|Outline|Table|Window|Application|LayoutArea|Browser)$/;
const MODIFIERS = 0x100000 | 0x40000 | 0x80000;   // cmd, ctrl, option
const FINDER = "com.apple.finder", DOCK = "com.apple.dock";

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

// The windows on screen, front to back. Titles need Screen Recording, which the icon app has (it takes the
// pictures); owner names need nothing.
function windows() {
  try { return ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || []; } catch (e) { return []; }
}
const within = (w, x, y) => { const b = w.kCGWindowBounds || {}; return x >= b.X && x < b.X + b.Width && y >= b.Y && y < b.Y + b.Height; };
// By the window list: the first window containing the point. Only a fallback for when the accessibility hit test
// (hit, below) can't say, because the Dock and Notification Center keep see-through windows over the whole screen.
function appAtList(x, y) {
  for (const w of windows()) {
    if ((w.kCGWindowAlpha ?? 1) <= 0 || !within(w, x, y)) continue;
    const owner = appOfPid(w.kCGWindowOwnerPID);
    // The Dock's and Notification Center's see-through windows over the whole screen.
    if ((owner.bundle === DOCK && Number(w.kCGWindowLayer) === 20) || (owner.bundle === "com.apple.notificationcenterui" && Number(w.kCGWindowLayer) === 21)) continue;
    return { app: owner.app || String(w.kCGWindowOwnerName || ""), bundle: owner.bundle, title: String(w.kCGWindowName || ""), pid: Number(w.kCGWindowOwnerPID) || 0 };
  }
  return { app: "", bundle: "", title: "", pid: 0 };
}
// A pop-up menu (right-click menu, a menu bar menu, a pop-up button's list) is open in this app: Return or Space
// would pick whatever is highlighted in it, which BOON can't check, so it clicks the item instead.
function menuOpen(pid) {
  return windows().some((w) => Number(w.kCGWindowLayer) === 101 && Number(w.kCGWindowOwnerPID) === pid);
}

// ----- the accessibility tree: what macOS itself says a thing is -----
// The value comes back through a CFTypeRef* out-parameter as a bare Ref, which the bridge refuses when it's passed
// back in as an element ("Ref has incompatible type"): found live, it had silently emptied every window title, parent
// and child read. So it's cast to an object here, once, and callers use it as it is.
let AXERR = 0;   // the last read's error code (or "throw"), for the diagnostics
function axRef(el, attr) {
  try {
    const out = Ref();
    AXERR = $.AXUIElementCopyAttributeValue(el, $(attr), out);
    if (AXERR !== 0 || !out[0]) return null;
    return ObjC.castRefToObject(out[0]);
  } catch (e) { AXERR = "throw"; return null; }
}
function axString(el, attr) {
  const v = axRef(el, attr);
  return v ? str(v) : "";
}
function words(el) {
  const role = axString(el, "AXRole");
  if (CONTAINERS.test(role)) return { role, subrole: axString(el, "AXSubrole"), own: "" };
  const list = ["AXTitle", "AXDescription", "AXHelp", "AXPlaceholderValue"].map((a) => axString(el, a));
  if (role === "AXStaticText") list.unshift(axString(el, "AXValue"));   // a line of text's words are its value
  return { role, subrole: axString(el, "AXSubrole"), own: [...new Set(list.filter(Boolean))].join(" ").slice(0, 200) };
}
// The menus a menu item sits in, innermost first: ["Terminal", "Open With"] for File > Open With > Terminal.
function menuTrail(el) {
  const trail = [];
  for (let p = el, i = 0; p && i < 8; i++, p = axRef(p, "AXParent")) {
    const w = words(p);
    if (/^AXMenu(Item|BarItem)$/.test(w.role) && w.own) trail.push(w.own);
  }
  return trail;
}
// What macOS says a thing is. An icon or a line of text inside a button is pressed with the button, so the
// button's name (up to three levels up) counts as part of the name: a paper-plane icon inside "Send" is "Send".
function describe(el) {
  if (!el) return null;
  const d = words(el);
  const names = d.own ? [d.own] : [];
  let inside = "";
  if (!BUTTONS.test(d.role)) {
    let p = el;
    for (let i = 0; i < 3; i++) {
      p = axRef(p, "AXParent");
      if (!p) break;
      const w = words(p);
      if (/^AX(Cell|Row)$/.test(w.role)) break;
      if (PRESS_PARENTS.test(w.role)) { inside = w.role; if (w.own && !names.includes(w.own)) names.push(w.own); break; }
    }
  }
  return { role: d.role, subrole: d.subrole, inside, text: names.join(" · ").slice(0, 240) };
}
// "System Settings…" in a menu is System Settings.
const bare = (name) => String(name || "").replace(/\s*(?:\.\.\.|…)$/, "").trim();
const isTextInput = (el) => !!el && (TEXT_INPUTS.test(el.role) || el.subrole === "AXSearchField");
// Apps built on Electron only build their accessibility tree once asked to (AXManualAccessibility); Chrome and other
// browsers only for web content once a screen reader is said to be on (AXEnhancedUserInterface). Without this macOS
// has no names for buttons on web pages, and BOON refuses to click what macOS can't name. The browser keeps it on
// until BOON's task ends: screen-control.js turns it back off then ("rest"), for the browsers BOON turned it on in.
// Returns true when it was just turned on (the caller looks again: Chrome builds its tree after about 2 seconds).
const WOKE = [];
function wake(app, req) {
  if (!app || !app.pid) return false;
  try {
    const appEl = $.AXUIElementCreateApplication(app.pid);
    $.AXUIElementSetAttributeValue(appEl, $("AXManualAccessibility"), $.NSNumber.numberWithBool(true));
    if (inList(app, req.browsers)) {
      const cur = axRef(appEl, "AXEnhancedUserInterface");
      if (!(cur && ObjC.unwrap(cur) === true)) {
        $.AXUIElementSetAttributeValue(appEl, $("AXEnhancedUserInterface"), $.NSNumber.numberWithBool(true));
        WOKE.push(app.pid);
        pause(2500);
        return true;
      }
    }
  } catch (e) {}
  return false;
}
function rawAt(x, y) {
  try {
    const out = Ref();
    if ($.AXUIElementCopyElementAtPosition($.AXUIElementCreateSystemWide(), x, y, out) !== 0) return null;
    return out[0] || null;
  } catch (e) { return null; }
}
function pidOf(raw) {
  try { const p = Ref(); if (raw && $.AXUIElementGetPid(raw, p) === 0 && Number(p[0]) > 0) return Number(p[0]); } catch (e) {}
  return 0;
}
// What a click at (x, y) lands on: macOS's own accessibility hit test says whose element is there (the window list
// can't: see appAtList), and the window it sits in gives the title (BOON's tab is told apart by it).
function hit(x, y, req) {
  let raw = rawAt(x, y);
  const pid = pidOf(raw);
  if (!pid) return { under: appAtList(x, y), raw: null };
  const under = Object.assign(appOfPid(pid), { pid });
  if (wake(under, req)) {
    // The browser builds its tree a little after the mode goes on: look again for up to 3 more seconds.
    for (let i = 0; i < 6; i++) {
      raw = rawAt(x, y) || raw;
      const r = words(raw).role;
      if (r && !CONTAINERS.test(r)) break;
      pause(500);
    }
  }
  let title = axString(axRef(raw, "AXWindow"), "AXTitle");
  if (!title) { const w = windows().find((v) => Number(v.kCGWindowOwnerPID) === pid && within(v, x, y) && v.kCGWindowName); title = w ? String(w.kCGWindowName) : ""; }
  under.title = title;
  return { under, raw };
}
function focusedElement() { return describe(axRef($.AXUIElementCreateSystemWide(), "AXFocusedUIElement")); }

// ----- finding things by the name macOS gives them -----
// Most Mac apps name every button ("7", "Multiply", "New Note"), so a target can often be found without the vision
// model: much faster (no model swap on a 16 GB Mac) and exact. The page still checks what's at the spot before
// clicking, and falls back to the vision model when nothing, or more than one thing, has the name.
// Positions and sizes come from the AXValue's own description ("x:640.0 y:416.0", "w:60.0 h:40.0"), which avoids
// passing C structs through the JavaScript bridge.
function desc(v) { try { return v ? str(v.description) : ""; } catch (e) { return ""; } }
function frameOf(el) {
  const p = /x:\s*(-?[\d.]+)\s+y:\s*(-?[\d.]+)/.exec(desc(axRef(el, "AXPosition")));
  const z = /w:\s*([\d.]+)\s+h:\s*([\d.]+)/.exec(desc(axRef(el, "AXSize")));
  if (!p || !z) return null;
  const f = { x: Number(p[1]), y: Number(p[2]), w: Number(z[1]), h: Number(z[2]) };
  return [f.x, f.y, f.w, f.h].every(Number.isFinite) && f.w > 0 && f.h > 0 ? f : null;
}
let CUT = false;   // a list was longer than BOON reads, so a search through it may have missed something
function children(el, attr = "AXChildren") {
  let v = null;
  try {
    const ref = Ref(), err = $.AXUIElementCopyAttributeValue(el, $(attr), ref);
    // No children (-25205 unsupported, -25212 no value) is a leaf; any other error (a timeout) means unknown.
    if (err !== 0) { if (err !== -25205 && err !== -25212) CUT = true; return []; }
    v = ref[0];
  } catch (e) { CUT = true; return []; }
  if (!v) return [];
  try {
    const a = ObjC.castRefToObject(v), count = Number(a.count), n = Math.min(500, count), out = [];
    if (count > n) CUT = true;
    for (let i = 0; i < n; i++) out.push(a.objectAtIndex(i));
    return out;
  } catch (e) { return []; }
}
// An app that's slow to answer (a browser just woken) makes each question wait; cap it so a walk ends in time.
// On the system-wide element the cap covers every element, not just the one it's set on.
function quick() { try { $.AXUIElementSetMessagingTimeout($.AXUIElementCreateSystemWide(), 1.0); } catch (e) {} }
const plainName = (t) => bare(t).toLowerCase().replace(/\s+/g, " ").trim();
// complete is false when the walk stopped early (too many things, too slow, a list cut short): then "only one
// thing has that name" can't be trusted, and BOON looks with the vision model instead.
function find(req, app) {
  // Calculator's own names for its keys ("multiply" for ×) only count in Calculator, where they can't mean anything else.
  const want = (req.names || []).concat(app.bundle === "com.apple.calculator" ? req.aliases || [] : []).map(plainName).filter(Boolean);
  quick();
  const win = want.length ? appWindow(app.pid) : null;
  if (!win) return { found: [], complete: false };
  const found = [], queue = [win], started = Date.now();
  CUT = false;
  for (let seen = 0; queue.length && seen < 3000 && Date.now() - started < 4000; seen++) {
    const el = queue.shift();
    const role = axString(el, "AXRole");
    if (BUTTONS.test(role) || TEXT_INPUTS.test(role) || role === "AXStaticText") {
      const parts = ["AXTitle", "AXDescription", "AXPlaceholderValue"].concat(role === "AXStaticText" ? ["AXValue"] : []).map((a) => axString(el, a)).filter(Boolean);
      const hit = parts.find((t) => want.includes(plainName(t)));
      if (hit) {
        const f = frameOf(el);
        const x = f && Math.round(f.x + f.w / 2), y = f && Math.round(f.y + f.h / 2);
        if (f && !found.some((o) => o.x === x && o.y === y && o.role === role)) found.push({ role, name: hit, x, y, pressable: BUTTONS.test(role) });
        if (found.length >= 10) return { found, complete: false };
      }
    }
    for (const c of children(el)) queue.push(c);
  }
  return { found, complete: !queue.length && !CUT };
}
// The words on the front window (its lines of text, not what's typed in boxes), so BOON can check a result, such
// as Calculator's display, without a picture and the vision model.
function readWindow(app) {
  quick();
  const win = appWindow(app.pid);
  if (!win) return [];
  const texts = [], queue = [win], started = Date.now();
  let total = 0;
  for (let seen = 0; queue.length && seen < 2000 && Date.now() - started < 3000; seen++) {
    const el = queue.shift();
    const role = axString(el, "AXRole");
    if (role === "AXSecureTextField" || (role === "AXTextField" && axString(el, "AXSubrole") === "AXSecureTextField")) continue;
    if (role === "AXStaticText") {
      const v = bare(axString(el, "AXValue")).replace(/\s+/g, " ").slice(0, 120);
      if (v && !texts.includes(v)) { texts.push(v); total += v.length; if (texts.length >= 40 || total > 1500) break; }
    }
    for (const c of children(el)) queue.push(c);
  }
  return texts;
}
// What's on the front window, by macOS's own names: its lines of text, and the buttons and boxes a person could use
// (a box's typed text too, never a password box's). Lets BOON look at an app without a picture and the vision model,
// which on a 16 GB Mac means swapping models: over a minute a look.
function outline(app) {
  quick();
  const win = appWindow(app.pid);
  if (!win) return { title: "", texts: [], items: [], complete: false };
  const texts = [], items = [], queue = [win], started = Date.now();
  let total = 0;
  CUT = false;
  for (let seen = 0; queue.length && seen < 3000 && Date.now() - started < 4000 && total < 3000; seen++) {
    const el = queue.shift();
    const role = axString(el, "AXRole");
    if (role === "AXSecureTextField" || (role === "AXTextField" && axString(el, "AXSubrole") === "AXSecureTextField")) continue;
    if (role === "AXStaticText") {
      const v = bare(axString(el, "AXValue")).replace(/\s+/g, " ").slice(0, 120);
      if (v && !texts.includes(v) && texts.length < 40) { texts.push(v); total += v.length; }
    } else if (BUTTONS.test(role) || TEXT_INPUTS.test(role)) {
      const name = ["AXTitle", "AXDescription", "AXPlaceholderValue"].map((a) => bare(axString(el, a))).find(Boolean) || "";
      const value = TEXT_INPUTS.test(role) ? bare(axString(el, "AXValue")).replace(/\s+/g, " ").slice(0, 80) : "";
      if ((name || value) && items.length < 60 && !items.some((i) => i.name === name && i.role === role && i.value === value)) {
        items.push({ role: role.replace(/^AX/, ""), name: name.replace(/\s+/g, " ").slice(0, 60), value });
        total += name.length + value.length;
      }
    }
    for (const c of children(el)) queue.push(c);
  }
  return { title: axString(win, "AXTitle").slice(0, 120), texts, items, complete: !queue.length && !CUT };
}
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
// An app's window as macOS's accessibility sees it. Seen live: on the app's own element (AXUIElementCreateApplication)
// AXFocusedWindow and AXMainWindow came back empty for Calculator, while hit tests in the same window worked. So it
// also tries the app's window list, the system's focused app, and a hit test in the middle of the app's on-screen
// window. What failed is kept in AXDIAG and reported, so the next run on the Mac shows why.
const AXDIAG = {};

function upTo(el, role) {
  for (let p = el, i = 0; p && i < 40; i++, p = axRef(p, "AXParent")) if (axString(p, "AXRole") === role) return p;
  return null;
}
function appWindow(pid) {
  quick();
  const tries = [];
  let appEl = null;
  try { appEl = $.AXUIElementCreateApplication(pid); } catch (e) { tries.push("create:throw"); }
  if (appEl) {
    for (const attr of ["AXFocusedWindow", "AXMainWindow"]) {
      const w = axRef(appEl, attr);
      if (w) return w;
      tries.push(`${attr}:${AXERR}`);
    }
    const ws = children(appEl, "AXWindows");
    if (ws.length) return ws[0];
    tries.push("AXWindows:none");
  }
  const fa = axRef($.AXUIElementCreateSystemWide(), "AXFocusedApplication");
  if (fa && pidOf(fa) === pid) {
    const w = axRef(fa, "AXFocusedWindow") || axRef(fa, "AXMainWindow");
    if (w) return w;
    tries.push(`focusedApp:${AXERR}`);
  } else tries.push(`focusedApp:${fa ? "pid " + pidOf(fa) : "none"}`);
  const lw = windows().find((v) => Number(v.kCGWindowOwnerPID) === pid && Number(v.kCGWindowLayer) === 0 && Number((v.kCGWindowBounds || {}).Width) > 40);
  if (lw) {
    const b = lw.kCGWindowBounds, raw = rawAt(b.X + b.Width / 2, b.Y + b.Height / 2);
    if (raw && pidOf(raw) === pid) {
      const w = axRef(raw, "AXWindow");
      if (w) return w;
      tries.push(`AXWindow:${AXERR}`);
      const up = upTo(raw, "AXWindow");
      if (up) return up;
      // A SwiftUI app (Calculator) can give no window element at all: then the highest thing under the app, which
      // holds the whole window's contents, is where the search starts.
      let top = raw;
      for (let i = 0; i < 40; i++) {
        const up = axRef(top, "AXParent");
        if (!up || axString(up, "AXRole") === "AXApplication") break;
        top = up;
      }
      AXDIAG.window = tries.concat([`root:${axString(top, "AXRole") || "?"}`]).join(" ");
      return top;
    }
    tries.push(`hit:${raw ? "pid " + pidOf(raw) : "none"}`);
  } else tries.push("list:no window");
  AXDIAG.window = tries.join(" ");
  return null;
}
// A browser whose front tab macOS can't name could be showing BOON itself: treated as BOON's tab.
const onBoonTab = (app, req) => inList(app, req.browsers) && (() => { const t = frontWindow(app.pid).title; return !t || isBoonWindow(t, req); })();

function frontWindow(pid) {
  const win = appWindow(pid);
  if (!win) return { title: "", defaultButton: null };
  return { title: axString(win, "AXTitle"), defaultButton: describe(axRef(win, "AXDefaultButton")) };
}
// macOS turns on Secure Input whenever a password box has the keyboard, whichever app it's in.
function secureInput() { try { return !!$.IsSecureEventInputEnabled(); } catch (e) { return false; } }
const isPasswordBox = (el) => !!el && (el.subrole === "AXSecureTextField" || /pass(word|code)|비밀번호|암호/i.test(el.text));
// macOS 15.4 and later can ask the user whenever an app reads what another app copied. BOON reads the clipboard (to
// put it back after typing, or to check it before Cmd+V) only where the user has set it to always allowed, so no
// such prompt ever comes from BOON.
function canReadClipboard(pb) {
  try { return Number(pb.accessBehavior) === 2; } catch (e) { return false; }   // NSPasteboardAccessBehaviorAlwaysAllow
}

// ----- policy -----
function inList(a, policy) {
  policy = policy || {};
  const names = (policy.names || []).map((n) => n.toLowerCase());
  const bundles = policy.bundles || [];
  const app = bare(a.app).toLowerCase();
  return !!((app && names.includes(app)) || (a.bundle && (bundles.some((b) => a.bundle === b || (b.endsWith(".") && a.bundle.indexOf(b) === 0)) ||
    (policy.patterns || []).some((p) => new RegExp(p).test(a.bundle)))));
}
const BOON_TAB = "BOON's own tab is in front: for a website press cmd+t first, for an app open it";
// BOON's tab: its title says BOON, except while a focus timer (🎯) or a reminder (⏰) is showing in it, or as the
// page says its title is right now (digits left out, since a timer ticks).
const plain = (s) => String(s || "").replace(/[\d\s:·.,-]+/g, "").toLowerCase();
function isBoonWindow(title, req) {
  if (/\bBOON\b/.test(title) || /^\s*(?:🎯|⏰)/.test(title)) return true;
  const mine = plain(req.boonTitle);
  return mine.length >= 4 && plain(title).indexOf(mine) !== -1;
}
// A click or scroll lands on whatever window is under the point; a key or paste goes to the app with the keyboard.
// Either way that app is checked against the block list, and against BOON's own tab (a key or click there acts on
// BOON itself: Cmd+R reloads it and ends the task).
function refuseWhere(req, front, where) {
  if (where) {
    // Asked two ways: whose element macOS's hit test finds there, and whose window the window list has there. Each
    // can be wrong alone (a System Settings pane or a Safari page is drawn by a helper process; the Dock keeps a
    // see-through window over the desktop), so both must pass.
    const { under: ax, raw } = hit(where.x, where.y, req);
    const list = appAtList(where.x, where.y);
    const both = [ax, list].filter((a) => a.app || a.bundle);
    if (!both.length) return "macOS didn't say what's at that spot";
    if (req.selfPid && ax.pid === req.selfPid) return "that spot is under BOON's floating icon";
    for (const a of both) if (inList(a, req.block)) return `that spot is on ${a.app || a.bundle}, which BOON doesn't touch`;
    const browser = both.find((a) => inList(a, req.browsers));
    if (browser) {
      // A full-screen browser's tab strip has no title of its own: then go by the browser's front window.
      const title = ax.title || list.title || (browser.pid ? frontWindow(browser.pid).title : "");
      if (!title) return "macOS didn't say which tab that is, so it could be BOON's own";
      if (isBoonWindow(title, req)) return "that spot is on BOON's own tab";
    }
    const under = ax.app || ax.bundle ? ax : list;
    return { under, target: under, raw, apps: both };
  }
  const kb = keyboardApp(front);
  if (!kb.app && !kb.bundle) return "macOS didn't say which app has the keyboard";
  if (inList(kb, req.block)) return `BOON doesn't act in ${kb.app || kb.bundle}`;
  if (!req.allowOnBoon && kb.pid && onBoonTab(kb, req)) return BOON_TAB;
  wake(kb, req);
  return { under: null, target: kb };
}
const risky = (req, text) => !!text && !!req.risky && new RegExp(req.risky, "i").test(text);

// What Return or Space would do right now, judged on the focused element. Returns a reason to refuse, or "".
// `kb` here is the app with the keyboard. Only roles known to be harmless pass; anything else is refused.
function keyRisk(req, kb) {
  const name = req.name;
  if (name !== "return" && name !== "enter" && name !== "space") return "";
  if (Number(req.flags) & MODIFIERS) return "";   // a shortcut, from screen-control's allow-list
  const enter = name !== "space";
  const browser = inList(kb, req.browsers);
  if (enter && inList(kb, req.blockReturn)) return "Return sends the message in this app";
  if (kb.pid && !browser && menuOpen(kb.pid)) return `a menu is open, so ${name} would pick from it; click the menu item instead`;
  const f = focusedElement();
  if (!f || !f.role) return `macOS can't say what ${name} would press here`;
  const box = isTextInput(f);
  if (!box && (BUTTONS.test(f.role) || f.inside)) {
    if (!f.text) return `${name} would press an unlabelled button`;
    if (risky(req, f.text)) return `${name} would press "${f.text.slice(0, 60)}"`;
    // In Mac apps Return presses the window's default button, even while another button has the focus.
    return enter && !browser ? defaultButtonRisk(kb) : "";
  }
  if (!enter) return box || SPACE_OK.test(f.role) ? "" : `space there (${f.role}) could press something BOON can't check`;
  if (box) {
    if (f.subrole === "AXSearchField" || SEARCH_BOX.test(f.text)) return "";
    // On a web page, Return in a box can send a message or submit a form, and nothing says which.
    if (browser) return "Return in this box on a web page could send or submit it";
    if (f.role === "AXTextArea") return "";   // a new line in Notes, TextEdit, Pages...
  } else if (browser) {
    return "Return on this web page could press something BOON can't see";
  } else if (!RETURN_OK.test(f.role)) {
    return `Return there (${f.role}) could press something BOON can't check`;
  }
  return defaultButtonRisk(kb);
}
// Elsewhere Return presses the window's default button, if it has one.
function defaultButtonRisk(kb) {
  const def = frontWindow(kb.pid).defaultButton;
  if (def && !def.text) return "Return would press the window's unlabelled default button";
  if (def && risky(REQ, def.text)) return `Return would press "${def.text.slice(0, 60)}"`;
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
    $.CGEventSetIntegerValueField(ev, SCROLL_AXIS1, sy * 3);   // 3 lines a step, like a mouse wheel notch
    $.CGEventSetIntegerValueField(ev, SCROLL_AXIS2, sx * 3);
    post(ev);
    pause(15);
  }
}
// Typing is a paste: it handles every language and emoji the same and can't press Return by accident (a line break
// in pasted text is just a line break). Where macOS lets BOON read the clipboard without asking, every item and type
// on it (text, pictures, files, rich text) is saved first and put back after, unless the user copied something new
// in the meantime; otherwise the typed text stays on the clipboard. Returns whether it was put back.
function paste(text) {
  const pb = $.NSPasteboard.generalPasteboard;
  const keep = canReadClipboard(pb);
  const saved = [];
  const items = keep ? pb.pasteboardItems : null;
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
  if (!keep || Number(pb.changeCount) !== ours) return false;
  pb.clearContents;
  if (!saved.length) return true;
  const restored = saved.map((entry) => {
    const it = $.NSPasteboardItem.alloc.init;
    for (const [t, d] of entry) it.setDataForType(d, t);
    return it;
  });
  pb.writeObjects($(restored));
  return true;
}

let REQ = {};
function dispatch(req) {
  REQ = req;
  const trusted = !!$.AXIsProcessTrusted();
  const front = frontApp();
  const out = (o) => Object.assign({ trusted, front: { app: front.app, bundle: front.bundle }, woke: WOKE }, Object.keys(AXDIAG).length ? { diag: AXDIAG } : {}, o);
  if (req.cmd === "check") {
    const pb = $.NSPasteboard.generalPasteboard;
    let access = null;
    try { access = pb.accessBehavior === undefined ? null : Number(pb.accessBehavior); } catch (e) {}
    return out({ title: front.pid ? frontWindow(front.pid).title : "", menus: windows().filter((w) => Number(w.kCGWindowLayer) === 101).length, clipboardAccess: access });
  }
  if (req.cmd === "info") {
    const { under, raw } = hit(Number(req.x), Number(req.y), req);
    return out({ under: { app: under.app, bundle: under.bundle }, element: describe(raw) });
  }
  // The task is over: browsers BOON turned the screen-reader mode on in go back to how they were.
  if (req.cmd === "rest") {
    for (const pid of req.pids || []) {
      try { $.AXUIElementSetAttributeValue($.AXUIElementCreateApplication(Number(pid)), $("AXEnhancedUserInterface"), $.NSNumber.numberWithBool(false)); } catch (e) {}
    }
    return out({});
  }
  // Without Accessibility permission macOS drops posted events silently, so say so instead of "done".
  if (!trusted) return out({ refused: "needs_accessibility" });
  if (req.cmd === "find") {
    // Only in the app in front, and never in one BOON stays out of or on BOON's own tab.
    if (!front.pid || inList(front, req.block)) return out({ found: [], skipped: front.pid ? "blocked app" : "no front app" });
    wake(front, req);
    if (onBoonTab(front, req)) return out({ found: [], skipped: "BOON's tab (or a tab macOS can't name)" });
    return out(find(req, front));
  }
  // The app BOON just opened: its window has to be on this screen, or a click meant for it lands on whatever is
  // showing (a minimised Calculator leaves Chrome under every spot). Un-minimises and raises it if it can.
  if (req.cmd === "show") {
    let pid = 0, running = null;
    const look = () => { try { const list = $.NSRunningApplication.runningApplicationsWithBundleIdentifier($(String(req.bundle || ""))); if (Number(list.count)) { running = list.objectAtIndex(0); pid = Number(running.processIdentifier); } } catch (e) {} };
    // A big app opening cold (Word, Photoshop) can take a while: wait while it's still launching, up to ~8 s in all.
    const started = Date.now();
    for (look(); !pid && Date.now() - started < 8000; look()) pause(400);
    if (!pid) return out({ onscreen: false, gone: true });
    const launched = () => { try { return running.finishedLaunching !== false; } catch (e) { return true; } };
    const shown = () => windows().some((w) => Number(w.kCGWindowOwnerPID) === pid && Number(w.kCGWindowLayer) === 0 && (w.kCGWindowAlpha ?? 1) > 0 && Number((w.kCGWindowBounds || {}).Width) > 40);
    while (!shown() && Date.now() - started < 8000 && (Date.now() - started < 1600 || !launched())) pause(400);
    if (!shown() && !launched()) return out({ onscreen: false, starting: true });
    if (!shown()) {
      // Its main window was minimised: bring that one back (only that one) and raise it.
      quick();
      const w = children($.AXUIElementCreateApplication(pid), "AXWindows")[0];
      if (w) {
        try {
          const m = axRef(w, "AXMinimized");
          if (m && ObjC.unwrap(m) === true) $.AXUIElementSetAttributeValue(w, $("AXMinimized"), $.NSNumber.numberWithBool(false));
          $.AXUIElementPerformAction(w, $("AXRaise"));
        } catch (e) {}
      }
      for (let i = 0; i < 4 && !shown(); i++) pause(400);
    }
    return out({ onscreen: shown() });
  }
  if (req.cmd === "outline") {
    if (!front.pid || inList(front, req.block)) return out({ texts: [], items: [], skipped: front.pid ? "blocked app" : "no front app" });
    wake(front, req);
    if (onBoonTab(front, req)) return out({ texts: [], items: [], skipped: "BOON's tab (or a tab macOS can't name)" });
    return out(outline(front));
  }
  if (req.cmd === "read") {
    if (!front.pid || inList(front, req.block)) return out({ texts: [], skipped: front.pid ? "blocked app" : "no front app" });
    wake(front, req);
    if (onBoonTab(front, req)) return out({ texts: [], skipped: "BOON's tab (or a tab macOS can't name)" });
    return out({ texts: readWindow(front) });
  }
  const where = req.cmd === "click" || req.cmd === "scroll" ? { x: Number(req.x), y: Number(req.y) } : null;
  const place = refuseWhere(req, front, where);
  if (typeof place === "string") return out({ refused: place });

  if (req.cmd === "click") {
    const el = describe(place.raw);
    // The screen may have changed while the vision model was looking at the picture: same app in front, same app
    // under the point, and (when macOS named it) the same thing there, or no click.
    const ex = req.expect || {};
    if (ex.under && ex.under !== place.under.bundle && ex.under !== place.under.app) return out({ refused: "something else is at that spot now; look again" });
    if (ex.text && (!el || el.text !== ex.text)) return out({ refused: "what's at that spot changed since BOON looked; look again" });
    if (!el || !el.role) return out({ refused: "macOS can't say what's at that spot" });
    // Only in the app in front (its menus included), or the Dock: a click meant for an app whose window isn't
    // showing would land on whatever is (another app, another browser tab).
    if (!front.pid) return out({ refused: "macOS didn't say which app is in front" });
    const isFront = (a) => a.pid === front.pid || (!!front.bundle && a.bundle === front.bundle);
    if (place.under.bundle !== DOCK && !place.apps.some(isFront)) {
      return out({ refused: `that spot is on ${place.under.app || place.under.bundle}, not ${front.app || "the app in front"}; bring the right app forward with open first` });
    }
    // A button with only an icon (a paper plane, an arrow) is often Send or Pay; with no name to check, no click.
    if (!el.text && !isTextInput(el)) return out({ refused: "macOS has no name for what's at that spot, so BOON can't check it's safe" });
    if (isPasswordBox(el)) return out({ refused: "that's a password box" });
    if (risky(req, el.text)) return out({ refused: `that looks like "${el.text.slice(0, 60)}"` });
    // Opening a file from Finder (or the desktop) could run a program or script; a Dock icon can open a blocked app.
    if (req.count === 2 && place.under.bundle === FINDER) return out({ refused: "BOON doesn't open files from Finder (one could be a program); tell the user to open it" });
    if (place.under.bundle === DOCK) {
      // From the Dock, only apps (or a minimised window): a folder, file or stack opens files, which could be programs.
      if (el.role !== "AXDockItem" || !/^AX(Application|MinimizedWindow)DockItem$/.test(el.subrole)) return out({ refused: "BOON only opens apps from the Dock, not files or folders" });
      if (inList({ app: el.text.split(" · ")[0], bundle: "" }, req.block)) return out({ refused: `BOON doesn't open ${el.text.slice(0, 40)}` });
    }
    // Quick Look's "Open with Terminal" and the like.
    if (/\bopen\s+(?:with|in)\b/i.test(el.text)) return out({ refused: "BOON doesn't open files in other apps (one could be a program); tell the user to open it" });
    if (/^AXMenu(Item|BarItem)$/.test(el.role)) {
      const trail = menuTrail(place.raw);
      if (trail.some((t) => RUNS_THINGS.test(t))) return out({ refused: "items under Services or Quick Actions run workflows and shortcuts" });
      if (trail.some((t) => inList({ app: t, bundle: "" }, req.block))) return out({ refused: `that would open something in ${trail[0]}` });
      if (place.under.bundle === FINDER && trail.some((t) => /^(open|열기)/i.test(t))) return out({ refused: "BOON doesn't open files from Finder (one could be a program); tell the user to open it" });
    }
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
    if (req.name === "down" && (Number(req.flags) & 0x100000) && place.target.bundle === FINDER) return out({ refused: "BOON doesn't open files from Finder (one could be a program); tell the user to open it" });
    if (req.name === "v" && req.flags === 0x100000) {
      // Cmd+V on its own pastes whatever the user last copied: same checks as typing.
      if (secureInput() || isPasswordBox(focusedElement())) return out({ refused: "the box in focus is a password box" });
      const pb = $.NSPasteboard.generalPasteboard;
      if (!canReadClipboard(pb)) return out({ refused: "BOON can't check what's on the clipboard, so it won't paste it; use type with the text instead" });
      const clip = str(pb.stringForType($.NSPasteboardTypeString));
      if (req.card && new RegExp(req.card).test(clip)) return out({ refused: "the clipboard holds what looks like a card number" });
    }
    key(Number(req.code), Number(req.flags) || 0);
    return out({});
  }
  if (req.cmd === "paste") {
    if (secureInput() || isPasswordBox(focusedElement())) return out({ refused: "the box in focus is a password box" });
    return out({ restored: paste(String(req.text || "")) });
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
