// app/ui-polish.js —— 全站微动效与表面质感增强（零依赖、无常驻轮询、尊重 prefers-reduced-motion）：
//   1. 分段控件滑动胶囊（.us-segmented）：仅在元素自身写 --seg-* 自定义属性驱动 ::before，
//      不注入子 DOM（与 morphInnerHtml 100% 兼容），未测量前自动回退到静态选中底色。
//   2. 内部滚动区柔和消隐顶边（ScrollFade）：前 24px 滚动平滑淡入顶部 mask 消隐，
//      scrollTop=0 撤掉 mask（零合成层开销），scrollTop>=24 量化收敛后零 DOM 写入。
//   3. 简洁版主题切换点击原点扩散（View Transition API + 柔边圆形遮罩）：
//      不干扰星空/纸面版的日月天象过场；不支持或减弱动效时瞬间切换。

export const SEGMENTED_SELECTOR = ".us-segmented:not(.settings-skin-cards)";
export const SCROLL_FADE_SELECTORS = Object.freeze([
  ".log-stream",
  ".us-session-scroll",
  ".us-turn-scroll",
  ".settings-options",
  ".cmd-list",
  ".dialog-body",
  "#logBox",
]);
export const SCROLL_FADE_DISTANCE = 24;
export const THEME_REVEAL_DURATION_MS = 680;
const THEME_REVEAL_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";

// 纯函数：计算滚动进度（0..1，按 0.05 量化以在 24px 外实现零写入）。
export function computeScrollFadeProgress(scrollTop, distance = SCROLL_FADE_DISTANCE) {
  const top = Number(scrollTop) || 0;
  if (top <= 0 || !(distance > 0)) return 0;
  if (top >= distance) return 1;
  return Math.round((top / distance) * 20) / 20;
}

// 纯函数：解析点击或元素中心作为主题扩散原点，并计算到达最远视口角所需的半径。
export function resolveRevealOrigin({ event = null, element = null, width = 1280, height = 800 } = {}) {
  const w = Math.max(1, Number(width) || 1);
  const h = Math.max(1, Number(height) || 1);
  let x = w / 2;
  let y = h / 2;
  const isPointerEvent = event
    && typeof event.clientX === "number"
    && typeof event.clientY === "number"
    && ((Number(event.detail) || 0) > 0 || Boolean(event.pointerType));
  if (isPointerEvent) {
    x = event.clientX;
    y = event.clientY;
  } else if (typeof element?.getBoundingClientRect === "function") {
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      x = rect.left + rect.width / 2;
      y = rect.top + rect.height / 2;
    }
  }
  const cx = Math.min(Math.max(x, 0), w);
  const cy = Math.min(Math.max(y, 0), h);
  const radius = Math.hypot(Math.max(cx, w - cx), Math.max(cy, h - cy));
  return { x: Math.round(cx), y: Math.round(cy), radius: Math.ceil(radius) };
}

let themeRevealBusy = false;

/**
 * 简洁版深浅切换时的点击原点柔边扩散过场（View Transition API）。
 * 降级路径：无 startViewTransition / 减弱动效 / 上一次扩散尚未结束时同步直接 apply()。
 */
export function runThemeReveal({
  doc = typeof document !== "undefined" ? document : null,
  win = typeof window !== "undefined" ? window : null,
  event = null,
  element = null,
  apply = () => {},
  duration = THEME_REVEAL_DURATION_MS,
} = {}) {
  const reduced = Boolean(win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  const root = doc?.documentElement;
  if (!doc || !root || typeof doc.startViewTransition !== "function" || reduced || themeRevealBusy) {
    apply();
    return false;
  }

  const { x, y, radius } = resolveRevealOrigin({
    event,
    element,
    width: win?.innerWidth || root.clientWidth || 1280,
    height: win?.innerHeight || root.clientHeight || 800,
  });
  // 径向渐变在 72% 处开始羽化：终态直径放大到 radius / 0.72 * 2，确保最远角完全落入 100% 实心区。
  const finalSize = Math.ceil((radius / 0.72) * 2) + 32;
  const finalX = Math.round(x - finalSize / 2);
  const finalY = Math.round(y - finalSize / 2);

  themeRevealBusy = true;
  root.classList?.add("theme-transitioning", "is-theme-reveal");

  let transition = null;
  try {
    transition = doc.startViewTransition(() => {
      apply();
    });
  } catch {
    root.classList?.remove("theme-transitioning", "is-theme-reveal");
    themeRevealBusy = false;
    apply();
    return false;
  }

  const cleanup = () => {
    root.classList?.remove("theme-transitioning", "is-theme-reveal");
    themeRevealBusy = false;
  };

  Promise.resolve(transition?.ready).then(() => {
    if (typeof root.animate !== "function") return;
    try {
      root.animate(
        {
          maskPosition: [`${x}px ${y}px`, `${finalX}px ${finalY}px`],
          maskSize: ["0px 0px", `${finalSize}px ${finalSize}px`],
        },
        {
          duration,
          easing: THEME_REVEAL_EASING,
          pseudoElement: "::view-transition-new(root)",
          fill: "both",
        },
      );
    } catch {
      // 某些旧内核不支持伪元素 mask 动画时静默回退到无扩散切换
    }
  }).catch(() => {});

  Promise.resolve(transition?.finished).finally(cleanup);
  return true;
}

export function createUiPolish({
  doc = typeof document !== "undefined" ? document : null,
  win = typeof window !== "undefined" ? window : null,
  raf = (fn) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(fn) : setTimeout(fn, 0)),
} = {}) {
  const animatedGroups = new WeakSet();
  const groupGeom = new WeakMap();
  const scrollProgress = new WeakMap();
  const pendingGroups = new Map(); // group -> animate(boolean)
  let groupRaf = 0;
  let resizeRaf = 0;
  let observer = null;
  let bound = false;

  const isScrollFadeEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.classList?.contains("has-scroll-fade")) return true;
    if (typeof el.matches !== "function") return false;
    for (const sel of SCROLL_FADE_SELECTORS) {
      if (el.matches(sel)) return true;
    }
    return false;
  };

  function syncScrollFade(el) {
    if (!el || !el.style || !el.dataset) return;
    if (!el.classList?.contains("has-scroll-fade")) el.classList?.add("has-scroll-fade");
    const next = computeScrollFadeProgress(el.scrollTop, SCROLL_FADE_DISTANCE);
    if (scrollProgress.get(el) === next) return;
    scrollProgress.set(el, next);
    if (next <= 0) {
      delete el.dataset.scrolled;
      el.style.removeProperty?.("--sf");
    } else {
      el.dataset.scrolled = "1";
      el.style.setProperty?.("--sf", String(next));
    }
  }

  function syncAllScrollFades(root = doc) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    const seen = new Set();
    for (const sel of SCROLL_FADE_SELECTORS) {
      for (const el of root.querySelectorAll(sel)) {
        if (seen.has(el)) continue;
        seen.add(el);
        syncScrollFade(el);
      }
    }
  }

  function readGroupGeometry(group) {
    const btn = group?.querySelector?.('button[aria-pressed="true"]');
    if (!btn) return null;
    const w = btn.offsetWidth || 0;
    const h = btn.offsetHeight || 0;
    if (w <= 0 || h <= 0) return null;
    return { x: btn.offsetLeft || 0, y: btn.offsetTop || 0, w, h };
  }

  function writeGroupGeometry(group, geom, animate) {
    if (!group || !geom) return;
    const prev = groupGeom.get(group);
    const same = prev && prev.x === geom.x && prev.y === geom.y && prev.w === geom.w && prev.h === geom.h;
    if (same && group.dataset?.segReady === "1") return;
    groupGeom.set(group, geom);
    const canAnimate = animate && animatedGroups.has(group);
    if (canAnimate) group.dataset.segAnimate = "1";
    else delete group.dataset.segAnimate;
    group.style.setProperty("--seg-x", `${geom.x}px`);
    group.style.setProperty("--seg-y", `${geom.y}px`);
    group.style.setProperty("--seg-w", `${geom.w}px`);
    group.style.setProperty("--seg-h", `${geom.h}px`);
    group.dataset.segReady = "1";
    animatedGroups.add(group);
  }

  function flushGroups() {
    groupRaf = 0;
    const entries = [...pendingGroups.entries()];
    pendingGroups.clear();
    // 读写分离：先批量读完几何，再批量写变量，避免跨组强制重排
    const measured = entries.map(([group, animate]) => [group, readGroupGeometry(group), animate]);
    for (const [group, geom, animate] of measured) writeGroupGeometry(group, geom, animate);
  }

  function queueGroup(group, animate = false) {
    if (!group) return;
    const existing = pendingGroups.get(group);
    pendingGroups.set(group, Boolean(existing || animate));
    if (!groupRaf) groupRaf = raf(flushGroups);
  }

  function syncSegmented(root = doc, { animate = false } = {}) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    const groups = [...root.querySelectorAll(SEGMENTED_SELECTOR)];
    const measured = groups.map((group) => [group, readGroupGeometry(group)]);
    for (const [group, geom] of measured) writeGroupGeometry(group, geom, animate);
  }

  function onPointerDown(event) {
    const btn = event.target?.closest?.(`${SEGMENTED_SELECTOR} button`);
    if (!btn) return;
    const group = btn.closest?.(SEGMENTED_SELECTOR);
    // 动态渲染或刚从隐藏切出的分段控件：在 click 改写 aria-pressed 之前先无动画就位当前项，
    // 这样哪怕第一次点击也能从旧按钮丝滑滑到新按钮。
    if (group && !animatedGroups.has(group)) {
      writeGroupGeometry(group, readGroupGeometry(group), false);
    }
  }

  function onClick(event) {
    const btn = event.target?.closest?.(`${SEGMENTED_SELECTOR} button`);
    if (btn) {
      const group = btn.closest?.(SEGMENTED_SELECTOR);
      if (group) queueGroup(group, true);
      return;
    }
    const settingsCat = event.target?.closest?.("[data-settings-cat]");
    if (settingsCat) {
      raf(() => {
        const dlg = doc.getElementById?.("dlgSettings");
        if (dlg) {
          syncSegmented(dlg, { animate: false });
          syncAllScrollFades(dlg);
        }
      });
    }
  }

  function onScrollCapture(event) {
    const target = event.target;
    if (isScrollFadeEl(target)) syncScrollFade(target);
  }

  function onResize() {
    if (resizeRaf) return;
    resizeRaf = raf(() => {
      resizeRaf = 0;
      syncSegmented(doc, { animate: false });
    });
  }

  function bind() {
    if (bound || !doc) return;
    bound = true;
    syncAllScrollFades(doc);
    syncSegmented(doc, { animate: false });
    doc.addEventListener?.("pointerdown", onPointerDown, { passive: true });
    doc.addEventListener?.("click", onClick);
    doc.addEventListener?.("scroll", onScrollCapture, { capture: true, passive: true });
    win?.addEventListener?.("resize", onResize, { passive: true });
    if (typeof MutationObserver !== "undefined" && doc.body) {
      observer = new MutationObserver((records) => {
        for (const rec of records) {
          if (rec.attributeName !== "aria-pressed") continue;
          const btn = rec.target;
          if (btn?.getAttribute?.("aria-pressed") !== "true") continue;
          const group = btn.closest?.(SEGMENTED_SELECTOR);
          if (group) queueGroup(group, true);
        }
      });
      observer.observe(doc.body, { attributes: true, subtree: true, attributeFilter: ["aria-pressed"] });
    }
  }

  function destroy() {
    if (!bound) return;
    bound = false;
    doc?.removeEventListener?.("pointerdown", onPointerDown);
    doc?.removeEventListener?.("click", onClick);
    doc?.removeEventListener?.("scroll", onScrollCapture, { capture: true });
    win?.removeEventListener?.("resize", onResize);
    observer?.disconnect?.();
    observer = null;
  }

  return {
    bind,
    destroy,
    syncSegmented,
    syncScrollFade,
    syncAllScrollFades,
  };
}
