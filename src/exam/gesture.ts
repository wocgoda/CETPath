import { createContextMenuGuard, createPalmTracker, isPenEraserDown } from "./stylus";

/*
 * 卷面手势与手写笔共享状态：
 * - 双指缩放开始时通知每一页的笔记层停笔；
 * - 考场查词时间戳防止触屏随后的 click 重复查词；
 * - 手写笔接触/悬停状态、防掌触跟踪与侧键菜单拦截器供考场、外刊、笔记层协同。
 */
type Listener = () => void;
const pinchListeners = new Set<Listener>();
const stylusListeners = new Set<Listener>();
const penSignalListeners = new Set<Listener>();

export const palmTracker = createPalmTracker(400, 250);

export const gesture = {
  pinching: false,
  touchLookupAt: 0,
  penSeen: false,
  penDown: false,
  penPointerId: null as number | null,
  penHoverPage: null as number | null,
  penHoverErasing: false,
  penHoverAt: 0,
  penUpAt: 0,
};

export const sideMenuGuard = createContextMenuGuard();

let hoverTimer = 0;

function emitStylus() {
  for (const f of stylusListeners) f();
}

function emitPenSignal() {
  for (const f of penSignalListeners) f();
}

export function startPinch() {
  gesture.pinching = true;
  for (const f of pinchListeners) f();
}

export function endPinch() {
  gesture.pinching = false;
}

/** 双指缩放开始时调用（笔记层用来丢掉画了一半的笔迹） */
export function onPinchStart(f: Listener) {
  pinchListeners.add(f);
  return () => {
    pinchListeners.delete(f);
  };
}

export function onStylusChange(f: Listener) {
  stylusListeners.add(f);
  return () => {
    stylusListeners.delete(f);
  };
}

/** 收到可信笔信号（悬停或落笔）时通知考场撤掉等待中的手掌长按和误查词 */
export function onPenSignal(f: Listener) {
  penSignalListeners.add(f);
  return () => {
    penSignalListeners.delete(f);
  };
}

export function setPenHover(page: number | null, erasing: boolean, now = performance.now()) {
  if (typeof window !== "undefined") clearTimeout(hoverTimer);
  if (page !== null) {
    gesture.penSeen = true;
    gesture.penHoverAt = now;
    palmTracker.onPenHover(now);
    emitPenSignal();
    // 笔离开悬停区但未收到 pointerleave 时，约 400ms 后自动解除页面预激活以恢复手指原生滚动
    if (typeof window !== "undefined") {
      hoverTimer = window.setTimeout(() => {
        if (!gesture.penDown && gesture.penHoverPage !== null) setPenHover(null, false);
      }, 400);
    }
  } else {
    palmTracker.clearHover();
  }
  const changed = gesture.penHoverPage !== page || gesture.penHoverErasing !== erasing;
  gesture.penHoverPage = page;
  gesture.penHoverErasing = erasing;
  if (changed) emitStylus();
}

export function setPenContact(down: boolean, pointerId: number | null, now = performance.now()) {
  if (down) {
    gesture.penSeen = true;
    gesture.penDown = true;
    gesture.penPointerId = pointerId;
    palmTracker.onPenDown(pointerId ?? -1);
    emitPenSignal();
  } else {
    if (pointerId === null || gesture.penPointerId === pointerId) {
      gesture.penDown = false;
      gesture.penPointerId = null;
      gesture.penUpAt = now;
      palmTracker.onPenUp(pointerId, now);
    }
  }
  emitStylus();
}

export function isPenHoverActive(now = performance.now(), ttlMs = 400): boolean {
  return gesture.penHoverPage !== null && now - gesture.penHoverAt <= ttlMs;
}

export function isPenSideInput(e: {
  pointerType: string;
  button: number;
  buttons: number;
  clientX?: number;
  clientY?: number;
  nativeEvent?: object;
}): boolean {
  return isPenEraserDown(e);
}

export function clearStylusSession() {
  if (typeof window !== "undefined") clearTimeout(hoverTimer);
  const hadState = gesture.penDown || gesture.penHoverPage !== null || gesture.penHoverErasing;
  gesture.penDown = false;
  gesture.penPointerId = null;
  gesture.penHoverPage = null;
  gesture.penHoverErasing = false;
  palmTracker.reset();
  if (hadState) emitStylus();
}
