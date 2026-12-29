// BOON computer use: lets BOON's Agent mode look at the Mac's screen and click, type, press keys and scroll in
// desktop apps, the way a person at the keyboard would. It lives in the desktop icon app because that is a real,
// always-running Mac app that macOS can grant Screen Recording and Accessibility to ("Electron" in System
// Settings); the Chrome helper (boon/focus-helper) runs as a bare script, which macOS can't give those two safely.
//
// BOON's page (http://localhost:6999) talks to this over http://127.0.0.1:6996. Only that page may: every request
// must carry BOON's Origin and a custom header (so another site's page can't even send one without a CORS check
// this server refuses), and the Host must be this machine (so a DNS-rebinding page can't pose as it). A program
// already running on this Mac as the user could fake those headers, the same trust level BOON's other local pieces
// (the notify port, the Chrome add-on's bridge) already run on; it is noted here rather than hidden.
//
// Safety, on top of the page's own checks (computer-use.js); screen-input.js re-checks right before each event and
// says no whenever macOS can't tell it what is there:
// - Nothing happens in the background: the page asks only while an Agent task the user typed is running, and
//   pictures go only to the vision model on this Mac (never online).
// - The first time ever, a dialog asks the user whether BOON may use the screen at all.
// - From a task's first screen action until it ends, the floating icon is shown and glows orange; tapping it stops
//   the task at once (the page checks in every few seconds, so it stops even between screen actions).
// - It stays out of apps where one wrong move is costly (terminals, code editors, System Settings, password
//   managers, App Store, Claude...), never presses Return or Space onto a risky button, never presses Return in a
//   chat or mail app or a web page's box (both can send), never types into a password box or types a card number,
//   and presses only an allow-list of keys.
const { app, desktopCapturer, screen, systemPreferences, dialog, shell } = require("electron");
const http = require("http");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { execFile } = require("child_process");

const PORT = 6996;
const ORIGINS = new Set(["http://localhost:6999", "http://127.0.0.1:6999"]);
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const CONSENT_FILE = () => path.join(app.getPath("userData"), "computer-use-ok");
// Pictures go to the vision model at a size it doesn't resize: multiples of 56 (measured on the Mac, 2026-12-20:
// 1092x700 came back answered in 1120x728's pixels) and about 1.1M pixels at most. On a 1280x832 screen that's
// 1288x840, which also found the most targets in that test (7 of 9, against 3 of 9 at 1092x700).
const MAX_PIXELS = 1100000, GRID = 56;
// Busy ends this long after the page's last request or check-in, if it never says "done". Generous, because Chrome
// can slow a hidden tab's timers right down (the page checks in from a Worker, which it slows far less).
const IDLE_MS = 120000;

// Apps BOON never clicks, types or presses keys in, by name and by bundle id (names change with the Mac's language;
// a bundle id ending in "." covers every app under it). A wrong move in these can run commands, change security
// settings, reveal passwords, install things, or drive another AI.
const BLOCK = {
  names: ["Terminal", "iTerm2", "iTerm", "Warp", "kitty", "Alacritty", "WezTerm", "Hyper", "Ghostty", "Code", "Visual Studio Code", "Cursor",
    "Xcode", "System Settings", "System Preferences", "Keychain Access", "Passwords", "1Password", "Bitwarden", "LastPass", "Dashlane",
    "Disk Utility", "Activity Monitor", "Script Editor", "Automator", "Shortcuts", "Installer", "Migration Assistant", "Boot Camp Assistant",
    "App Store", "Claude", "ChatGPT", "SecurityAgent", "coreautha", "UserNotificationCenter", "universalAccessAuthWarn", "loginwindow", "ScreenSaverEngine",
    // Spotlight and launchers run whatever their top result is (an app, a script, a shortcut) on Return; BOON opens apps itself.
    "Spotlight", "Raycast", "Alfred", "IDLE", "Python Launcher"],
  bundles: ["com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.", "net.kovidgoyal.kitty", "org.alacritty", "io.alacritty", "com.github.wez.wezterm",
    "co.zeit.hyper", "com.mitchellh.ghostty", "com.microsoft.VSCode", "com.microsoft.VSCodeInsiders", "com.todesktop.", "com.apple.dt.Xcode",
    "com.apple.systempreferences", "com.apple.Settings", "com.apple.keychainaccess", "com.apple.Passwords", "com.1password.", "com.agilebits.",
    "com.bitwarden.", "com.lastpass.", "com.dashlane.", "com.apple.DiskUtility", "com.apple.ActivityMonitor", "com.apple.ScriptEditor2",
    "com.apple.Automator", "com.apple.shortcuts", "com.apple.installer", "com.apple.MigrateAssistant", "com.apple.AppStore",
    "com.anthropic.", "com.openai.", "com.apple.SecurityAgent", "com.apple.LocalAuthentication.", "com.apple.UserNotificationCenter",
    "com.apple.universalAccessAuthWarn", "com.apple.loginwindow", "com.apple.ScreenSaver.Engine",
    "com.apple.Spotlight", "com.raycast.", "com.runningwithcrayons.Alfred", "org.python."],
  // System Settings' panes run as their own helper processes, each with its own bundle id.
  patterns: ["^com\\.apple\\.settings\\.", "^com\\.apple\\.preferences?\\.", "^com\\.apple\\.systempreferences\\.", "^com\\.apple\\..*[Ss]ettings",
    "^com\\.apple\\.SystemProfiler\\.", "Settings\\.extension$"],
};
// Return sends the message in these.
const BLOCK_RETURN = {
  names: ["Messages", "Mail", "Outlook", "Microsoft Outlook", "Spark", "KakaoTalk", "WhatsApp", "Telegram", "Discord", "Slack",
    "Microsoft Teams", "Signal", "Messenger", "LINE", "WeChat", "Instagram", "Zoom", "zoom.us", "FaceTime"],
  bundles: ["com.apple.MobileSMS", "com.apple.mail", "com.microsoft.Outlook", "com.readdle.", "com.kakao.", "net.whatsapp.", "ru.keepcoder.Telegram",
    "org.telegram.", "com.hnc.Discord", "com.tinyspeck.slackmacgap", "com.microsoft.teams", "org.whispersystems.", "com.facebook.",
    "jp.naver.line.", "com.tencent.", "us.zoom.", "com.apple.FaceTime"],
};
// Web browsers: Return in a web page's box can send or submit it, so it's only pressed in search and address boxes.
const BROWSERS = {
  names: ["Google Chrome", "Chrome", "Safari", "Arc", "Firefox", "Microsoft Edge", "Brave Browser", "Opera", "Vivaldi", "Chromium",
    "Google Chrome for Testing", "Orion", "Zen", "Whale", "Naver Whale"],
  bundles: ["com.google.Chrome", "com.apple.Safari", "company.thebrowser.", "org.mozilla.", "com.microsoft.edgemac", "com.brave.",
    "com.operasoftware.", "com.vivaldi.", "org.chromium.", "com.kagi.", "app.zen-browser.", "com.naver.Whale"],
};

// Keys by macOS key code (US layout; shortcuts use these codes whatever the typing language is).
const KEYS = { return: 36, enter: 76, tab: 48, space: 49, delete: 51, backspace: 51, escape: 53, forwarddelete: 117,
  home: 115, end: 119, pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126 };
const LETTERS = { a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, o: 31, u: 32,
  i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46 };
const FLAG = { cmd: 0x100000, shift: 0x20000, ctrl: 0x40000, option: 0x80000 };
const MOD_ALIAS = { command: "cmd", "⌘": "cmd", control: "ctrl", alt: "option", opt: "option", "⌥": "option", "⇧": "shift" };
// Shortcuts allowed with a modifier. Left out on purpose: Cmd+Q/W (quit/close, can lose work), Cmd+Delete (moves
// files to the Trash), Cmd+Return (sends in many apps), Cmd+Option+Esc (Force Quit), Ctrl+Cmd+Q (locks the Mac).
// Cmd+Space too: Spotlight runs its top result on Return, so BOON opens apps with its own "open" instead.
const COMBOS = new Set(["cmd+a", "cmd+c", "cmd+v", "cmd+x", "cmd+z", "cmd+shift+z", "cmd+f", "cmd+g", "cmd+t", "cmd+n",
  "cmd+l", "cmd+s", "cmd+r", "cmd+b", "cmd+i", "cmd+u", "cmd+tab", "cmd+shift+tab", "cmd+left", "cmd+right",
  "cmd+up", "cmd+down", "cmd+=", "cmd+-", "cmd+0", "cmd+1", "cmd+2", "cmd+3", "cmd+4", "cmd+5", "cmd+6", "cmd+7", "cmd+8",
  "cmd+9", "option+left", "option+right", "ctrl+tab", "ctrl+shift+tab"]);
// These only switch apps or open a new tab or window, so they're the ones allowed while BOON's own tab is in front.
const LEAVE_BOON = new Set(["cmd+tab", "cmd+shift+tab", "cmd+t", "cmd+n"]);
const CARD_NUMBER = "(?:\\d[ -]?){13,19}";
// Buttons BOON never presses: paying, sending, deleting, signing in, permissions, sharing... The page runs the same
// pattern (it gets it from here with each picture) on the vision model's reading of a target, and screen-input.js
// on macOS's own name for what is under the pointer or what Return/Space would press. Korean words sit outside the
// \b group, since \b only knows English letters.
const RISKY = "\\b(?:submit|pay(?:ment)?s?|buy|purchase|check[\\s-]?out|place\\s*(?:your\\s*)?order|order\\s*now|send|" +
  "complete\\s*(?:your\\s*)?(?:order|purchase|payment|checkout|booking|sign[\\s-]?up)|book\\s*(?:now|it|this|tickets?|flights?|rooms?|a\\s+\\w+|appointment)|" +
  "reserv(?:e|ation)s?|upgrade|renew(?:al)?|start\\s*(?:my\\s*|your\\s*)?(?:free\\s*)?trial|" +
  "sign[\\s-]?(?:in|up|on)|log[\\s-]?(?:in|out|on)|continue\\s+(?:with|as)|confirm|(?:un)?subscribe|delete|remove|discard|transfer|donate|agree|accept|allow|" +
  "install|uninstall|erase|trash|empty|reset|restart|shut\\s*down|force\\s*quit|password|passcode|unlock|share|post|publish|upload|reply|comments?|" +
  "authori[sz]e|grant|approve|withdraw|deposit|cancel\\s+(?:my\\s+)?(?:subscription|order|membership|plan|account)|" +
  // Handing in schoolwork (Google Classroom), bids, posts, closing accounts, throwing away data.
  "turn\\s*in|hand\\s*in|un-?submit|mark\\s*as\\s*(?:done|complete|completed|finished)|(?:re)?assign|place\\s*(?:a\\s*)?bid|bid|" +
  "(?:re)?tweet|repost|unsend|order\\s*(?:[$₩€£¥]\\s*\\d?|\\d[\\d.,]*)|deactivate|close\\s*(?:my\\s*|your\\s*)?account|clear\\s*(?:all|history|data|browsing|cache|cookies)|" +
  "don['’]?t\\s*save|move\\s*to\\s*(?:the\\s*)?(?:bin|trash)|leave\\s*(?:the\\s*)?(?:group|chat|meeting|call|team|server|channel|class)|end\\s*(?:the\\s*)?(?:call|meeting)|" +
  // Calls, going live, joining, replacing files, quitting.
  "(?:audio\\s*|video\\s*|start\\s*(?:a\\s*)?)?call|dial|facetime|join|go\\s*live|replace|quit|" +
  // Screen Time's limit screen: asking for or taking more time is the user's (or their family's) call, never BOON's.
  "ask\\s*for\\s*(?:more\\s*)?time|ignore\\s*(?:the\\s*)?limit|one\\s*more\\s*minute|remind\\s*me\\s*in\\s*\\d+\\s*min\\w*|screen\\s*time)\\b|" +
  "결제|구매|주문|구독|보내기|전송|송금|이체|삭제|제거|로그인|로그아웃|회원\\s*가입|가입하기|비밀번호|동의|허용|설치|공유|게시|업로드|답장|탈퇴|해지|" +
  "확인|휴지통|비우기|신청|예약|제출|등록|댓글|나가기|발행|올리기|작성\\s*완료|승인|충전|후원|통화|전화|참여|송출|" +
  "시간\\s*더|제한\\s*무시|1\\s*분\\s*더|스크린\\s*타임";
const POLICY = { block: BLOCK, blockReturn: BLOCK_RETURN, browsers: BROWSERS, risky: RISKY, card: CARD_NUMBER };

let opts = { getIconWindow: () => null, onBusyStart: null };
let busy = false, busyTask = "", idleTimer = null, stoppedTask = null;
let startGranted = false;   // Screen Recording as it was when this app started (macOS applies a change only on restart)

function iconWin() {
  const w = opts.getIconWindow();
  return w && !w.isDestroyed() ? w : null;
}
// The glow is drawn by CSS put into the icon's page from here, so icon.html itself doesn't change.
const GLOW_CSS = ".critter.boon-busy .body, .critter.boon-busy .ear { background: linear-gradient(135deg, #ffb35c, #f5772e) !important; " +
  "box-shadow: 0 0 26px rgba(245, 119, 46, .9), 0 4px 12px rgba(0, 0, 0, .35) !important; } .critter.boon-busy { animation-duration: .9s !important; }";
const styled = new WeakSet();
function showBusy(on) {
  const w = iconWin();
  if (!w) return;
  const wc = w.webContents;
  if (!styled.has(wc)) { styled.add(wc); wc.insertCSS(GLOW_CSS).catch(() => {}); }
  wc.executeJavaScript(`document.querySelector(".critter")?.classList.toggle("boon-busy", ${on ? "true" : "false"})`).catch(() => {});
}
// Busy from a task's first screen request until the page says it's done (or stops checking in): the glow and the
// tap-to-stop last the whole task, however long the vision model takes between actions.
function markBusy(task) {
  if (!busy || busyTask !== task) {
    busy = true;
    busyTask = task;
    // Shown even if Option+Space hid it: there has to be something to see, and something to tap.
    if (opts.onBusyStart) { try { opts.onBusyStart(); } catch (e) {} }
    else { const w = iconWin(); if (w && !w.isVisible()) w.showInactive(); }
  }
  showBusy(true);
  clearTimeout(idleTimer);
  idleTimer = setTimeout(endBusy, IDLE_MS);
}
function endBusy() {
  busy = false;
  busyTask = "";
  clearTimeout(idleTimer);
  showBusy(false);
  restBrowsers();
}
// Browsers BOON switched into screen-reader mode (so macOS can name web buttons) go back to normal when the task ends.
const wokeBrowsers = new Set();
function restBrowsers() {
  if (!wokeBrowsers.size) return;
  const pids = [...wokeBrowsers];
  wokeBrowsers.clear();
  jxa({ cmd: "rest", pids }).catch(() => {});
}
const isBusy = () => busy;
// A tap on the icon while it glows: stop. The page hears it at its next check-in (every few seconds) and ends the task.
function stopFromIcon() {
  stoppedTask = busyTask;
  endBusy();
}

function jxa(req) {
  return new Promise((resolve, reject) => {
    execFile("osascript", ["-l", "JavaScript", path.join(__dirname, "screen-input.js"), JSON.stringify(req)], { timeout: 15000, maxBuffer: 1 << 20 }, (err, stdout) => {
      let out;
      try { out = JSON.parse(String(stdout).trim()); } catch (e) { return reject(new Error(err ? "the Mac couldn't run that (" + err.message + ")" : "the Mac's answer was unreadable")); }
      if (Array.isArray(out.woke) && out.woke.length) {
        for (const pid of out.woke) wokeBrowsers.add(pid);
        if (!busy) restBrowsers();   // the task was stopped while this was under way
      }
      if (!out.ok) return reject(new Error(out.error || "the Mac couldn't do that"));
      resolve(out);
    });
  });
}

let settingsOpenedAt = 0;
function openSettings(pane) {
  if (Date.now() - settingsOpenedAt < 60000) return;   // once a minute at most, so a retrying task can't spam it
  settingsOpenedAt = Date.now();
  shell.openExternal("x-apple.systempreferences:com.apple.preference.security?" + pane);
}
function restartSoon() {
  setTimeout(() => {
    if (process.env.XPC_SERVICE_NAME === "com.boon.icon") execFile("launchctl", ["kickstart", "-k", `gui/${process.getuid()}/com.boon.icon`], () => {});
    else { app.relaunch(); app.exit(0); }
  }, 300);
}

class Refused extends Error {}
class NeedsSetup extends Error {}

async function needScreen() {
  const status = systemPreferences.getMediaAccessStatus("screen");
  if (status === "granted" && !startGranted) {
    // Turned on since this app started: macOS only applies it after a restart. Restart now; the page retries.
    restartSoon();
    throw new NeedsSetup("restarting");
  }
  if (status !== "granted") {
    // Asking for a picture once makes macOS add the icon app to the Screen Recording list (and, the first time,
    // show its own prompt), so the user only has to flip the switch.
    await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
    openSettings("Privacy_ScreenCapture");
    throw new NeedsSetup("screen_recording");
  }
}
async function needAccessibility() {
  if (systemPreferences.isTrustedAccessibilityClient(false)) return;
  systemPreferences.isTrustedAccessibilityClient(true);   // macOS's own "would like to control this computer" prompt
  openSettings("Privacy_Accessibility");
  throw new NeedsSetup("accessibility");
}
let asking = null;
async function needConsent() {
  if (fs.existsSync(CONSENT_FILE())) return;
  if (asking) return asking;   // one dialog, however many requests arrive while it's up
  asking = (async () => {
    app.focus({ steal: true });
    const { response } = await dialog.showMessageBox({
      type: "question",
      message: "Let BOON use your screen?",
      detail: "In Agent mode, BOON can look at your screen and click, type and scroll in your apps to do what you ask, like a person at your keyboard.\n\n" +
        "• It only does this while a task you typed is running, never in the background.\n" +
        "• Pictures of your screen go only to the AI model on this Mac, never online.\n" +
        "• It won't pay, send, delete, sign in or type passwords, and stays out of Terminal, System Settings and password apps.\n" +
        "• While it's working, the BOON icon glows orange. Tap it any time to stop.\n\n" +
        "You'll only be asked this once.",
      buttons: ["Allow", "Don't allow"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) throw new Refused("you chose not to let BOON use the screen");
    try { fs.writeFileSync(CONSENT_FILE(), new Date().toISOString()); } catch (e) {}
  })();
  try { await asking; } finally { asking = null; }
}

function displayFor(req) {
  // The picture the page is acting on says which display it showed; otherwise the one under the pointer.
  if (Number.isFinite(req.display_id)) {
    const d = screen.getAllDisplays().find((x) => x.id === req.display_id);
    if (d) return d;
  }
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

function pictureSize(sw, sh) {
  const scale = Math.min(1.1, Math.sqrt(MAX_PIXELS / (sw * sh)));
  let w = Math.max(GRID, Math.round((sw * scale) / GRID) * GRID), h = Math.max(GRID, Math.round((sh * scale) / GRID) * GRID);
  while (w * h > MAX_PIXELS) { if (w / sw >= h / sh) w -= GRID; else h -= GRID; }
  return { w, h };
}

async function capture(req) {
  const d = displayFor(req);
  const { width: sw, height: sh } = d.size;
  const { w, h } = pictureSize(sw, sh);
  const win = iconWin();
  // The icon steps out of the picture for a moment, so the model never mistakes it for part of an app.
  if (win) win.setOpacity(0);
  let img;
  try {
    await new Promise((r) => setTimeout(r, 120));
    const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: w, height: h } });
    const src = sources.find((s) => s.display_id === String(d.id)) || sources[0];
    img = src && src.thumbnail;
  } finally {
    if (win) win.setOpacity(1);
  }
  if (!img || img.isEmpty()) throw new Error("macOS returned an empty picture of the screen");
  const size = img.getSize();
  if (size.width !== w || size.height !== h) img = img.resize({ width: w, height: h, quality: "best" });
  return {
    image: "data:image/jpeg;base64," + img.toJPEG(80).toString("base64"),
    image_w: w, image_h: h,
    display_id: d.id, screen_x: d.bounds.x, screen_y: d.bounds.y, screen_w: sw, screen_h: sh,
    risky: RISKY,
  };
}

// Turns a point in a picture's pixels into a global screen point, and checks it is on that display.
function toScreen(req) {
  // Already in screen points: where macOS said a named thing is (the "find" route).
  if (req.points) {
    const x = Number(req.x), y = Number(req.y);
    if (![x, y].every(Number.isFinite)) throw new Refused("missing the point to act on");
    const b = screen.getDisplayNearestPoint({ x, y }).bounds;
    if (x < b.x || y < b.y || x >= b.x + b.width || y >= b.y + b.height) throw new Refused("that point is off the screen");
    return { x: Math.round(x), y: Math.round(y) };
  }
  const d = displayFor(req);
  const iw = Number(req.image_w), ih = Number(req.image_h), ix = Number(req.x), iy = Number(req.y);
  if (![iw, ih, ix, iy].every(Number.isFinite) || iw <= 0 || ih <= 0) throw new Refused("missing the point to act on");
  if (ix < 0 || iy < 0 || ix > iw || iy > ih) throw new Refused("that point is off the screen");
  return { x: Math.round(d.bounds.x + (ix * d.size.width) / iw), y: Math.round(d.bounds.y + (iy * d.size.height) / ih) };
}

function parseKeys(raw) {
  const parts = String(raw || "").toLowerCase().replace(/\s+/g, "").split("+").filter(Boolean).map((p) => MOD_ALIAS[p] || p);
  if (!parts.length) throw new Refused("say which key to press");
  const name = { esc: "escape", ret: "return", pgup: "pageup", pgdn: "pagedown", arrowleft: "left", arrowright: "right", arrowup: "up", arrowdown: "down" }[parts[parts.length - 1]] || parts[parts.length - 1];
  const mods = [...new Set(parts.slice(0, -1))];
  if (mods.some((m) => !FLAG[m])) throw new Refused(`"${raw}" isn't a key BOON knows`);
  const order = ["cmd", "ctrl", "option", "shift"];
  const combo = [...order.filter((m) => mods.includes(m)), name].join("+");
  const code = KEYS[name] ?? LETTERS[name];
  if (code == null) throw new Refused(`"${raw}" isn't a key BOON knows`);
  const plain = !mods.length && KEYS[name] != null;
  const shiftNav = mods.length === 1 && mods[0] === "shift" && KEYS[name] != null && name !== "delete" && name !== "backspace";
  if (!plain && !shiftNav && !COMBOS.has(combo)) throw new Refused(`BOON doesn't press ${combo} (only everyday keys and shortcuts like Cmd+C, Cmd+V, Cmd+T, Cmd+Tab)`);
  return { code, flags: mods.reduce((f, m) => f | FLAG[m], 0), name, combo };
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Same matching as screen-input.js: by name (any case) or bundle id (one ending in "." covers every app under it).
function listed(a, list) {
  const names = list.names.map((n) => n.toLowerCase());
  return !!((a.app && names.includes(a.app.toLowerCase())) || (a.bundle && (list.bundles.some((b) => a.bundle === b || (b.endsWith(".") && a.bundle.startsWith(b))) ||
    (list.patterns || []).some((p) => new RegExp(p).test(a.bundle)))));
}
// Opening an app by name: only a real .app in the usual Applications folders, and never one BOON stays out of.
// It replaces Spotlight (Cmd+Space, type, Return), which runs whatever its top result is, scripts and shortcuts too.
// Everyday short names for apps whose real names are longer.
const APP_ALIASES = { chrome: "Google Chrome", "google chrome": "Google Chrome", edge: "Microsoft Edge", brave: "Brave Browser",
  word: "Microsoft Word", excel: "Microsoft Excel", powerpoint: "Microsoft PowerPoint", teams: "Microsoft Teams", outlook: "Microsoft Outlook",
  kakao: "KakaoTalk", kakaotalk: "KakaoTalk", zoom: "zoom.us", "itunes": "Music", "apple music": "Music", settings: "System Settings" };
function findApp(name) {
  const lower = name.toLowerCase().replace(/\.app$/, "");
  if (lower === "finder") return "/System/Library/CoreServices/Finder.app";
  const want = (APP_ALIASES[lower] || name).toLowerCase().replace(/\.app$/, "") + ".app";
  const dirs = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities", path.join(os.homedir(), "Applications")];
  try {
    for (const d of fs.readdirSync("/Applications", { withFileTypes: true })) if (d.isDirectory() && !d.name.endsWith(".app")) dirs.push(path.join("/Applications", d.name));
  } catch (e) {}
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { continue; }
    const hit = names.find((f) => f.toLowerCase() === want);
    if (hit) return path.join(dir, hit);
  }
  return null;
}
const run = (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, { timeout: 15000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout).trim()))));
async function openApp(raw) {
  const name = String(raw || "").trim();
  if (!/^[\p{L}\p{N} .&+'()-]{1,60}$/u.test(name)) throw new Refused("say the app's name, like Notes or Calculator");
  const appPath = findApp(name);
  if (!appPath) throw new Refused(`there's no app called "${name}" in Applications`);
  const bundle = await run("plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(appPath, "Contents", "Info.plist")]).catch(() => "");
  const app = path.basename(appPath, ".app");
  if (!bundle) throw new Refused(`macOS couldn't say what ${app} is`);
  if (listed({ app, bundle }, BLOCK)) throw new Refused(`BOON doesn't open ${app}`);
  // Uninstallers, cleaners and installers change the Mac itself.
  if (new RegExp(RISKY, "i").test(app) || /uninstall|remov|clean|install/i.test(`${app} ${bundle}`)) throw new Refused(`BOON doesn't open ${app}`);
  await run("open", ["-a", appPath]);
  return { app, bundle };
}

async function shotWithApp(req) {
  const shot = await capture(req);
  const { front } = await jxa({ cmd: "check" }).catch(() => ({ front: { app: "" } }));
  return Object.assign(shot, { front_app: front.app });
}

// When BOON looks at, clicks or scrolls a spot under the floating icon, the icon steps aside for that moment, so
// macOS names (and the click reaches) what the model saw there, never the icon itself (it steps out of every
// picture), and BOON can't tap its own stop button. It stays on screen and tappable the whole time.
async function clearOf(p, work) {
  const w = iconWin();
  const b = w && w.getBounds ? w.getBounds() : null;
  const over = !!b && p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
  if (!over) return work();
  const area = screen.getDisplayNearestPoint({ x: b.x, y: b.y }).workArea || { x: 0, width: 1e5 };
  const right = b.x + b.width * 2 + 40 <= area.x + area.width;
  w.setPosition(right ? b.x + b.width + 40 : b.x - b.width - 40, b.y);
  await pause(80);
  try { return await work(); } finally { if (!w.isDestroyed()) w.setPosition(b.x, b.y); }
}

// View the screen, from the icon's menu: the picture has to be taken now, while the user's own app is still in
// front, before BOON's tab comes forward and covers it. BOON's page collects it once, through the "view" route.
const VIEW_TTL_MS = 60000;
let viewShot = null;
async function takeViewShot() {
  viewShot = null;
  await needConsent();
  await needScreen();
  await pause(250);   // lets the menu fade out first
  viewShot = { shot: await shotWithApp({}), at: Date.now() };
}

async function handle(route, req) {
  if (route === "status") {
    return {
      screen: systemPreferences.getMediaAccessStatus("screen"),
      accessibility: systemPreferences.isTrustedAccessibilityClient(false),
      allowed: fs.existsSync(CONSENT_FILE()),
      busy: isBusy(),
    };
  }
  const task = String(req.task || "");
  if (route === "done") { if (!task || task === busyTask) endBusy(); return {}; }
  if (stoppedTask !== null && stoppedTask === task) throw new Refused("stopped");
  if (route === "heartbeat") {
    // The page checks in every few seconds while a task that has used the screen runs: it keeps the glow on, and
    // it's how a tap on the icon reaches the page even while BOON is busy with something else.
    if (busy && task === busyTask) markBusy(task);
    return {};
  }
  stoppedTask = null;   // a new task after a stop starts fresh
  await needConsent();
  await needScreen();
  markBusy(task);

  if (route === "screenshot") return shotWithApp(req);
  if (route === "view") {
    // The picture View the screen took when it was tapped: handed over once, and only within a minute.
    const v = viewShot;
    viewShot = null;
    if (!v || Date.now() - v.at > VIEW_TTL_MS) throw new Refused("no fresh View the screen picture");
    return v.shot;
  }

  await needAccessibility();
  // Every Mac-side check gets the policy, plus BOON's tab title as the page has it now (to know its own tab).
  const policy = { ...POLICY, boonTitle: String(req.title || "").slice(0, 200), selfPid: process.pid };
  const fail = (out) => {
    if (out.refused === "needs_accessibility") { openSettings("Privacy_Accessibility"); throw new NeedsSetup("accessibility"); }
    if (out.refused) throw new Refused(out.refused);
    return out;
  };

  if (route === "find") {
    const list = (v) => (Array.isArray(v) ? v : []).map((n) => String(n).slice(0, 60)).filter(Boolean).slice(0, 8);
    const out = fail(await jxa({ ...policy, cmd: "find", names: list(req.names), aliases: list(req.aliases) }));
    return { found: Array.isArray(out.found) ? out.found : [], complete: out.complete === true, front_app: out.front.app, risky: RISKY, diag: out.diag, skipped: out.skipped };
  }
  if (route === "outline") {
    const out = fail(await jxa({ ...policy, cmd: "outline" }));
    const items = (Array.isArray(out.items) ? out.items : []).slice(0, 60).map((i) => ({ role: String(i.role || "").slice(0, 30), name: String(i.name || "").slice(0, 60), value: String(i.value || "").slice(0, 80) }));
    return { title: String(out.title || "").slice(0, 120), texts: (Array.isArray(out.texts) ? out.texts : []).map((t) => String(t).slice(0, 120)).slice(0, 40), items, front_app: out.front.app, diag: out.diag, skipped: out.skipped };
  }
  if (route === "read") {
    const out = fail(await jxa({ ...policy, cmd: "read" }));
    return { texts: Array.isArray(out.texts) ? out.texts.map((t) => String(t).slice(0, 120)).slice(0, 40) : [], front_app: out.front.app, diag: out.diag, skipped: out.skipped };
  }
  if (route === "inspect") {
    const p = toScreen(req);
    const out = await clearOf(p, () => jxa({ ...policy, cmd: "info", x: p.x, y: p.y }));
    return { under: out.under, element: out.element, front_app: out.front.app };
  }
  if (route === "click") {
    const p = toScreen(req);
    const expect = req.expect && typeof req.expect === "object" ? { under: String(req.expect.under || ""), text: String(req.expect.text || "") } : {};
    const out = fail(await clearOf(p, () => jxa({ ...policy, cmd: "click", x: p.x, y: p.y, button: req.button === "right" ? "right" : "left", count: req.count === 2 ? 2 : 1, expect })));
    await pause(250);   // lets the app react before the next picture
    return { front_app: out.front.app, element: out.element };
  }
  if (route === "type") {
    const text = String(req.text ?? "");
    if (!text) throw new Refused("nothing to type");
    if (text.length > 5000) throw new Refused("that's too much text to type at once");
    if (new RegExp(CARD_NUMBER).test(text)) throw new Refused("that looks like a card number");
    const out = fail(await jxa({ ...policy, cmd: "paste", text }));
    return { front_app: out.front.app, typed: text.length, clipboard_restored: !!out.restored };
  }
  if (route === "key") {
    const k = parseKeys(req.keys);
    const textOnly = (k.name === "delete" || k.name === "backspace" || k.name === "forwarddelete") && !k.flags;
    const out = fail(await jxa({ ...policy, cmd: "key", code: k.code, flags: k.flags, name: k.name, textOnly, allowOnBoon: LEAVE_BOON.has(k.combo) }));
    await pause(250);
    return { front_app: out.front.app, pressed: k.combo };
  }
  if (route === "scroll") {
    const d = displayFor(req);
    const p = Number.isFinite(Number(req.x)) && Number.isFinite(Number(req.y)) && Number(req.image_w) > 0
      ? toScreen(req) : { x: Math.round(d.bounds.x + d.size.width / 2), y: Math.round(d.bounds.y + d.size.height / 2) };
    const amount = Math.min(15, Math.max(1, Math.round(Number(req.amount) || 5)));
    const dir = String(req.direction || "down");
    const dy = dir === "up" ? amount : dir === "down" ? -amount : 0, dx = dir === "left" ? amount : dir === "right" ? -amount : 0;
    if (!dy && !dx) throw new Refused("scroll up, down, left or right");
    const out = fail(await clearOf(p, () => jxa({ ...policy, cmd: "scroll", x: p.x, y: p.y, dy, dx })));
    await pause(200);
    return { front_app: out.front.app };
  }
  if (route === "open") {
    const { app, bundle } = await openApp(req.app);
    await pause(1500);   // lets it come to the front
    const shown = fail(await jxa({ ...policy, cmd: "show", bundle }));
    if (shown.starting) return { opened: app, front_app: shown.front.app, starting: true };
    if (shown.gone) throw new Refused(`${app} didn't start; tell the user to open it themselves`);
    if (!shown.onscreen) throw new Refused(`${app} is open, but its window isn't on this screen (it may be minimised or on another desktop); tell the user to bring ${app}'s window up, then ask again`);
    return { opened: app, front_app: shown.front.app };
  }
  throw new Refused("no such action");
}

function send(res, code, body, origin) {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (origin) { headers["Access-Control-Allow-Origin"] = origin; headers["Vary"] = "Origin"; }
  res.writeHead(code, headers);
  res.end(JSON.stringify(body));
}

function start(o) {
  opts = Object.assign(opts, o || {});
  startGranted = systemPreferences.getMediaAccessStatus("screen") === "granted";
  const server = http.createServer((req, res) => {
    const origin = req.headers.origin;
    const okOrigin = ORIGINS.has(origin) && HOSTS.has(String(req.headers.host || ""));
    if (req.method === "OPTIONS") {
      if (!okOrigin) { res.writeHead(403); res.end(); return; }
      res.writeHead(204, {
        "Access-Control-Allow-Origin": origin, "Vary": "Origin",
        "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "content-type, x-boon-screen",
        "Access-Control-Max-Age": "600",
      });
      res.end();
      return;
    }
    if (req.method !== "POST" || !okOrigin || req.headers["x-boon-screen"] !== "1") { res.writeHead(403); res.end(); return; }
    const route = String(req.url || "").replace(/^\/+/, "").split("?")[0];
    let body = "", size = 0;
    req.on("data", (chunk) => { size += chunk.length; if (size > 64000) req.destroy(); else body += chunk; });
    req.on("end", async () => {
      let parsed;
      try { parsed = body ? JSON.parse(body) : {}; } catch (e) { return send(res, 400, { ok: false, error: "bad request" }, origin); }
      try {
        send(res, 200, Object.assign({ ok: true }, await handle(route, parsed)), origin);
      } catch (e) {
        const kind = e instanceof NeedsSetup ? "setup" : e instanceof Refused ? (e.message === "stopped" ? "stopped" : "refused") : "error";
        send(res, 200, { ok: false, kind, error: String((e && e.message) || e) }, origin);
      }
    });
  });
  server.on("error", (e) => console.error("BOON's screen-control port " + PORT + " is unavailable:", e.message));
  server.listen(PORT, "127.0.0.1");
  return { isBusy, stopFromIcon, takeViewShot };
}

module.exports = { start, isBusy, stopFromIcon, takeViewShot, parseKeys, pictureSize, POLICY, RISKY };
