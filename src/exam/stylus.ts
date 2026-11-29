export interface PenPreset {
  color: string;
  size: number;
}

export const VALID_PEN_COLORS = ["red", "blue", "ink"] as const;
export const VALID_PEN_SIZES = [1.1, 1.8, 3] as const;
export const DEFAULT_EXAM_PEN: PenPreset = { color: "red", size: 1.8 };

export const PEN_ERASER_BIT = 32;
export const PEN_BARREL_BIT = 2;
export const PEN_CONTACT_BIT = 1;
export const PEN_SIDE_MASK = PEN_ERASER_BIT | PEN_BARREL_BIT;

export interface PointerLike {
  type?: string;
  pointerType: string;
  pointerId: number;
  button: number;
  buttons: number;
  pressure: number;
  clientX?: number;
  clientY?: number;
  nativeEvent?: object;
}

export interface NativeRawMotion {
  action?: string;
  tool?: string;
  bs?: number;
  bsText?: string;
  ab?: number;
  abText?: string;
  ageMs?: number;
}

export interface NativePenState {
  sideHeld?: boolean;
  hoverSide?: boolean;
  downSide?: boolean;
  downSeq?: number;
  nowMs?: number;
  downAgeMs?: number;
  /** [seq, side(0/1), cssX, cssY, eventTimeMs?, ageMs?] */
  recentDowns?: ReadonlyArray<readonly [number, number, number, number, number?, number?]>;
  raw?: NativeRawMotion;
}

export interface CetPathNativeBridge {
  getStateJson?: () => string;
  saveTextFile?: (filename: string, mime: string, text: string) => boolean | void;
  saveFileBase64?: (filename: string, mime: string, base64: string, share: boolean) => boolean | void;
  getAppInfoJson?: () => string;
  installAppUpdate?: (apkUrl: string, sha256: string, expectedVersionCode: number) => boolean;
}

const MAX_BRIDGE_DOWN_AGE_MS = 400;
const MAX_BRIDGE_FALLBACK_AGE_MS = 250;
const nativeDownCache = new WeakMap<object, boolean>();
const consumedDownSeqs = new Set<number>();
let minAllowedDownSeq = 0;

/** 读取原生 Android 壳注入的同步笔状态（普通浏览器下返回 null） */
export function readNativePenState(): NativePenState | null {
  const w = (globalThis as { window?: { __cetpathNativeBridge?: CetPathNativeBridge } }).window;
  const fn = w?.__cetpathNativeBridge?.getStateJson;
  if (typeof fn !== "function") return null;
  try {
    const raw = fn.call(w!.__cetpathNativeBridge);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as NativePenState) : null;
  } catch {
    return null;
  }
}

export function resetNativeDownTracking() {
  consumedDownSeqs.clear();
  minAllowedDownSeq = 0;
}

function recordConsumedSeq(seq: number) {
  consumedDownSeqs.add(seq);
  if (seq > minAllowedDownSeq) minAllowedDownSeq = seq;
  if (consumedDownSeqs.size > 32) {
    const oldest = consumedDownSeqs.values().next().value;
    if (oldest !== undefined) consumedDownSeqs.delete(oldest);
  }
}

function resolveItemAgeMs(
  eventTimeMs: unknown,
  explicitAgeMs: unknown,
  state: NativePenState,
): number {
  if (typeof explicitAgeMs === "number" && explicitAgeMs >= 0) return explicitAgeMs;
  if (typeof state.nowMs === "number" && typeof eventTimeMs === "number") {
    return Math.max(0, state.nowMs - eventTimeMs);
  }
  return 0;
}

function resolveBridgeDownSide(
  e: Pick<PointerLike, "clientX" | "clientY" | "nativeEvent">,
  state: NativePenState,
): boolean {
  const key = e.nativeEvent ?? (typeof e === "object" && e !== null ? e : null);
  if (key && nativeDownCache.has(key)) return nativeDownCache.get(key)!;

  let result = false;
  const queue = state.recentDowns;
  if (Array.isArray(queue) && queue.length > 0 && typeof e.clientX === "number" && typeof e.clientY === "number") {
    let bestSeq = -1;
    let bestSide = false;
    let bestDist = Infinity;
    for (const rawItem of queue) {
      if (!Array.isArray(rawItem) || rawItem.length < 4) continue;
      const [seq, side, x, y, eventTimeMs, explicitAgeMs] = rawItem;
      if (seq <= minAllowedDownSeq || consumedDownSeqs.has(seq)) continue;
      if (resolveItemAgeMs(eventTimeMs, explicitAgeMs, state) > MAX_BRIDGE_DOWN_AGE_MS) continue;
      const dist = Math.hypot(e.clientX - x, e.clientY - y);
      // 距离相当時优先选更新的 seq，防止邻近旧记录抢占
      if (dist <= 24 && (seq > bestSeq && dist <= bestDist + 4 || dist < bestDist - 4)) {
        bestDist = dist;
        bestSeq = seq;
        bestSide = side === 1;
      }
    }
    if (bestSeq >= 0) {
      recordConsumedSeq(bestSeq);
      result = bestSide;
    } else {
      const freshDown =
        Boolean(state.downSide) &&
        (typeof state.downSeq !== "number" || state.downSeq > minAllowedDownSeq) &&
        (state.downAgeMs === undefined || state.downAgeMs < 0 || state.downAgeMs <= MAX_BRIDGE_FALLBACK_AGE_MS);
      if (typeof state.downSeq === "number" && state.downSeq > minAllowedDownSeq) {
        recordConsumedSeq(state.downSeq);
      }
      result = Boolean(state.sideHeld || freshDown);
    }
  } else {
    const freshDown =
      Boolean(state.downSide) &&
      (typeof state.downSeq !== "number" || state.downSeq > minAllowedDownSeq) &&
      (state.downAgeMs === undefined || state.downAgeMs < 0 || state.downAgeMs <= MAX_BRIDGE_FALLBACK_AGE_MS);
    if (typeof state.downSeq === "number" && state.downSeq > minAllowedDownSeq) {
      recordConsumedSeq(state.downSeq);
    }
    result = Boolean(state.sideHeld || freshDown);
  }

  if (key) nativeDownCache.set(key, result);
  return result;
}

/** 校验并补全持久化笔设置；缺键或无效值回退到默认红笔和中粗 */
export function normalizePen(raw: unknown, fallback: PenPreset = DEFAULT_EXAM_PEN): PenPreset {
  if (!raw || typeof raw !== "object") return { ...fallback };
  const r = raw as { color?: unknown; size?: unknown };
  const color = typeof r.color === "string" && (VALID_PEN_COLORS as readonly string[]).includes(r.color) ? r.color : fallback.color;
  const size = typeof r.size === "number" && (VALID_PEN_SIZES as readonly number[]).includes(r.size) ? r.size : fallback.size;
  return { color, size };
}

/** 合并已存设置：缺键取默认值，保留用户显式保存的 false 等有效值 */
export function mergeSettingsWithDefaults<T extends Record<string, unknown>>(
  defaults: T,
  rows: ReadonlyArray<{ key: string; value: unknown }> | undefined,
): T {
  const out = { ...defaults } as Record<string, unknown>;
  for (const row of rows ?? []) {
    if (row.value !== undefined) out[row.key] = row.value;
  }
  if ("examPen" in out) {
    out.examPen = normalizePen(out.examPen, (defaults as { examPen?: PenPreset }).examPen ?? DEFAULT_EXAM_PEN);
  }
  return out as T;
}

/** 当前指针是否按住了 S Pen 侧键 / 橡皮位（仅看 buttons 位掩码或原生同步桥实时状态，不把释放瞬间的 button 误判成按下） */
export function hasPenSideButton(e: Pick<PointerLike, "pointerType" | "buttons">): boolean {
  if (e.pointerType !== "pen") return false;
  if ((e.buttons & PEN_SIDE_MASK) !== 0) return true;
  const st = readNativePenState();
  if (!st) return false;
  // 悬停状态下只认实时悬停/当前侧键位，绝不复用上一笔遗留的 downSide
  return (e.buttons & PEN_CONTACT_BIT) === 0 ? Boolean(st.hoverSide || st.sideHeld) : Boolean(st.sideHeld);
}

/** 在 pointerdown 接触瞬间判断本次落笔是否应作为侧键临时橡皮擦 */
export function isPenEraserDown(
  e: Pick<PointerLike, "pointerType" | "button" | "buttons" | "clientX" | "clientY" | "nativeEvent">,
): boolean {
  if (e.pointerType !== "pen") return false;
  if ((e.buttons & PEN_SIDE_MASK) !== 0) return true;
  if (e.button === 5 || e.button === 2) return true;
  const st = readNativePenState();
  return st ? resolveBridgeDownSide(e, st) : false;
}

/** 在 pointerdown 时决定本次落笔是否允许开始动作，以及锁定的临时动作模式 */
export type ResolvedPenAction = "none" | "side-eraser" | "tool";

export function resolvePenDownAction(
  e: Pick<PointerLike, "pointerType" | "button" | "buttons" | "clientX" | "clientY" | "nativeEvent">,
  opts: { tool: string; buttonEraser: boolean; autoInkInSelect: boolean },
): ResolvedPenAction {
  if (e.pointerType === "pen" && opts.buttonEraser && isPenEraserDown(e)) {
    // 选择模式下仅在开启提笔即写（或后续第二阶段启用）时允许直接用侧键擦；在显式手写工具下始终可用
    if (opts.tool !== "select" || opts.autoInkInSelect) return "side-eraser";
    return "none";
  }
  if (e.button !== 0) return "none";
  if (opts.tool === "select") {
    return e.pointerType === "pen" && opts.autoInkInSelect ? "tool" : "none";
  }
  return "tool";
}

/** 检测面板用：把事件序列里的单个 PointerEvent 转成中文判定 */
export function classifyPenProbe(e: PointerLike): string {
  const side = hasPenSideButton(e);
  if (e.pointerType !== "pen") return `${e.pointerType || "未知"} · ${e.type}`;
  if (e.type === "pointerdown") return side || e.button === 5 || e.button === 2 ? "侧键接触（触发橡皮）" : "普通笔尖接触";
  if (e.type === "pointerup") return "抬笔结束";
  if (e.type === "pointercancel") return "系统取消（pointercancel）";
  if (e.type === "contextmenu") return side ? "系统菜单（带侧键）" : "系统菜单（contextmenu）";
  const inContact = (e.buttons & PEN_CONTACT_BIT) !== 0;
  if (e.type === "pointermove" || e.type === "pointerover" || e.type === "pointerenter") {
    if (inContact) return side ? "侧键接触拖动" : "笔尖书写拖动";
    return side ? "悬停（按住侧键）" : "悬停（普通）";
  }
  if (e.type === "pointerleave" || e.type === "pointerout") return "离开区域";
  return side ? "笔事件（侧键）" : "笔事件";
}

/** 沿两点间按步长采样，保证快速扫过时不会跳过细笔迹 */
export function sampleSegment(ax: number, ay: number, bx: number, by: number, step = 2.5, maxSteps = 200): [number, number][] {
  const dist = Math.hypot(bx - ax, by - ay);
  if (dist <= step) return [[bx, by]];
  const count = Math.min(maxSteps, Math.ceil(dist / step));
  const out: [number, number][] = [];
  for (let i = 1; i <= count; i++) {
    const t = i / count;
    out.push([ax + (bx - ax) * t, ay + (by - ay) * t]);
  }
  return out;
}

/** 串行化异步任务队列：保证先结算待定点写入，再执行紧随其后的擦除或撤销 */
export function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

export interface SideMenuRecord {
  page: number | null;
  x: number;
  y: number;
  pointerId: number | null;
  at: number;
  consumed: boolean;
}

/** 侧键菜单拦截器：仅消费时间、页码、位置均匹配且期间没有新鼠标/触摸输入的 contextmenu */
export function createContextMenuGuard(windowMs = 1200, maxDistPx = 48) {
  let lastSide: SideMenuRecord | null = null;
  let lastOtherInputAt = -Infinity;

  return {
    recordSideGesture(rec: Omit<SideMenuRecord, "consumed">) {
      lastSide = { ...rec, consumed: false };
    },
    recordNonPenDown(at: number) {
      lastOtherInputAt = Math.max(lastOtherInputAt, at);
    },
    shouldConsume(evt: {
      page?: number | null;
      x: number;
      y: number;
      now: number;
      pointerType?: string;
      pointerId?: number | null;
      buttons?: number;
    }): boolean {
      if (evt.pointerType === "pen" && (evt.buttons === undefined || (evt.buttons & PEN_SIDE_MASK) !== 0)) {
        return true;
      }
      if (!lastSide || lastSide.consumed) return false;
      if (lastOtherInputAt > lastSide.at) return false;
      if (evt.now - lastSide.at > windowMs) return false;
      if (evt.page != null && lastSide.page != null && evt.page !== lastSide.page) return false;
      if (evt.pointerId != null && lastSide.pointerId != null && evt.pointerId !== lastSide.pointerId) return false;
      if (Math.hypot(evt.x - lastSide.x, evt.y - lastSide.y) > maxDistPx) return false;
      lastSide.consumed = true;
      return true;
    },
    reset() {
      lastSide = null;
      lastOtherInputAt = -Infinity;
    },
  };
}

/** 掌触保护跟踪器：笔下或悬停期间落下的触点记为手掌直至离开；冷却期内不封杀新手指的正常翻页滑动 */
export function createPalmTracker(hoverTtlMs = 400, tapCooldownMs = 250) {
  let penDown = false;
  let penPointerId: number | null = null;
  let penHoverAt = -Infinity;
  let penUpAt = -Infinity;
  const palmIds = new Set<number>();

  const isHovering = (now: number) => now - penHoverAt <= hoverTtlMs;

  return {
    onPenHover(now: number) {
      penHoverAt = now;
    },
    clearHover() {
      penHoverAt = -Infinity;
    },
    onPenDown(pointerId: number) {
      penDown = true;
      penPointerId = pointerId;
    },
    onPenUp(pointerId: number | null, now: number) {
      if (pointerId === null || penPointerId === pointerId) {
        penDown = false;
        penPointerId = null;
        penUpAt = now;
      }
    },
    /** 识别新的 touch 按下是否属于手掌（仅笔接触或有效悬停时落下的触点锁定为手掌） */
    onTouchDown(pointerId: number, now: number): { isPalm: boolean; inTapCooldown: boolean } {
      if (penDown || isHovering(now)) {
        palmIds.add(pointerId);
        return { isPalm: true, inTapCooldown: true };
      }
      return { isPalm: false, inTapCooldown: now - penUpAt <= tapCooldownMs };
    },
    /** 笔信号中途到达时把已经放上来的手掌触点纳管 */
    markAsPalm(pointerId: number) {
      palmIds.add(pointerId);
    },
    isPalm(pointerId: number) {
      return palmIds.has(pointerId);
    },
    onTouchEnd(pointerId: number) {
      palmIds.delete(pointerId);
    },
    canPinch(now: number) {
      return !penDown && !isHovering(now) && palmIds.size === 0;
    },
    reset() {
      penDown = false;
      penPointerId = null;
      penHoverAt = -Infinity;
      penUpAt = -Infinity;
      palmIds.clear();
    },
    get state() {
      return { penDown, penPointerId, palmCount: palmIds.size };
    },
  };
}
