import assert from "node:assert/strict";
import test from "node:test";

import {
  computeScrollFadeProgress,
  createUiPolish,
  resolveRevealOrigin,
  runThemeReveal,
  SCROLL_FADE_DISTANCE,
} from "./ui-polish.js";

test("computeScrollFadeProgress: 0 以下返回 0，超过阈值收敛为 1，中间按 0.05 量化", () => {
  assert.equal(computeScrollFadeProgress(0), 0);
  assert.equal(computeScrollFadeProgress(-10), 0);
  assert.equal(computeScrollFadeProgress(SCROLL_FADE_DISTANCE), 1);
  assert.equal(computeScrollFadeProgress(9999), 1);
  assert.equal(computeScrollFadeProgress(12), 0.5);
  assert.equal(computeScrollFadeProgress(6), 0.25);
});

test("resolveRevealOrigin: 鼠标点击用点击坐标，键盘/命令面板用元素中心或视口中心，半径覆盖最远角", () => {
  const fromPointer = resolveRevealOrigin({
    event: { clientX: 100, clientY: 200, detail: 1 },
    width: 1000,
    height: 800,
  });
  assert.equal(fromPointer.x, 100);
  assert.equal(fromPointer.y, 200);
  assert.equal(fromPointer.radius, Math.ceil(Math.hypot(900, 600)));

  const fromEl = resolveRevealOrigin({
    event: { clientX: 0, clientY: 0, detail: 0 },
    element: { getBoundingClientRect: () => ({ left: 400, top: 300, width: 80, height: 30 }) },
    width: 1000,
    height: 800,
  });
  assert.equal(fromEl.x, 440);
  assert.equal(fromEl.y, 315);

  const fromViewport = resolveRevealOrigin({ width: 1000, height: 800 });
  assert.equal(fromViewport.x, 500);
  assert.equal(fromViewport.y, 400);
});

test("runThemeReveal: 不支持 View Transition 或减弱动效时同步直通 apply()；支持时触发动画并在结束后清理类", async () => {
  let called = 0;
  assert.equal(runThemeReveal({ doc: null, apply: () => { called += 1; } }), false);
  assert.equal(called, 1);

  const classes = new Set();
  const animations = [];
  let resolveFinished;
  const finished = new Promise((r) => { resolveFinished = r; });
  const doc = {
    documentElement: {
      clientWidth: 1000,
      clientHeight: 800,
      classList: {
        add: (...xs) => { for (const x of xs) classes.add(x); },
        remove: (...xs) => { for (const x of xs) classes.delete(x); },
      },
      animate: (kf, opts) => { animations.push({ kf, opts }); },
    },
    startViewTransition(cb) {
      cb();
      return { ready: Promise.resolve(), finished };
    },
  };
  const winReduced = { matchMedia: () => ({ matches: true }), innerWidth: 1000, innerHeight: 800 };
  assert.equal(runThemeReveal({ doc, win: winReduced, apply: () => { called += 1; } }), false);
  assert.equal(called, 2);

  const winNormal = { matchMedia: () => ({ matches: false }), innerWidth: 1000, innerHeight: 800 };
  const ok = runThemeReveal({
    doc,
    win: winNormal,
    event: { clientX: 200, clientY: 100, detail: 1 },
    apply: () => { called += 1; },
  });
  assert.equal(ok, true);
  assert.equal(called, 3);
  assert.ok(classes.has("theme-transitioning"));
  assert.ok(classes.has("is-theme-reveal"));
  await Promise.resolve();
  assert.equal(animations.length, 1);
  assert.equal(animations[0].opts.pseudoElement, "::view-transition-new(root)");
  resolveFinished();
  await finished;
  await Promise.resolve();
  assert.equal(classes.has("theme-transitioning"), false);
  assert.equal(classes.has("is-theme-reveal"), false);
});

test("createUiPolish: 分段控件首次只设几何不动效，再次切换启用平滑滑动；滚动 24px 后不再重复写样式", () => {
  const props = new Map();
  const btn1 = { offsetLeft: 2, offsetTop: 2, offsetWidth: 50, offsetHeight: 24, pressed: true };
  const btn2 = { offsetLeft: 54, offsetTop: 2, offsetWidth: 64, offsetHeight: 24, pressed: false };
  const group = {
    dataset: {},
    style: { setProperty: (k, v) => props.set(k, v) },
    querySelector: (sel) => (sel.includes('aria-pressed="true"') ? (btn1.pressed ? btn1 : btn2) : null),
  };

  let scrollWrites = 0;
  const scrollProps = new Map();
  const scrollClasses = new Set(["log-stream"]);
  const scroller = {
    nodeType: 1,
    scrollTop: 0,
    dataset: {},
    classList: { contains: (c) => scrollClasses.has(c), add: (c) => scrollClasses.add(c) },
    matches: (sel) => sel === ".log-stream",
    style: {
      setProperty: (k, v) => { scrollWrites += 1; scrollProps.set(k, v); },
      removeProperty: (k) => { scrollWrites += 1; scrollProps.delete(k); },
    },
  };

  const doc = {
    querySelectorAll: (sel) => {
      if (sel.includes("us-segmented")) return [group];
      if (sel === ".log-stream") return [scroller];
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const polish = createUiPolish({ doc, win: null, raf: (fn) => { fn(); return 1; } });
  polish.syncSegmented(doc, { animate: false });
  assert.equal(group.dataset.segReady, "1");
  assert.equal(group.dataset.segAnimate, undefined, "首次测量不播入场滑动");
  assert.equal(props.get("--seg-x"), "2px");
  assert.equal(props.get("--seg-w"), "50px");

  btn1.pressed = false;
  btn2.pressed = true;
  polish.syncSegmented(doc, { animate: true });
  assert.equal(group.dataset.segAnimate, "1", "切换选项时启用滑动过渡");
  assert.equal(props.get("--seg-x"), "54px");
  assert.equal(props.get("--seg-w"), "64px");

  polish.syncScrollFade(scroller);
  assert.equal(scroller.dataset.scrolled, undefined);
  assert.equal(scrollWrites, 1, "首次 0 仅清理一次");

  scroller.scrollTop = 12;
  polish.syncScrollFade(scroller);
  assert.equal(scroller.dataset.scrolled, "1");
  assert.equal(scrollProps.get("--sf"), "0.5");

  scroller.scrollTop = 80;
  polish.syncScrollFade(scroller);
  const afterSaturated = scrollWrites;
  scroller.scrollTop = 400;
  polish.syncScrollFade(scroller);
  scroller.scrollTop = 900;
  polish.syncScrollFade(scroller);
  assert.equal(scrollWrites, afterSaturated, "超过 24px 继续翻旧日志零 DOM 写入");
});
