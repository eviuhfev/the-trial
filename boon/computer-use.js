// BOON computer use, the page side: Agent-mode tools that look at the user's Mac screen and click, type, press keys
// and scroll in any app, like a person at the keyboard. The Mac side lives in the desktop icon app
// (boon/desktop-icon/screen-control.js), which takes the pictures and posts the clicks; this file decides what to
// do with them. index.html loads it before its own script and calls window.boonComputerUse(api) while it is still
// filling in TOOLS, so these tools are part of the one fixed tool list the local model caches.
//
// How a click works: the screen picture goes to the vision model on this Mac (qwen2.5vl, the same one browser_click
// uses), which says where the described thing is and what it's labelled. That label, the description the agent gave,
// and macOS's own name for what's under that point must all pass the risky-words check before anything is clicked;
// screen-control.js and screen-input.js then re-check the app in front and under the pointer before the event fires.
// Pictures are never sent online, and none of this runs unless an Agent task the user typed is running.
(function () {
  "use strict";
  const SCREEN = "http://127.0.0.1:6996/";
  // Keep in sync with screen-control.js's RISKY (its copy runs on macOS's own name for the thing under the pointer).
  const RISKY = /\b(submit|pay(?:ment)?s?|buy|purchase|checkout|place\s*order|order\s*now|send|sign[\s-]?in|sign[\s-]?up|log[\s-]?in|log[\s-]?out|confirm|subscribe|delete|remove|transfer|donate|agree|accept|allow|install|uninstall|erase|trash|empty|reset|password|passcode|unlock|share|post|publish|upload|authori[sz]e|grant|approve|withdraw|deposit)\b/i;
  const SECRET_BOX = /pass(word|code)|\bpin\b|security code|\bcvv\b|\bcvc\b|card number|one[- ]time code|2fa|verification code/i;
  const SHOTS_KEPT = 12;   // thumbnails shown in the steps (memory only, never saved with the chat)

  const SETUP = {
    screen_recording: "BOON needs Screen Recording turned on for its desktop icon first. System Settings just opened at Privacy & Security > " +
      "Screen & System Audio Recording: turn on \"Electron\" (that's BOON's floating icon), then ask again. Tell the user exactly this.",
    accessibility: "BOON needs Accessibility turned on for its desktop icon to click and type. System Settings just opened at Privacy & Security > " +
      "Accessibility: turn on \"Electron\" (that's BOON's floating icon), then ask again. Tell the user exactly this.",
  };

  window.boonComputerUse = function (api) {
    const shots = new Map();
    let viewPending = false;   // the next look uses the picture the icon took when View the screen was tapped

    const stopped = () => new DOMException("Stopped", "AbortError");
    const checkStop = () => { if (api.signal()?.aborted) throw stopped(); };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function call(route, body, retried = false) {
      checkStop();
      let res;
      try {
        res = await fetch(SCREEN + route, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-BOON-Screen": "1" },
          body: JSON.stringify({ ...body, task: api.taskId() }),
          signal: api.signal(),
        });
      } catch (e) {
        if (e.name === "AbortError") throw e;
        // Not running: the "Desktop icon" button's own route starts it (needs the Chrome add-on); then try once more.
        if (!retried && api.hasLock()) {
          try { await api.macAction("open_icon", {}); await sleep(4000); return call(route, body, true); } catch (e2) { if (e2.name === "AbortError") throw e2; }
        }
        throw new Error("BOON's desktop icon isn't running, and it's what lets BOON see and use the screen. Tell the user to click \"Desktop icon\" in BOON's sidebar (or run boon/desktop-icon/install.sh once), then ask again.");
      }
      const j = await res.json().catch(() => ({ ok: false, error: "the desktop icon sent back something unreadable" }));
      if (j.ok) return j;
      if (j.kind === "stopped") { api.stopTask(); throw stopped(); }
      if (j.kind === "setup" && j.error === "restarting" && !retried) { await sleep(4500); return call(route, body, true); }
      if (j.kind === "setup") throw new Error(SETUP[j.error] || "BOON's desktop icon needs a permission first. Tell the user to check System Settings > Privacy & Security.");
      if (j.kind === "refused") throw new Error(`Refused: ${j.error}. Tell the user to do that step themselves.`);
      throw new Error(j.error || "Couldn't do that on the screen.");
    }

    function keepShot(s, shot, box) {
      const id = "shot" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      shots.set(id, { src: shot.image, box: box ? box.map((v, i) => (v / (i % 2 ? shot.image_h : shot.image_w)) * 100) : null });
      while (shots.size > SHOTS_KEPT) shots.delete(shots.keys().next().value);
      s.shotId = id;
    }
    function extraHtml(s) {
      const shot = s.shotId && shots.get(s.shotId);
      if (!shot) return "";
      const b = shot.box;
      const mark = b ? `<span class="shot-mark" style="left:${b[0].toFixed(1)}%;top:${b[1].toFixed(1)}%;width:${Math.max(1, b[2] - b[0]).toFixed(1)}%;height:${Math.max(1, b[3] - b[1]).toFixed(1)}%"></span>` : "";
      return `<div class="step-shot"><img src="${shot.src}" alt="What BOON saw on the screen" />${mark}</div>`;
    }

    async function picture() {
      if (viewPending) {
        viewPending = false;
        try { return await call("view", {}); } catch (e) { if (e.name === "AbortError") throw e; }
      }
      return call("screenshot", {});
    }

    function onlyLocal() {
      if (!api.agentIsLocal()) throw new Error("Screen tools only run with an AI model on this Mac, so the screen never leaves it.");
    }

    // Asks the vision model where `target` is. Qwen2.5-VL's own grounding answer is a bbox_2d in the picture's
    // pixels; the picture is sent at a size the model doesn't resize, so those pixels are the picture's own.
    async function locate(shot, target) {
      const prompt = `This is a screenshot of a Mac screen, ${shot.image_w}x${shot.image_h} pixels. Locate this on it: "${target}". ` +
        `Reply with JSON only, like {"bbox_2d": [x1, y1, x2, y2], "label": "the words or name shown on it"}, in this image's pixels. ` +
        `If it isn't on the screen, reply {"bbox_2d": null}.`;
      const reply = await api.callVisionModel(shot.image, prompt);
      checkStop();
      const boxText = (/"?bbox_2d"?\s*:\s*\[([^\]]*)\]/.exec(reply) || [])[1] ?? (/null/.test(reply) ? "" : reply);
      const nums = (String(boxText).match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
      const label = (/"label"\s*:\s*"([^"]*)"/.exec(reply) || [])[1] || "";
      let box;
      if (nums.length >= 4) box = nums.slice(0, 4);
      else if (nums.length >= 2) box = [nums[0] - 4, nums[1] - 4, nums[0] + 4, nums[1] + 4];
      else throw new Error(`Couldn't find "${target}" on the screen${shot.front_app ? ` (${shot.front_app} is in front)` : ""}. Call look_at_screen to see what's there.`);
      const clamp = (v, max) => Math.min(max, Math.max(0, v));
      box = [clamp(Math.min(box[0], box[2]), shot.image_w), clamp(Math.min(box[1], box[3]), shot.image_h), clamp(Math.max(box[0], box[2]), shot.image_w), clamp(Math.max(box[1], box[3]), shot.image_h)];
      return { x: Math.round((box[0] + box[2]) / 2), y: Math.round((box[1] + box[3]) / 2), box, label };
    }
    // The point picked from a picture, in that picture's own terms, which screen-control.js turns into screen points.
    const at = (shot, p) => ({ x: p.x, y: p.y, image_w: shot.image_w, image_h: shot.image_h, display_id: shot.display_id });

    function riskOf(...texts) {
      for (const t of texts) {
        const m = RISKY.exec(String(t || ""));
        if (m) return `"${String(t).trim().slice(0, 60)}"`;
      }
      return "";
    }

    // Finds `target`, checks it, and returns where it is, ready for a click.
    async function findSafe(s, target, what) {
      const shot = await picture();
      const p = await locate(shot, target);
      keepShot(s, shot, p.box);
      const look = await call("inspect", at(shot, p)).catch((e) => { if (e.name === "AbortError") throw e; return {}; });
      const macName = look.element ? look.element.text : "";
      if (SECRET_BOX.test(`${target} ${p.label} ${macName}`) || look.element?.subrole === "AXSecureTextField") throw new Error("Won't touch a password or code box. Tell the user to do that step themselves.");
      const risk = riskOf(target, p.label, macName);
      if (risk) throw new Error(`Won't ${what} ${risk}: it looks like paying, sending, deleting, signing in or a permission. Tell the user to do that step themselves.`);
      return { shot, p, front: look.front_app || shot.front_app || "" };
    }

    const T = api.TOOLS;
    T.look_at_screen = {
      label: "Looked at the screen",
      spec: {
        description: "Take a picture of the user's Mac screen and describe it, or answer a question about it. Use it before clicking anything, and again after an action to check it worked.",
        parameters: { type: "object", properties: {
          question: { type: "string", description: "Optional: what to find out, e.g. 'is the Calculator open?'" },
        } },
      },
      show: (a) => a.question || "",
      extraHtml,
      run: async (a, s) => {
        onlyLocal();
        const shot = await picture();
        keepShot(s, shot);
        const q = String(a.question || "").trim().slice(0, 300);
        const prompt = `This is a screenshot of the user's Mac screen. ${q ? `Answer this about it: ${q}` : "Describe what's on it: which app and window are in front, and the main buttons, boxes and text a person could click or read."} ` +
          "Be brief and concrete, under 120 words. Don't guess at anything you can't see.";
        const said = await api.callVisionModel(shot.image, prompt);
        return `${shot.front_app ? `Front app: ${shot.front_app}.\n` : ""}${said}`;
      },
    };
    T.click_on_screen = {
      label: "Clicked on the screen",
      spec: {
        description: "Click something on the user's Mac screen, in any app, described in plain words (e.g. 'the 7 button' or 'the New Note button'). " +
          "Refuses anything that pays, sends, deletes, signs in, allows a permission, or a password box.",
        parameters: { type: "object", properties: {
          target: { type: "string", description: "Plain description of what to click" },
          button: { type: "string", enum: ["left", "right", "double"], description: "Optional: right-click, or double-click to open something" },
        }, required: ["target"] },
      },
      show: (a) => a.target || "",
      extraHtml,
      run: async (a, s) => {
        onlyLocal();
        const target = String(a.target || "").trim();
        if (!target) throw new Error("Say what to click.");
        const { shot, p } = await findSafe(s, target, "click");
        const res = await call("click", { ...at(shot, p), button: a.button === "right" ? "right" : "left", count: a.button === "double" ? 2 : 1 });
        return `Clicked "${target}"${res.front_app ? ` in ${res.front_app}` : ""}.`;
      },
    };
    T.type_on_screen = {
      label: "Typed on the screen",
      spec: {
        description: "Type text into the app in front on the user's Mac. Give target to click a box first (e.g. 'the search box'); leave it out to type where the cursor already is. Never for passwords or codes.",
        parameters: { type: "object", properties: {
          text: { type: "string", description: "The full text to type" },
          target: { type: "string", description: "Optional: the box to click first" },
        }, required: ["text"] },
      },
      show: (a) => `${a.target ? a.target + ": " : ""}${String(a.text || "").slice(0, 60)}`,
      extraHtml,
      run: async (a, s) => {
        onlyLocal();
        const text = String(a.text ?? "");
        if (!text.trim()) throw new Error("Nothing to type.");
        const target = String(a.target || "").trim();
        if (target) {
          const { shot, p } = await findSafe(s, target, "type into");
          await call("click", { ...at(shot, p), button: "left", count: 1 });
        }
        const res = await call("type", { text });
        return `Typed ${text.length} characters${target ? ` into "${target}"` : ""}${res.front_app ? ` in ${res.front_app}` : ""}.`;
      },
    };
    T.press_keys = {
      label: "Pressed keys",
      spec: {
        description: "Press a key or shortcut on the user's Mac, e.g. 'return', 'tab', 'escape', 'down', 'cmd+t', 'cmd+space' (Spotlight), 'cmd+tab' (back to the previous app). " +
          "Return is refused in chat and mail apps, since it sends.",
        parameters: { type: "object", properties: {
          keys: { type: "string", description: "The key or shortcut, e.g. 'cmd+a'" },
        }, required: ["keys"] },
      },
      show: (a) => a.keys || "",
      run: async (a) => {
        onlyLocal();
        const res = await call("key", { keys: String(a.keys || "") });
        return `Pressed ${res.pressed}${res.front_app ? ` in ${res.front_app}` : ""}.`;
      },
    };
    T.scroll_screen = {
      label: "Scrolled the screen",
      spec: {
        description: "Scroll the app in front on the user's Mac, or the part of it described in target.",
        parameters: { type: "object", properties: {
          direction: { type: "string", enum: ["up", "down", "left", "right"] },
          target: { type: "string", description: "Optional: what to scroll, e.g. 'the list of notes'" },
        }, required: ["direction"] },
      },
      show: (a) => `${a.direction || ""}${a.target ? " " + a.target : ""}`,
      extraHtml,
      run: async (a, s) => {
        onlyLocal();
        let where = {};
        const target = String(a.target || "").trim();
        if (target) {
          const shot = await picture();
          const p = await locate(shot, target);
          keepShot(s, shot, p.box);
          where = at(shot, p);
        }
        const res = await call("scroll", { ...where, direction: a.direction, amount: 5 });
        return `Scrolled ${a.direction}${res.front_app ? ` in ${res.front_app}` : ""}.`;
      },
    };
    api.addPrompt(" To use the user's Mac like a person, in any app (not just a browser_open window): look_at_screen to see it, then click_on_screen, type_on_screen, press_keys or scroll_screen, " +
      "and look_at_screen again to check. BOON itself is a Chrome tab, so first bring the app you need to the front: open_mac_app, or press_keys cmd+space, type_on_screen the app's name, press_keys return. " +
      "These refuse paying, sending, deleting, signing in, permissions and passwords, and stay out of Terminal and System Settings: if the task needs one of those, tell the user to do that step.");

    const style = document.createElement("style");
    style.textContent = ".step-shot { position: relative; margin-top: 8px; max-width: 320px; border-radius: 8px; overflow: hidden; border: 1px solid rgba(255,255,255,.12); }" +
      ".step-shot img { display: block; width: 100%; height: auto; }" +
      ".step-shot .shot-mark { position: absolute; border: 2px solid #ff8a3d; border-radius: 4px; box-shadow: 0 0 0 2px rgba(0,0,0,.35); pointer-events: none; }";
    document.head.appendChild(style);

    return {
      tools: ["look_at_screen", "click_on_screen", "type_on_screen", "press_keys", "scroll_screen"],
      // View the screen (the desktop icon's menu): the icon took the picture before BOON came to the front, so the
      // next look_at_screen uses that one instead of a picture of BOON itself.
      viewNext() { viewPending = true; },
      // The task is over: turn the icon's glow off now rather than after its timeout.
      taskEnded(task) {
        fetch(SCREEN + "done", { method: "POST", headers: { "Content-Type": "application/json", "X-BOON-Screen": "1" }, body: JSON.stringify({ task }) }).catch(() => {});
      },
    };
  };
})();
