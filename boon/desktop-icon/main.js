// BOON's floating desktop icon: a small always-on-top widget, separate from the browser tab, that sits on screen
// and opens BOON (starting its local server if needed) when clicked. See install.sh for how it's kept running
// across restarts.
const { app, BrowserWindow, ipcMain, Menu, screen, globalShortcut, powerMonitor } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const { spawn, execFile } = require("child_process");
// Computer use: lets BOON's Agent mode see the screen and click/type in apps (see screen-control.js).
const screenControl = require("./screen-control");

// A raw TCP/HTTP health check, not a browser navigation, so 127.0.0.1 (the server's actual bind address) is fine
// here even though every browser-facing URL below must be "localhost" to match BOON's existing data origin.
const HEALTHCHECK_URL = "http://127.0.0.1:6999/";
const BOON_URL = "http://localhost:6999/";
const POSITION_FILE = path.join(app.getPath("userData"), "position.json");
const ICON_SIZE = 84;

// install.sh copies this app out of the Desktop-situated git checkout into ~/Library/Application Support (macOS
// guards Desktop/Documents from processes launchd starts, same reason boon/focus-helper isn't run in place
// either), and drops a boon-dir.txt next to the copy pointing back at the live boon/ folder to serve — so the
// server always serves the current, just-pulled code, never a stale copy. Falls back to running in place
// (boon/desktop-icon/main.js) when there's no such config, e.g. testing straight from the repo.
function resolveBoonDir() {
  try {
    const configured = fs.readFileSync(path.join(__dirname, "boon-dir.txt"), "utf8").trim();
    if (configured) return configured;
  } catch (e) {}
  return path.join(__dirname, "..");
}
const BOON_DIR = resolveBoonDir();
const REPO_ROOT = path.join(BOON_DIR, "..");

function loadPosition() {
  try {
    const saved = JSON.parse(fs.readFileSync(POSITION_FILE, "utf8"));
    if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) return saved;
  } catch (e) {}
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  return { x: width - ICON_SIZE - 40, y: height - ICON_SIZE - 40 };
}
function savePosition(win) {
  try {
    const [x, y] = win.getPosition();
    fs.writeFileSync(POSITION_FILE, JSON.stringify({ x, y }));
  } catch (e) {}
}

function boonIsUp() {
  return new Promise((resolve) => {
    const req = http.get(HEALTHCHECK_URL, (res) => { res.resume(); resolve(true); });
    req.on("error", () => resolve(false));
    req.setTimeout(800, () => { req.destroy(); resolve(false); });
  });
}
function startBoonServer() {
  const server = spawn("python3", ["-m", "http.server", "6999", "--bind", "127.0.0.1", "--directory", BOON_DIR], {
    cwd: REPO_ROOT, detached: true, stdio: "ignore",
  });
  server.unref();
}
function focusOrOpenBoonTab(mode = "") {
  const args = ["-l", "JavaScript", path.join(__dirname, "open-boon.js")];
  if (mode) args.push(mode);
  execFile("osascript", args, (err, stdout, stderr) => {
    if (err) {
      // Most likely cause: jaeyoung hasn't (or hasn't yet) allowed this app to control Google Chrome. Falls back
      // to a plain launch — it can't focus an existing BOON tab without that permission, but it still gets BOON
      // open rather than doing nothing.
      console.error("open-boon.js failed, falling back to a plain open:", err.message, stderr);
      execFile("open", ["-a", "Google Chrome", BOON_URL], () => {});
    }
  });
}
async function openBoon(mode = "") {
  if (!(await boonIsUp())) {
    startBoonServer();
    await new Promise((r) => setTimeout(r, 700));
  }
  focusOrOpenBoonTab(mode);
}

// Two instances would each register their own Option+Space, and whichever lost that registration race
// would silently have a dead shortcut (observed live, 2026-10-03, after a manual restart briefly left two
// running at once) — refuse a second launch outright instead, and just reassert the existing one on screen.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}
app.on("second-instance", () => reassertVisible());

let iconWindow;
// Keeps a saved position usable even if a display was disconnected/resized since it was saved.
function clampToDisplay(win) {
  const [x, y] = win.getPosition();
  const display = screen.getDisplayNearestPoint({ x, y }) || screen.getPrimaryDisplay();
  const { x: dx, y: dy, width, height } = display.workArea;
  const nx = Math.min(Math.max(x, dx), dx + width - ICON_SIZE);
  const ny = Math.min(Math.max(y, dy), dy + height - ICON_SIZE);
  if (nx !== x || ny !== y) win.setPosition(nx, ny);
}
// Re-applies every always-visible flag, not just show() — found live (2026-10-03) that after the Mac slept
// and woke, the window was still "visible" by Electron's own bookkeeping but not actually on screen, which
// also made the Option+Space toggle below useless (it only ever called the plain hide()/show() pair, so
// toggling it just flipped between two states that both looked the same: invisible).
function reassertVisible() {
  if (!iconWindow) return;
  iconWindow.setAlwaysOnTop(true, "screen-saver");
  iconWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  clampToDisplay(iconWindow);
  iconWindow.showInactive();
}
function createIconWindow() {
  const { x, y } = loadPosition();
  iconWindow = new BrowserWindow({
    width: ICON_SIZE, height: ICON_SIZE, x, y,
    frame: false, transparent: true, hasShadow: false,
    alwaysOnTop: true, resizable: false, movable: true,
    skipTaskbar: true, fullscreenable: false,
    // A plain window can't actually float over a full-screen app's own Space no matter how many times
    // setVisibleOnAllWorkspaces is re-asserted — that's an NSPanel-level capability on macOS. Without this,
    // switching full-screen apps/Spaces strands the icon on whichever Space it was last on (found live,
    // 2026-10-12, misread at first as the process dying rather than just being stuck off-screen).
    type: "panel",
    webPreferences: { preload: path.join(__dirname, "preload.js") },
  });
  iconWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  iconWindow.loadFile("icon.html");
  let saveTimer;
  iconWindow.on("moved", () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => savePosition(iconWindow), 300);
  });
}

// Dragging is driven entirely from here via polling screen.getCursorScreenPoint(), not from renderer mousemove
// events — the window is only ~84px, so a fast drag can easily carry the cursor past its edge, after which the
// renderer gets no more mouse events at all (they go to whatever's now under the cursor) and tracking would just
// stall. Polling the cursor's absolute position keeps the window chasing it regardless of which window the OS
// currently thinks is "under" the mouse. The same mechanism decides click vs. drag at release (small total
// movement = click) instead of trusting the renderer to detect its own mouseup, which has the identical
// cursor-left-the-window blind spot — plus a hard timeout so a missed release can never wedge the icon to the
// cursor indefinitely.
let drag = null;
// A fast double (or triple) click is two full click releases in a row — without this, each one independently
// passed the movedPx<4 check and called openBoon() again, which could pop a second browser action while the
// first was still landing (jaeyoung's "double click thing", 2026-10-12). One release's open now covers any
// clicks that land right behind it.
let lastOpenAt = 0;
// A click used to jump straight to BOON every time; now it offers a short menu of what the tap is for instead,
// so BOON knows which. More items can join this list later. "View the screen" and "Focus mode" just open BOON
// for now, same as before, until those are built out.
function showIconMenu() {
  const menu = Menu.buildFromTemplate([
    { label: "Work in this document", click: () => openBoon("work_in_doc") },
    // The picture is taken right now, while the user's own app is still in front, then BOON opens to look at it.
    // If the user said no to BOON using the screen, BOON doesn't open at all.
    { label: "View the screen", click: () => screenControl.takeViewShot().then(() => openBoon("view_screen"), (e) => {
      console.error("View the screen:", e.message);
      if (e.message !== "you chose not to let BOON use the screen") openBoon("view_screen");
    }) },
    { label: "Send to BOON", click: () => openBoon() },
    { label: "Focus mode", click: () => openBoon("focus") },
  ]);
  menu.popup({ window: iconWindow });
}
function endDrag() {
  if (!drag) return;
  clearInterval(drag.interval);
  clearTimeout(drag.timeout);
  const cur = screen.getCursorScreenPoint();
  const movedPx = Math.hypot(cur.x - drag.cursorStart.x, cur.y - drag.cursorStart.y);
  drag = null;
  if (movedPx < 4) {
    const now = Date.now();
    if (now - lastOpenAt < 600) return;
    lastOpenAt = now;
    // While BOON is using the screen (the icon glows orange), a tap stops it instead of opening the menu.
    if (screenControl.isBusy()) return screenControl.stopFromIcon();
    showIconMenu();
  }
}
ipcMain.on("boon-icon-mouse-down", () => {
  if (drag) endDrag();
  const cursorStart = screen.getCursorScreenPoint();
  const windowStart = iconWindow.getPosition();
  const interval = setInterval(() => {
    const cur = screen.getCursorScreenPoint();
    iconWindow.setPosition(Math.round(windowStart[0] + (cur.x - cursorStart.x)), Math.round(windowStart[1] + (cur.y - cursorStart.y)));
  }, 16);
  const timeout = setTimeout(endDrag, 8000);
  drag = { cursorStart, interval, timeout };
});
ipcMain.on("boon-icon-mouse-up", () => endDrag());

app.whenReady().then(() => {
  if (app.dock) app.dock.hide();
  // The icon starts at login (install.sh's LaunchAgent) but the website used to start only on the first click, so after
  // a restart BOON's tab showed nothing until then (jaeyoung hit this, 2026-10-21). Start it up front instead.
  boonIsUp().then((up) => { if (!up) startBoonServer(); });
  // No way to quit or close the icon from its own UI, by design (jaeyoung's call, 2026-10-12, after quitting it
  // by accident): the right-click/two-finger-click menu that used to offer "Quit" is gone entirely (removed from
  // icon.html/preload.js/here), and Electron's default app menu has to go too — it carries Cmd+Q and Cmd+W,
  // which could otherwise still close this app while it's focused. This only drops this app's own menu (not a
  // globalShortcut), so Cmd+Q/W keep working everywhere else, and logout or shutdown still quit it normally.
  Menu.setApplicationMenu(null);
  createIconWindow();
  // While BOON uses the screen the icon must be on screen (glowing, and tappable to stop it), even if Option+Space hid it.
  screenControl.start({ getIconWindow: () => iconWindow, onBusyStart: reassertVisible });
  // Command+Option+B collided with Chrome's own Bookmark Manager shortcut (jaeyoung hit this, 2026-10-04) —
  // moved to Option+Space, the shortcut the roadmap already named for D12's eventual full app.
  const bound = globalShortcut.register("Alt+Space", () => {
    if (iconWindow.isVisible()) iconWindow.hide();
    else reassertVisible();
  });
  if (!bound) console.error("Option+Space could not be registered as a global shortcut (already in use).");
  // A sleep/wake cycle (or a display being connected/disconnected) is what was actually observed to leave the
  // window technically "visible" but not really on screen, with no later user action required to trigger it.
  powerMonitor.on("resume", reassertVisible);
  screen.on("display-metrics-changed", reassertVisible);
});
app.on("will-quit", () => globalShortcut.unregisterAll());
app.on("window-all-closed", () => {});
