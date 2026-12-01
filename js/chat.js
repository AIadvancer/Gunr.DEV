/* =============================================================================
 * GUNR.DEV — chat.js
 * Floating "Ask gunr-gpt" launcher + chat panel. UI only: answers come from the
 * offline engine in js/assistant.js (GOS.gpt), which loads AFTER this file.
 * All user/answer text is written with textContent — never innerHTML.
 * ES5, no dependencies.
 * ========================================================================== */
(function () {
  "use strict";

  /* ---- 1. Shim the globals assistant.js expects (must run immediately) --- */
  var W = window;
  var util = W.GUNR_UTIL || {};
  W.GOS = W.GOS || {};
  W.GOS.util = W.GOS.util || { isSet: util.isSet || function (v) { return v != null && String(v).trim() !== ""; } };
  if (typeof W.GOS.profile !== "function") W.GOS.profile = function () { return W.PROFILE; };

  /* ---- 2. Config & helpers ---------------------------------------------- */
  var MAX_MSGS = 40, MAX_INPUT = 200, WORD_MS = 22, TYPING_MS = 350;
  var GREETING = "Hi! I'm gunr-gpt, a tiny assistant that runs in your browser and only knows what's on this page. Ask me about Gunnar.";
  var UNAVAILABLE = "gunr-gpt isn't available right now — the Contact section has everything.";
  var LOW_CONF = "Low confidence — I only know what's on this page.";
  var NS = "http://www.w3.org/2000/svg";

  var doc = document;
  var launcher, panel, log, chips, form, input, sendBtn, labelEl;
  var isOpen = false, busy = false, built = false, timers = [];

  function motion() { return !!(W.GUNR_MOTION && W.GUNR_MOTION.full); }
  function phone() { return W.matchMedia && W.matchMedia("(max-width: 859px)").matches; }
  function coarse() { return W.matchMedia && W.matchMedia("(pointer: coarse)").matches; }
  function later(fn, ms) { var t = setTimeout(fn, ms); timers.push(t); return t; }

  function el(tag, cls, text) {
    var n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  // Small sparkle icon (decorative).
  function sparkle(size) {
    var s = doc.createElementNS(NS, "svg");
    s.setAttribute("viewBox", "0 0 24 24");
    s.setAttribute("width", size);
    s.setAttribute("height", size);
    s.setAttribute("aria-hidden", "true");
    s.setAttribute("focusable", "false");
    s.setAttribute("class", "gpt-spark");
    var p = doc.createElementNS(NS, "path");
    p.setAttribute("d", "M12 2l1.9 6.1L20 10l-6.1 1.9L12 18l-1.9-6.1L4 10l6.1-1.9L12 2zm7 13l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z");
    p.setAttribute("fill", "currentColor");
    s.appendChild(p);
    return s;
  }

  function gpt() { return W.GOS && W.GOS.gpt && typeof W.GOS.gpt.answer === "function" ? W.GOS.gpt : null; }

  /* ---- 3. Build DOM (lazily, once) -------------------------------------- */
  function buildLauncher() {
    launcher = el("button", "gpt-launcher");
    launcher.type = "button";
    launcher.id = "gpt-launcher";
    launcher.setAttribute("aria-expanded", "false");
    launcher.setAttribute("aria-controls", "gpt-panel");
    launcher.appendChild(sparkle(16));
    launcher.appendChild(el("span", "gpt-launcher-text", "Ask gunr-gpt"));
    launcher.addEventListener("click", function () { isOpen ? close() : open(); });
    doc.body.appendChild(launcher);
  }

  function buildPanel() {
    if (built) return;
    built = true;
    panel = el("section", "gpt-panel");
    panel.id = "gpt-panel";
    panel.hidden = true;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "false");
    panel.setAttribute("aria-label", "Chat with gunr-gpt");

    // Header: sparkle, name, honesty label, close.
    var head = el("header", "gpt-head");
    head.appendChild(sparkle(18));
    var titles = el("div", "gpt-titles");
    titles.appendChild(el("div", "gpt-title", "gunr-gpt"));
    var g = gpt();
    labelEl = el("div", "gpt-label", (g && g.label) || "Runs entirely in your browser · not a real LLM");
    titles.appendChild(labelEl);
    head.appendChild(titles);
    var x = el("button", "gpt-close");
    x.type = "button";
    x.setAttribute("aria-label", "Close chat");
    x.textContent = "×";
    x.addEventListener("click", close);
    head.appendChild(x);

    // Message log.
    log = el("div", "gpt-log");
    log.setAttribute("role", "log");
    log.setAttribute("aria-live", "polite");
    log.tabIndex = 0;
    log.setAttribute("aria-label", "Conversation");

    // Suggestion chips.
    chips = el("div", "gpt-suggest");

    // Input form.
    form = el("form", "gpt-form");
    form.setAttribute("autocomplete", "off");
    input = el("input", "gpt-input");
    input.type = "text";
    input.name = "q";
    input.maxLength = MAX_INPUT;
    input.placeholder = "Ask about Gunnar…";
    input.setAttribute("aria-label", "Your question");
    input.setAttribute("enterkeyhint", "send");
    sendBtn = el("button", "gpt-send", "Send");
    sendBtn.type = "submit";
    form.appendChild(input);
    form.appendChild(sendBtn);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      ask(input.value);
    });

    panel.appendChild(head);
    panel.appendChild(log);
    panel.appendChild(chips);
    panel.appendChild(form);
    doc.body.appendChild(panel);

    addBot(GREETING, null, true);
    renderSuggestions();
  }

  // Starter questions: first 4 from the engine. Retries on open if engine was late.
  function renderSuggestions() {
    var g = gpt();
    var list = (g && g.suggestions && g.suggestions.slice(0, 4)) || [];
    if (g && g.label && labelEl) labelEl.textContent = g.label;
    chips.textContent = "";
    chips.hidden = !list.length;
    list.forEach(function (q) {
      var b = el("button", "gpt-chip", q);
      b.type = "button";
      b.addEventListener("click", function () { ask(q); });
      chips.appendChild(b);
    });
  }

  /* ---- 4. Messages ------------------------------------------------------ */
  function trim() {
    while (log.children.length > MAX_MSGS) log.removeChild(log.firstChild);
  }
  function toBottom() { log.scrollTop = log.scrollHeight; }

  function addUser(text) {
    var row = el("div", "gpt-msg gpt-msg-user");
    row.appendChild(el("div", "gpt-bubble", text));
    log.appendChild(row);
    trim(); toBottom();
  }

  // Adds a bot row; returns its bubble. `instant` skips nothing here — streaming is done by caller.
  function addBot(text, row0, noScroll) {
    var row = row0 || el("div", "gpt-msg gpt-msg-bot");
    var bubble = el("div", "gpt-bubble", text);
    row.appendChild(bubble);
    log.appendChild(row);
    trim();
    if (!noScroll) toBottom();
    return bubble;
  }

  function typingRow() {
    var row = el("div", "gpt-msg gpt-msg-bot gpt-typing-row");
    var b = el("div", "gpt-bubble gpt-typing");
    b.setAttribute("aria-label", "gunr-gpt is typing");
    for (var i = 0; i < 3; i++) b.appendChild(el("span", "gpt-dot"));
    row.appendChild(b);
    log.appendChild(row);
    toBottom();
    return row;
  }

  /* ---- 5. Action chips (cmds -> page actions) --------------------------- */
  function scrollToId(id) {
    var t = doc.getElementById(id);
    if (!t) return;
    if (phone()) close(true);
    t.scrollIntoView({ behavior: motion() ? "smooth" : "auto", block: "start" });
  }
  function clickAct(act) {
    var b = doc.querySelector('[data-act="' + act + '"]');
    if (b) b.click();
    return !!b;
  }
  function visible(id) {
    var t = doc.getElementById(id);
    if (!t || t.hidden) return false;
    var cs = W.getComputedStyle ? W.getComputedStyle(t) : null;
    return !(cs && cs.display === "none");
  }

  // Returns [{key,label,run}] for a command string, or [].
  function actionsFor(cmd) {
    var out = [];
    var scroll = function (key, label, id) {
      out.push({ key: key, label: label, run: function () { scrollToId(id); } });
    };
    var save = function () {
      out.push({ key: "save", label: "Save contact", run: function () {
        if (phone()) close(true);
        if (!clickAct("save")) scrollToId("contact");
      } });
    };
    switch (cmd) {
      case "contact": case "email": case "call": case "socials":
        scroll("contact", "Contact", "contact"); save(); break;
      case "vcard": save(); break;
      case "qr":
        out.push({ key: "qr", label: "Show QR", run: function () { clickAct("qr"); scrollToId("contact"); } }); break;
      case "share":
        out.push({ key: "share", label: "Share", run: function () { clickAct("share"); } }); break;
      case "experience": scroll("experience", "Experience", "work"); break;
      case "skills": scroll("skills", "Skills", "skills"); break;
      case "research":
        if (visible("research")) scroll("research", "Research", "research");
        else scroll("skills", "Skills", "skills");
        break;
      case "about": case "neofetch": case "welcome": case "help":
        scroll("about", "About", "about"); break;
    }
    return out;
  }

  function renderActions(row, cmds) {
    var seen = {}, wrap = el("div", "gpt-actions");
    (cmds || []).forEach(function (c) {
      actionsFor(String(c)).forEach(function (a) {
        if (seen[a.key]) return;
        seen[a.key] = true;
        var b = el("button", "gpt-chip gpt-act", a.label);
        b.type = "button";
        b.addEventListener("click", a.run);
        wrap.appendChild(b);
      });
    });
    if (wrap.children.length) row.appendChild(wrap);
  }

  /* ---- 6. Asking -------------------------------------------------------- */
  function setBusy(v) {
    busy = v;
    sendBtn.disabled = v;
    panel.setAttribute("aria-busy", v ? "true" : "false");
  }

  function ask(raw) {
    var q = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim().slice(0, MAX_INPUT);
    if (!q || busy) return;
    input.value = "";
    setBusy(true);
    addUser(q);
    var typing = typingRow();
    later(function () {
      if (typing.parentNode) typing.parentNode.removeChild(typing);
      var g = gpt(), res;
      if (!g) {
        res = { text: UNAVAILABLE, cmds: ["contact"], confidence: 1 };
      } else {
        try { res = g.answer(q); } catch (e) { res = null; }
        if (!res || !res.text) res = { text: UNAVAILABLE, cmds: ["contact"], confidence: 1 };
      }
      stream(res);
    }, motion() ? TYPING_MS : 0);
  }

  // Word-by-word reveal (instant without full motion), then chips / low-confidence note.
  function stream(res) {
    var row = el("div", "gpt-msg gpt-msg-bot");
    var bubble = addBot("", row);
    var words = String(res.text).split(/\s+/);
    var i = 0;
    function finish() {
      bubble.textContent = String(res.text);
      if (typeof res.confidence === "number" && res.confidence < 0.3) {
        row.appendChild(el("div", "gpt-note", LOW_CONF));
      }
      renderActions(row, res.cmds);
      setBusy(false);
      toBottom();
    }
    if (!motion()) { finish(); return; }
    (function step() {
      if (!isOpen && !panel.hidden) { /* closing hides panel; keep going harmlessly */ }
      i++;
      bubble.textContent = words.slice(0, i).join(" ");
      toBottom();
      if (i < words.length) later(step, WORD_MS); else finish();
    })();
  }

  /* ---- 7. Open / close -------------------------------------------------- */
  function open() {
    buildPanel();
    if (isOpen) return;
    if (!chips.children.length) renderSuggestions();
    isOpen = true;
    panel.hidden = false;
    doc.documentElement.classList.add("gpt-open");
    launcher.setAttribute("aria-expanded", "true");
    launcher.classList.add("gpt-show");
    toBottom();
    if (!coarse()) later(function () { input.focus(); }, 0);
  }

  function close(skipFocus) {
    if (!isOpen) return;
    isOpen = false;
    panel.hidden = true;
    doc.documentElement.classList.remove("gpt-open");
    launcher.setAttribute("aria-expanded", "false");
    if (skipFocus !== true) launcher.focus();
  }

  doc.addEventListener("keydown", function (e) {
    if ((e.key === "Escape" || e.key === "Esc") && isOpen) { e.preventDefault(); close(); }
  });

  /* ---- 8. Reveal launcher & init ---------------------------------------- */
  function init() {
    buildLauncher();
    var shown = false;
    function show() {
      if (shown) return;
      shown = true;
      launcher.classList.add("gpt-show");
      W.removeEventListener("scroll", onScroll);
    }
    // The hero already has an "Ask gunr-gpt" button in the training panel; the
    // floating one joins once the visitor scrolls past it.
    function onScroll() { if ((W.pageYOffset || 0) >= W.innerHeight * 0.6) show(); }
    W.addEventListener("scroll", onScroll, { passive: true });
    if (!doc.getElementById("hud-ask")) setTimeout(show, 2500);
    onScroll();

    if (/^#ask$/i.test(W.location.hash)) { show(); open(); }
    // The "Ask gunr-gpt" chip in the hero's training panel opens the same chat.
    var hudAsk = doc.getElementById("hud-ask");
    if (hudAsk) hudAsk.addEventListener("click", function () { if (!isOpen) open(); });
    W.addEventListener("hashchange", function () {
      if (/^#ask$/i.test(W.location.hash)) { show(); open(); }
    });
  }

  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", init);
  else init();
})();
