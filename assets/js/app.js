/* router + wiring ---------------------------------------------------- */
import { state, loadIndex, getRelease, hostOf, mirrorHint } from "./lib/store.js";
import { renderHome, renderList, renderRelease, renderPeople, renderSettings, renderError, renderLoading, esc } from "./views/index.js";
import { settings, saveSettings, applySettings } from "./lib/settings.js";
import { icon } from "./lib/icons.js";

/* Load Material Web in parallel with data so a slow or blocked CDN never
   prevents app.js from booting or traps visitors on the splash screen. */
const MATERIAL_WAIT_MS = 4000;
const materialReady = import("./lib/material.js").catch((err) => {
  console.warn("Material Web failed to load; using fallback styles:", err);
  return null;
});
const waitForMaterial = () => Promise.race([
  materialReady,
  new Promise((resolve) => setTimeout(resolve, MATERIAL_WAIT_MS)),
]);

const BRAND = "alpha's trashdump";
const APP_HOSTS = new Set(["t.me", "telegram.me", "telegram.dog"]);

const $ = (id) => document.getElementById(id);
const root = $("app"), top = $("top"), topTitle = $("top-title"), backBtn = $("back");
const lb = $("lb"), lbTrack = $("lb-track"), lbCount = $("lb-count"), toastEl = $("toast");

let shots = [];
let toastTimer = 0;
let navDir = "none";
let titleIO = null;
/* in-app history, so Back walks the pages the visitor opened instead of leaving */
const trail = [location.hash || "#/"];
let popping = false;

/* ---- boot splash ----------------------------------------------------- */
/* The splash in index.html covers the page until the app has real content to
   show, then fades out. It is deliberately *not* dismissed on the loading
   state: that state is the slow thing the splash is covering up. */
const boot = $("boot");
let booted = false;

function dismissBoot() {
  if (booted || !boot) return;
  booted = true;
  document.documentElement.dataset.booted = "1";
  boot.dataset.out = "1";
  const instant = matchMedia("(prefers-reduced-motion: reduce)").matches;
  setTimeout(() => { boot.hidden = true; }, instant ? 0 : 200);
}

/* The splash draws its own bar because Material Web may not have arrived yet.
   The moment it has, the real component takes over - same size, same colours, so
   the hand-over is invisible and the site's only loading language is a Material
   Web indicator rather than a stand-in for one. */
async function realIndicator() {
  try { await customElements.whenDefined("md-linear-progress"); } catch { return; }
  const stand = boot?.querySelector(".boot__bar");
  if (!stand || booted) return;
  const real = document.createElement("md-linear-progress");
  real.indeterminate = true;
  real.setAttribute("aria-label", "Loading");
  stand.replaceWith(real);
  boot.dataset.indicator = "md-linear-progress";
}
realIndicator();

/* ---- helpers ------------------------------------------------------- */

function toast(msg) {
  toastEl.textContent = msg;
  toastEl.dataset.show = "1";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.dataset.show = "0"; }, 1800);
}
function setTitle(parts) { document.title = [...parts, BRAND].filter(Boolean).join(" — "); }
function lockScroll(on) { document.documentElement.style.overflow = on ? "hidden" : ""; }

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through to textarea copy */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;opacity:0;";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/* Material Web renders its own anchors inside a shadow root, so a
   composedPath() walk is the only way to see a link from here. */
function linkFrom(e) {
  for (const node of e.composedPath()) {
    if (node?.nodeType !== 1) continue;
    const href = node.getAttribute?.("href");
    if (!href) continue;
    try {
      const label = node.dataset?.label ||
                    node.querySelector?.('[slot="headline"]')?.textContent?.trim() ||
                    node.getAttribute?.("aria-label")?.trim() ||
                    "";
      return { raw: href, url: new URL(href, location.href), label };
    } catch { return null; }
  }
  return null;
}

function parseHash() {
  /* decodeURIComponent throws on a malformed escape (`#/r/100%`), which used to
     leave the page blank: guard it and treat the segment as literal text. */
  const seg = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean)
    .map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  if (!seg.length) return { view: "home" };
  if (seg[0] === "people") return { view: "people" };
  if (seg[0] === "settings") return { view: "settings" };
  if (seg[0] === "d" && seg[1]) return { view: "home", device: seg[1] };
  if (seg[0] === "r" && seg[1] && seg[2]) return { view: "release", device: seg[1], id: seg[2] };
  return { view: "home" };
}

function trackImage(img, onFail) {
  const done = () => { img.dataset.loaded = "1"; img.closest("button, figure")?.setAttribute("data-loaded", "1"); };
  if (img.complete) { img.naturalWidth > 0 ? done() : onFail?.(img); return; }
  img.addEventListener("load", done, { once: true });
  img.addEventListener("error", () => onFail?.(img), { once: true });
}

function watchTitle() {
  titleIO?.disconnect();
  const h1 = root.querySelector("h1");
  if (!h1) { document.body.dataset.scrolled = "1"; return; }
  titleIO = new IntersectionObserver(([e]) => {
    document.body.dataset.scrolled = e.isIntersecting ? "0" : "1";
    if (!e.isIntersecting) { toggleHelp(false); toggleSettings(false); }
  }, { rootMargin: `-${top.offsetHeight}px 0px 0px 0px` });
  titleIO.observe(h1);
}

/* ---- single-select chip sets ----------------------------------------- */

/* Exactly one chip in a set stays selected (device filter, accent picker).
   md-filter-chip toggles `selected` on its inner button and then re-dispatches
   the click, so this must NOT preventDefault: the component reverts that toggle
   *after* this handler runs, wiping the tick and the fill again. Let its toggle
   stand, force this chip back on, and single-select the set here. The click
   arrives twice (original + re-dispatch), so `active` makes the second a no-op. */
function singleSelect(set, onPick) {
  const chips = () => set.chips ?? [...set.querySelectorAll("md-filter-chip")];
  let active = chips().find((c) => c.selected || c.hasAttribute("selected")) ?? chips()[0];

  const sync = (chip) => {
    active = chip ?? chips().find((c) => c.selected || c.hasAttribute("selected")) ?? chips()[0];
  };

  set.addEventListener("click", (e) => {
    const chip = e.composedPath().find((n) => n?.tagName === "MD-FILTER-CHIP");
    if (!chip || chip.disabled || chip.softDisabled) return;
    chip.selected = true;
    chip.toggleAttribute("selected", true);
    chips().forEach((c) => {
      if (c !== chip) {
        c.selected = false;
        c.toggleAttribute("selected", false);
      }
    });
    if (chip === active) return;
    active = chip;
    onPick(chip);
  });

  return { sync };
}

function wireFilters(set, onChange) {
  return singleSelect(set, (chip) => {
    navigator.vibrate?.(5);
    onChange(chip.dataset.key, chip.dataset.href);
  });
}

/* ---- settings -------------------------------------------------------- */

let pageAccentsSelect = null;

function syncSettingsPage() {
  const sw = root.querySelector("#theme-switch");
  if (sw) {
    sw.selected = settings.theme === "dark";
    sw.toggleAttribute("selected", settings.theme === "dark");
    const ico = sw.closest("md-list-item")?.querySelector("md-icon[slot='start']");
    if (ico) ico.innerHTML = icon(settings.theme === "dark" ? "moon" : "sun", "ico ico--md");
  }
  const set = root.querySelector("#accents");
  if (set) {
    let activeChip = null;
    set.querySelectorAll("md-filter-chip").forEach((c) => {
      const on = c.dataset.accent === settings.accent;
      c.selected = on;
      c.toggleAttribute("selected", on);
      if (on) activeChip = c;
    });
    pageAccentsSelect?.sync(activeChip);
  }
}

function wireSettings() {
  const sw = root.querySelector("#theme-switch");
  sw?.addEventListener("change", () => {
    settings.theme = sw.selected ? "dark" : "light";
    saveSettings();
    const ico = sw.closest("md-list-item")?.querySelector("md-icon[slot='start']");
    if (ico) ico.innerHTML = icon(settings.theme === "dark" ? "moon" : "sun", "ico ico--md");
    syncSettingsPopup();
  });

  const set = root.querySelector("#accents");
  if (!set) { pageAccentsSelect = null; return; }
  pageAccentsSelect = singleSelect(set, (chip) => {
    settings.accent = chip.dataset.accent;
    saveSettings();
    syncSettingsPopup();
  });
  syncSettingsPage();
}

/* ---- views --------------------------------------------------------- */

function paint(html, view, title = BRAND) {
  document.body.dataset.view = view;
  document.body.dataset.scrolled = "0";
  document.body.dataset.nav = "none";
  topTitle.textContent = title;
  topTitle.setAttribute("translate", "no");
  topTitle.classList.add("notranslate");
  root.innerHTML = html;
  /* #retry is a plain button now, so it needs a handler here rather than an href */
  root.querySelector("#retry")?.addEventListener("click", () => location.reload());
  void root.offsetWidth;
  document.body.dataset.nav = navDir;
  navDir = "none";
  if (view === "home") wireHome();
  if (view === "release") wireRelease();
  if (view === "settings") wireSettings();
  watchTitle();
}

function wireHome() {
  const field = root.querySelector("#q");
  const list = root.querySelector("#list");
  const seg = root.querySelector("#seg");
  const clear = root.querySelector("#q-clear");
  if (!field || !list) return;
  const relist = () => { list.innerHTML = renderList(); };

  let debounce = 0;
  field.addEventListener("input", () => {
    state.query = field.value;
    if (clear) clear.hidden = !field.value;
    clearTimeout(debounce);
    debounce = setTimeout(relist, 120);
  });
  clear?.addEventListener("click", () => {
    state.query = ""; field.value = ""; clear.hidden = true; relist(); field.focus();
  });

  if (seg) wireFilters(seg, (key, href) => {
    if (state.device === key) return;
    state.device = key;
    history.replaceState(null, "", href);
    trail[trail.length - 1] = href;
    relist();
  });

  /* ROM row: quick press bump, then the page lifts in from the bottom */
  list.addEventListener("click", (e) => {
    const item = e.composedPath().find((n) => n?.tagName === "MD-LIST-ITEM");
    if (!item || e.button || e.metaKey || e.ctrlKey || e.shiftKey) return;
    navDir = "push";
    e.preventDefault();
    item.classList.add("cell--go");
    setTimeout(() => { location.hash = item.getAttribute("href"); }, 120);
  });
}

function wireRelease() {
  root.querySelector("#share")?.addEventListener("click", async () => {
    try {
      if (navigator.share) await navigator.share({ url: location.href, title: document.title });
      else { await navigator.clipboard.writeText(location.href); toast("Link copied"); }
    } catch (err) {
      if (err?.name !== "AbortError") toast("Could not copy");
    }
  });
  root.querySelectorAll("[data-shot]").forEach((btn) => btn.addEventListener("click", () => openLightbox(Number(btn.dataset.shot))));
  watchShots();
}

function watchShots() {
  const section = root.querySelector("[data-shots-section]");
  if (!section) return;
  const imgs = [...section.querySelectorAll("[data-shot-img]")];
  if (!imgs.length) return;
  /* Dead indices are remembered rather than spliced out of `shots`: the
     surviving thumbs keep their original data-shot index, so the lightbox still
     opens the screenshot the visitor tapped. */
  const dead = new Set();
  imgs.forEach((img) => trackImage(img, (bad) => {
    const btn = bad.closest("button"), i = Number(btn?.dataset.shot);
    if (Number.isInteger(i)) dead.add(i);
    btn?.remove();
    if (dead.size < imgs.length) return;
    section.querySelector(".shots")?.remove();
    section.querySelector("[data-shots-hint]")?.remove();
    const tpl = section.querySelector("[data-shots-fallback-tpl]");
    if (tpl) { section.append(tpl.content.cloneNode(true)); tpl.remove(); }
    else { const p = document.createElement("p"); p.className = "shots__hint"; p.textContent = "Screenshots unavailable."; section.append(p); }
  }));
}

async function route() {
  const finishBoot = async () => {
    if (!booted) await waitForMaterial();
    dismissBoot();
  };
  try {
    const r = parseHash();
    let idx = state.index;
    if (!idx) {
      paint(renderLoading(), "home");
      try { idx = await loadIndex(); }
      catch (err) { paint(renderError(err.message || String(err)), "home"); await finishBoot(); return; }
    }
    if (r.view === "people") {
      setTitle(["Maintainers"]); paint(renderPeople(), "people", "Maintainers"); window.scrollTo(0, 0); await finishBoot(); return;
    }
    if (r.view === "settings") {
      applySettings();
      setTitle(["Settings"]); paint(renderSettings(), "settings", "Settings"); window.scrollTo(0, 0); await finishBoot(); return;
    }
    if (r.view === "release") {
      const rel = getRelease(r.device, r.id);
      if (!rel) { location.replace("#/"); await finishBoot(); return; }
      shots = rel.screenshots;
      setTitle([rel.name]); paint(renderRelease(rel), "release", rel.name); window.scrollTo(0, 0); await finishBoot(); return;
    }
    state.device = r.device && idx.byCodename.has(r.device) ? r.device : "all";
    setTitle([]);
    paint(renderHome(), "home");
    await finishBoot();
  } catch (err) {
    console.error(err);
    paint(renderError(err.message || String(err)), "home");
    await finishBoot();
  }
}

/* ---- lightbox ------------------------------------------------------ */

function rollTo(el, text) {
  const prev = el.dataset.text ?? "";
  if (prev === text) return;
  el.dataset.text = text;
  const old = [...prev];
  el.innerHTML = [...text].map((c, i) => {
    if (old[i] === c) return `<span class="rl">${esc(c)}</span>`;
    const dir = old[i] == null || old[i] < c ? 1 : -1;
    return `<span class="rl rl--in" style="--dir:${dir}">${esc(c)}</span>`;
  }).join("");
}

let lbCloseTimer = 0;

function openLightbox(start) {
  const total = shots.length;
  if (!total) return;
  const at = Math.min(Math.max(Number(start) || 0, 0), total - 1);
  clearTimeout(lbCloseTimer);
  lb.dataset.closing = "0";
  lbTrack.innerHTML = shots.map((src, i) => `<figure><span class="lightbox__ph">${icon("image", "ico")}</span><img src="${esc(src)}" alt="Screenshot ${i + 1}" decoding="async"></figure>`).join("");
  lb.dataset.open = "1";
  lbCount.dataset.text = ""; lbCount.textContent = "";
  lockScroll(true);
  lbTrack.querySelectorAll("img").forEach((img) => trackImage(img, (bad) => {
    const fig = bad.closest("figure");
    if (!fig) return;
    fig.dataset.loaded = "1";
    fig.replaceChildren(Object.assign(document.createElement("p"), { textContent: "This image failed to load", className: "t-body-medium" }));
  }));
  requestAnimationFrame(() => { lbTrack.scrollLeft = at * lbTrack.clientWidth; updateLbCount(); });
}
function closeLightbox() {
  if (lb.dataset.open !== "1" || lb.dataset.closing === "1") return;
  lb.dataset.closing = "1";
  lbCloseTimer = setTimeout(() => {
    lb.dataset.open = "0";
    lb.dataset.closing = "0";
    lbTrack.innerHTML = "";
    lockScroll(false);
  }, 220);
}
function updateLbCount() {
  if (lb.dataset.open !== "1" || !lbTrack.clientWidth) return;
  const i = Math.round(lbTrack.scrollLeft / lbTrack.clientWidth);
  rollTo(lbCount, `${Math.min(i + 1, shots.length)} / ${shots.length}`);
}

/* ---- outbound-link alert (md-dialog) ------------------------------- */

const alertEl = $("alert"), alertTitle = $("alert-title"), alertMsg = $("alert-msg"),
      alertHost = $("alert-host"), alertGo = $("alert-go"), alertProgress = $("alert-progress");
const SITE_HOST = location.hostname.replace(/^www\./, "");
let pendingUrl = null, alertOpen = false, alertReady = false, alertTimer = 0;

/* how long the dialog shows its M3 loading indicator before the link opens */
const ALERT_HOLD = 400;

function describe(url, label) {
  if (APP_HOSTS.has(hostOf(url))) {
    if (url.includes("trashdumpchat")) {
      return {
        title: label || "Need help?",
        msg: "Join @trashdumpchat on Telegram for help, questions, and discussions with maintainers and users.",
        go: "Open Chat",
      };
    }
    return {
      title: label ? `Open ${label} in Telegram?` : "Open in Telegram?",
      msg: "This link needs the Telegram app. Without it you'll land on a login page instead of the file.",
      go: "Open",
    };
  }
  const name = label || mirrorHint(url);
  return {
    title: `Redirecting to ${name}`,
    msg: "Thank you for using alpha's trashdump. Read the flashing steps before you install, and enjoy the build.",
    go: "Continue",
  };
}

function openAlert(url, label) {
  if (typeof alertEl.show !== "function") {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  const d = describe(url, label);
  pendingUrl = url;
  alertTitle.textContent = d.title;
  alertMsg.textContent = d.msg;
  alertHost.textContent = url.replace(/^https?:\/\/(www\.)?/, "");
  alertGo.textContent = d.go;
  /* hold the link behind a short loading beat so nobody opens it by accident */
  alertReady = false;
  alertGo.disabled = true;
  alertProgress.hidden = false;
  clearTimeout(alertTimer);
  alertTimer = setTimeout(() => {
    alertReady = true;
    alertGo.disabled = false;
    alertProgress.hidden = true;
  }, ALERT_HOLD);
  alertOpen = true;
  lockScroll(true);
  alertEl.show();
}

alertEl.addEventListener("closed", () => {
  alertOpen = false; alertReady = false; pendingUrl = null;
  clearTimeout(alertTimer);
  lockScroll(false);
});
$("alert-cancel").addEventListener("click", () => alertEl.close("cancel"));
alertGo.addEventListener("click", () => {
  if (!alertReady) return;
  const url = pendingUrl;
  alertEl.close("go");
  if (url) window.open(url, "_blank", "noopener,noreferrer");
});

/* every link that leaves the site goes through the alert; un-upgraded internal
   Material buttons still navigate if the CDN failed to load. */
document.addEventListener("click", (e) => {
  if (e.button || e.metaKey || e.ctrlKey || e.shiftKey) return;
  const donateTrigger = e.composedPath().find((n) => n?.dataset?.donateOpen !== undefined);
  if (donateTrigger) {
    e.preventDefault();
    openDonate();
    return;
  }
  const link = linkFrom(e);
  if (!link) return;
  if (link.raw.startsWith("#")) {
    const host = e.composedPath().find((n) => n?.tagName?.startsWith("MD-") && n.getAttribute?.("href") === link.raw);
    if (host && !customElements.get(host.localName)) {
      e.preventDefault();
      location.hash = link.raw;
    }
    return;
  }
  if (!/^https?:$/.test(link.url.protocol)) return;
  if (link.url.hostname.replace(/^www\./, "") === SITE_HOST) return;
  e.preventDefault();
  openAlert(link.url.href, link.label);
});

/* ---- boot ---------------------------------------------------------- */

backBtn.addEventListener("click", (e) => {
  e.preventDefault();
  navDir = "pop";
  /* A counter of pushes was used before, so two pushes and one pop still sent
     Back out of the site. Walk the real trail instead, and treat Back on the
     home view as a no-op rather than letting href="#" rewrite the hash. */
  if (trail.length > 1) { popping = true; trail.pop(); history.back(); }
  else { popping = true; location.hash = "#/"; }
});
$("people-link")?.addEventListener("click", () => { navDir = "push"; });
applySettings();

/* ---- UPI donate dialog --------------------------------------------- */
const DONATE_UPI_B64 = "cHJhYWF0aWlpa0BwdHllcw==";
const donateDialog = $("donate-dialog"),
      donateFloat = $("donate-float"),
      donateFloatClose = $("donate-float-close"),
      donateUpiCard = $("donate-upi-card"),
      donateUpiEl = $("donate-upi-id"),
      donateCopyCardIcon = $("donate-copy-card-icon"),
      donateDust = $("donate-dust"),
      donateBtnDust = $("donate-btn-dust"),
      donateCopyBtn = $("donate-copy"),
      donateCopyBtnIcon = $("donate-copy-btn-icon"),
      donateCopyLabel = $("donate-copy-label");
let donateOpen = false, donateCopyTimer = 0, dustRaf = 0;

function dismissDonateFloat(hide = true) {
  if (!donateFloat) return;
  donateFloat.dataset.settled = "1";
  donateFloat.dataset.dismissed = hide ? "1" : "0";
  donateFloat.toggleAttribute("inert", hide);
  donateFloat.setAttribute("aria-hidden", String(hide));
}

donateFloat?.addEventListener("animationend", () => {
  if (donateFloat) donateFloat.dataset.settled = "1";
}, { once: true });

donateFloatClose?.addEventListener("click", (e) => {
  e.stopPropagation();
  dismissDonateFloat(true);
});

/* Lightweight vertical swipe-to-dismiss with spring snap-back (compositor-only). */
(() => {
  if (!donateFloat) return;
  let startY = 0, dy = 0, dragging = false, suppressClick = false;
  donateFloat.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1 || donateFloat.dataset.dismissed === "1") return;
    startY = e.touches[0].clientY;
    dy = 0;
    dragging = false;
  }, { passive: true });
  donateFloat.addEventListener("touchmove", (e) => {
    if (e.touches.length !== 1 || donateFloat.dataset.dismissed === "1") return;
    dy = e.touches[0].clientY - startY;
    if (!dragging) {
      if (Math.abs(dy) < 6) return;
      dragging = true;
      donateFloat.dataset.settled = "1";
      donateFloat.dataset.dragging = "1";
      donateFloat.style.transition = "none";
    }
    const offset = dy > 0 ? dy : dy * 0.25;
    donateFloat.style.transform = `translate3d(-50%, ${offset}px, 0)`;
  }, { passive: true });
  const endDrag = () => {
    if (donateFloat.dataset.dragging !== "1") return;
    delete donateFloat.dataset.dragging;
    donateFloat.style.transition = "";
    donateFloat.style.transform = "";
    if (dragging) {
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 120);
      if (dy > 28) dismissDonateFloat(true);
    }
  };
  donateFloat.addEventListener("touchend", endDrag, { passive: true });
  donateFloat.addEventListener("touchcancel", endDrag, { passive: true });
  donateFloat.addEventListener("click", (e) => {
    if (suppressClick) { e.stopImmediatePropagation(); e.preventDefault(); }
  }, true);
})();

function getDonateUpiId() {
  try { return atob(DONATE_UPI_B64); } catch { return ""; }
}

function clearDust() {
  if (dustRaf) { cancelAnimationFrame(dustRaf); dustRaf = 0; }
  donateDust?.getContext("2d")?.clearRect(0, 0, 192, 192);
  donateBtnDust?.getContext("2d")?.clearRect(0, 0, 160, 160);
}

function resetDonateIcon(el) {
  if (!el) return;
  el.style.transition = "";
  el.style.opacity = "";
  el.innerHTML = icon("copy", "ico ico--md");
}

function resetDonateCopy() {
  clearTimeout(donateCopyTimer);
  clearDust();
  if (donateCopyLabel) donateCopyLabel.textContent = "Copy UPI ID";
  resetDonateIcon(donateCopyBtnIcon);
  resetDonateIcon(donateCopyCardIcon);
}

function copyIconPoints(count, cx, cy, scale) {
  const segs = [
    [9, 9, 22, 9], [22, 9, 22, 22], [22, 22, 9, 22], [9, 22, 9, 9],
    [4, 15, 4, 4], [4, 4, 15, 4],
  ];
  return Array.from({ length: count }, (_, i) => {
    const [x1, y1, x2, y2] = segs[i % segs.length];
    const p = ((Math.floor(i / segs.length) + 0.5) / Math.ceil(count / segs.length));
    return [cx + (x1 + (x2 - x1) * p - 12) * scale, cy + (y1 + (y2 - y1) * p - 12) * scale];
  });
}

function playDustToHeart(iconEl, canvasEl, { scale = 2, startToken = "--md-sys-color-on-primary-container" } = {}) {
  clearDust();
  const showHeart = () => {
    if (!iconEl) return;
    iconEl.style.opacity = "";
    iconEl.style.transition = "";
    iconEl.innerHTML = icon("heart-fill", "ico ico--md donate-heart-pop");
  };
  const ctx = canvasEl?.getContext("2d");
  if (!ctx || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    showHeart();
    return;
  }
  const w = canvasEl.width, h = canvasEl.height, cx = w / 2, cy = h / 2;
  const cs = getComputedStyle(document.documentElement);
  const startCol = cs.getPropertyValue(startToken).trim() || "#fbdbcf";
  const heartColors = ["#ff4d6d", "#ff6b86", "#ff8fa3", "#ffb3c1"];
  const count = 72;
  const origins = copyIconPoints(count, cx, cy, scale);
  const specks = origins.map(([sx, sy], i) => {
    const a = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.12;
    const fillScale = i % 3 === 0 ? 0.65 + Math.random() * 0.25 : 1.05;
    const hx = 16 * Math.sin(a) ** 3;
    const hy = -(13 * Math.cos(a) - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a));
    const swirl = Math.atan2(sy - cy, sx - cx) + 0.8 + (Math.random() - 0.5) * 0.5;
    const r = (12 + Math.random() * 11) * scale;
    return {
      sx, sy,
      cx: cx + Math.cos(swirl) * r,
      cy: cy + Math.sin(swirl) * r,
      tx: cx + hx * 0.59 * scale * fillScale,
      ty: (cy + scale * 0.5) + hy * 0.59 * scale * fillScale,
      delay: Math.random() * 0.06,
      size: (0.75 + Math.random() * 0.95) * scale,
      heartColor: heartColors[i % heartColors.length],
    };
  });
  if (iconEl) {
    iconEl.style.transition = "opacity 45ms ease-out";
    iconEl.style.opacity = "0";
  }
  let popped = false;
  const start = performance.now();
  const dur = 300;
  const tick = (now) => {
    const elapsed = (now - start) / dur;
    ctx.clearRect(0, 0, w, h);
    for (const s of specks) {
      const t = Math.min(Math.max((elapsed - s.delay) / (1 - s.delay), 0), 1);
      if (t <= 0) continue;
      const u = 1 - (1 - t) ** 3;
      const inv = 1 - u;
      const x = inv * inv * s.sx + 2 * inv * u * s.cx + u * u * s.tx;
      const y = inv * inv * s.sy + 2 * inv * u * s.cy + u * u * s.ty;
      const alpha = t < 0.78 ? 1 : Math.max(0, (1 - t) / 0.22);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = t < 0.32 ? startCol : s.heartColor;
      ctx.beginPath();
      ctx.arc(x, y, s.size * (1 - u * 0.15), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    if (!popped && elapsed >= 0.72) { popped = true; showHeart(); }
    if (elapsed < 1) dustRaf = requestAnimationFrame(tick);
    else { ctx.clearRect(0, 0, w, h); dustRaf = 0; }
  };
  dustRaf = requestAnimationFrame(tick);
}

async function copyDonateUpi(target = "card") {
  const id = getDonateUpiId();
  if (!id) return;
  const ok = await copyText(id);
  if (!ok) { toast("Couldn't copy, select the UPI ID above"); return; }
  toast("UPI ID copied :)");
  resetDonateCopy();
  if (target === "btn") {
    if (donateCopyLabel) donateCopyLabel.textContent = "Copied!";
    playDustToHeart(donateCopyBtnIcon, donateBtnDust, { scale: 1.5, startToken: "--md-sys-color-on-primary" });
  } else {
    playDustToHeart(donateCopyCardIcon, donateDust, { scale: 2, startToken: "--md-sys-color-on-primary-container" });
  }
  clearTimeout(donateCopyTimer);
  donateCopyTimer = setTimeout(resetDonateCopy, 1800);
}

function openDonate() {
  toggleHelp(false);
  toggleSettings(false);
  const id = getDonateUpiId();
  if (donateUpiEl) donateUpiEl.textContent = id;
  if (typeof donateDialog?.show !== "function") {
    copyText(id).then((ok) => toast(ok ? `UPI ID copied: ${id}` : `UPI ID: ${id}`));
    return;
  }
  resetDonateCopy();
  donateOpen = true;
  lockScroll(true);
  donateDialog.show();
}

donateDialog?.addEventListener("closed", () => {
  donateOpen = false;
  resetDonateCopy();
  lockScroll(false);
});
$("donate-close")?.addEventListener("click", () => donateDialog?.close("close"));
donateCopyBtn?.addEventListener("click", () => copyDonateUpi("btn"));
donateUpiCard?.addEventListener("click", () => copyDonateUpi("card"));

/* Pure GPU open/close animations for md-dialog (avoids layout-heavy height morphs on old GPUs). */
customElements.whenDefined("md-dialog").then(() => {
  const springEase = globalThis.CSS?.supports?.("animation-timing-function", "linear(0, 1)")
    ? "linear(0, 0.0691, 0.2255, 0.4114, 0.5905, 0.7431, 0.8616, 0.9459, 1.0002, 1.0308, 1.0442, 1.0462, 1.0415, 1.0336, 1.0249, 1.0168, 1.0102, 1.0052, 1.0017, 0.9995, 0.9983, 0.9979, 0.9979, 0.9982, 1)"
    : "cubic-bezier(0.05, 0.7, 0.1, 1)";
  const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const openAnim = () => reduced() ? {} : {
    dialog: [[
      [{ opacity: 0, transform: "translate3d(0, 16px, 0) scale(0.95)" }, { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" }],
      { duration: 280, easing: springEase },
    ]],
    scrim: [[
      [{ opacity: 0 }, { opacity: 0.32 }],
      { duration: 200, easing: "linear" },
    ]],
  };
  const closeAnim = () => reduced() ? {} : {
    dialog: [[
      [{ opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" }, { opacity: 0, transform: "translate3d(0, 12px, 0) scale(0.95)" }],
      { duration: 180, easing: "cubic-bezier(0.3, 0, 1, 1)", fill: "forwards" },
    ]],
    scrim: [[
      [{ opacity: 0.32 }, { opacity: 0 }],
      { duration: 180, easing: "linear", fill: "forwards" },
    ]],
  };
  for (const dlg of [alertEl, donateDialog]) {
    if (!dlg) continue;
    dlg.getOpenAnimation = openAnim;
    dlg.getCloseAnimation = closeAnim;
  }
});

/* ---- help & settings popups --------------------------------------- */
const helpBtn = $("help-btn"), helpPopup = $("help-popup"),
      helpClose = $("help-popup-close"), helpGo = $("help-popup-go");

const settingsBtn = $("settings-btn"), settingsPopup = $("settings-popup"),
      settingsClose = $("settings-popup-close"),
      popupThemeSwitch = $("popup-theme-switch"),
      popupAccents = $("popup-accents");

let popupAccentsSelect = null;

function toggleHelp(open) {
  if (!helpPopup) return;
  const show = open ?? (helpPopup.dataset.open !== "1");
  if (show) toggleSettings(false);
  helpPopup.dataset.open = show ? "1" : "0";
  helpPopup.toggleAttribute("inert", !show);
  helpPopup.setAttribute("aria-hidden", String(!show));
  helpBtn?.setAttribute("aria-expanded", String(show));
}

function syncSettingsPopup() {
  if (popupThemeSwitch) {
    popupThemeSwitch.selected = settings.theme === "dark";
    popupThemeSwitch.toggleAttribute("selected", settings.theme === "dark");
  }
  if (popupAccents) {
    let activeChip = null;
    popupAccents.querySelectorAll("md-filter-chip").forEach((c) => {
      const on = c.dataset.accent === settings.accent;
      c.selected = on;
      c.toggleAttribute("selected", on);
      if (on) activeChip = c;
    });
    popupAccentsSelect?.sync(activeChip);
  }
}

function toggleSettings(open) {
  if (!settingsPopup) return;
  const show = open ?? (settingsPopup.dataset.open !== "1");
  if (show) {
    toggleHelp(false);
    syncSettingsPopup();
  }
  settingsPopup.dataset.open = show ? "1" : "0";
  settingsPopup.toggleAttribute("inert", !show);
  settingsPopup.setAttribute("aria-hidden", String(!show));
  settingsBtn?.setAttribute("aria-expanded", String(show));
}

helpBtn?.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleHelp();
});
helpClose?.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleHelp(false);
});
helpGo?.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleHelp(false);
  window.open("https://t.me/trashdumpchat", "_blank", "noopener,noreferrer");
});

settingsBtn?.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleSettings();
});
settingsClose?.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleSettings(false);
});

popupThemeSwitch?.addEventListener("change", () => {
  settings.theme = popupThemeSwitch.selected ? "dark" : "light";
  saveSettings();
  syncSettingsPage();
});

if (popupAccents) {
  popupAccentsSelect = singleSelect(popupAccents, (chip) => {
    settings.accent = chip.dataset.accent;
    saveSettings();
    syncSettingsPage();
  });
}
syncSettingsPopup();
materialReady.then(() => { syncSettingsPopup(); syncSettingsPage(); });

document.addEventListener("click", (e) => {
  if (helpPopup && helpPopup.dataset.open === "1" && !helpPopup.contains(e.target) && !helpBtn?.contains(e.target)) {
    toggleHelp(false);
  }
  if (settingsPopup && settingsPopup.dataset.open === "1" && !settingsPopup.contains(e.target) && !settingsBtn?.contains(e.target)) {
    toggleSettings(false);
  }
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (helpPopup && helpPopup.dataset.open === "1") { toggleHelp(false); return; }
    if (settingsPopup && settingsPopup.dataset.open === "1") { toggleSettings(false); return; }
    if (lb.dataset.open === "1") closeLightbox();
  }
  if (e.key === "Enter" && alertOpen && alertReady) alertGo.click();
});
$("lb-close").addEventListener("click", closeLightbox);
lb.addEventListener("click", (e) => { if (e.target === lb || e.target.tagName === "FIGURE") closeLightbox(); });
lbTrack.addEventListener("scroll", () => requestAnimationFrame(updateLbCount), { passive: true });

let resizeTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    watchTitle();
    if (lb.dataset.open === "1") {
      const i = Math.round(lbTrack.scrollLeft / (lbTrack.clientWidth || 1));
      lbTrack.scrollLeft = i * lbTrack.clientWidth; updateLbCount();
    }
  }, 80);
});

window.addEventListener("hashchange", () => {
  /* a Back we triggered has already popped the trail; if the visitor used the
     browser/hardware Back button to reach the previous entry, pop instead of pushing */
  const next = location.hash || "#/";
  if (popping) popping = false;
  else if (trail.length > 1 && trail[trail.length - 2] === next) {
    trail.pop();
    if (navDir === "none") navDir = "pop";
  } else if (trail[trail.length - 1] !== next) {
    trail.push(next);
    if (trail.length > 40) trail.shift();
  }
  if (helpPopup && helpPopup.dataset.open === "1") toggleHelp(false);
  if (settingsPopup && settingsPopup.dataset.open === "1") toggleSettings(false);
  if (lb.dataset.open === "1") closeLightbox();
  if (alertOpen) alertEl.close("nav");
  if (donateOpen) donateDialog?.close("nav");
  route();
});

route();