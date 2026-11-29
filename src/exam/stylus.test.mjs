// 手写笔与平板输入单测：node --test src/exam/stylus.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyPenProbe,
  createContextMenuGuard,
  createPalmTracker,
  createSerialQueue,
  DEFAULT_EXAM_PEN,
  hasPenSideButton,
  isPenEraserDown,
  mergeSettingsWithDefaults,
  normalizePen,
  resetNativeDownTracking,
  resolvePenDownAction,
  sampleSegment,
} from "./stylus.ts";
import { applyStrikeToggle, canToggleStrike, pointInBox } from "./choiceStrike.ts";

test("normalizePen：旧设置缺键或无效值回退到红笔中粗", () => {
  assert.deepEqual(normalizePen(undefined), DEFAULT_EXAM_PEN);
  assert.deepEqual(normalizePen(null), DEFAULT_EXAM_PEN);
  assert.deepEqual(normalizePen({ color: "purple", size: 99 }), DEFAULT_EXAM_PEN);
  assert.deepEqual(normalizePen({ color: "ink", size: 99 }), { color: "ink", size: 1.8 });
  assert.deepEqual(normalizePen({ color: "blue", size: 1.1 }), { color: "blue", size: 1.1 });
});

test("mergeSettingsWithDefaults：缺键取默认，显式 false 与笔设置保留", () => {
  const defaults = {
    examPen: DEFAULT_EXAM_PEN,
    stylusButtonEraser: true,
    stylusAutoDraw: false,
    stylusDoubleTapLookup: true,
  };
  const merged = mergeSettingsWithDefaults(defaults, [
    { key: "examPen", value: { color: "ink", size: 1.1 } },
    { key: "stylusButtonEraser", value: false },
  ]);
  assert.deepEqual(merged, {
    examPen: { color: "ink", size: 1.1 },
    stylusButtonEraser: false,
    stylusAutoDraw: false,
    stylusDoubleTapLookup: true,
  });
});

test("choiceStrike：已选/已判/已交卷禁止切换排除，未选项可切换且保留其他项", () => {
  assert.equal(canToggleStrike({ submitted: false, practice: false, chosen: undefined, key: "B" }), true);
  assert.equal(canToggleStrike({ submitted: false, practice: true, chosen: undefined, key: "B" }), true);
  assert.equal(canToggleStrike({ submitted: false, practice: false, chosen: "B", key: "B" }), false);
  assert.equal(canToggleStrike({ submitted: false, practice: true, chosen: "A", key: "B" }), false);
  assert.equal(canToggleStrike({ submitted: true, practice: false, chosen: undefined, key: "B" }), false);

  assert.deepEqual(applyStrikeToggle(["A"], "B"), ["A", "B"]);
  assert.deepEqual(applyStrikeToggle(["A", "B"], "B"), ["A"]);
  assert.deepEqual(applyStrikeToggle(["A"], "B", false), ["A"]);
  assert.equal(pointInBox(15, 15, { left: 10, right: 30, top: 10, bottom: 30 }), true);
  assert.equal(pointInBox(40, 15, { left: 10, right: 30, top: 10, bottom: 30 }), false);
});

test("侧键/橡皮位组合判定：兼容 buttons 32/2 与悬停不删除、松键不误删", () => {
  assert.equal(hasPenSideButton({ pointerType: "pen", buttons: 32 }), true);
  assert.equal(hasPenSideButton({ pointerType: "pen", buttons: 33 }), true);
  assert.equal(hasPenSideButton({ pointerType: "pen", buttons: 2 }), true);
  assert.equal(hasPenSideButton({ pointerType: "pen", buttons: 3 }), true);
  assert.equal(hasPenSideButton({ pointerType: "pen", buttons: 1 }), false);
  assert.equal(hasPenSideButton({ pointerType: "mouse", buttons: 2 }), false);

  // 释放侧键时 button 可能仍为 2/5，但 buttons 已为 0：hasPenSideButton 为 false，悬停/松键均不删
  assert.equal(hasPenSideButton({ pointerType: "pen", buttons: 0 }), false);
  assert.equal(isPenEraserDown({ pointerType: "pen", button: 5, buttons: 32 }), true);
  assert.equal(isPenEraserDown({ pointerType: "pen", button: 0, buttons: 33 }), true);
  assert.equal(isPenEraserDown({ pointerType: "pen", button: 2, buttons: 3 }), true);
  assert.equal(isPenEraserDown({ pointerType: "pen", button: 0, buttons: 1 }), false);

  assert.equal(
    resolvePenDownAction({ pointerType: "pen", button: 0, buttons: 33 }, { tool: "pen", buttonEraser: true, autoInkInSelect: false }),
    "side-eraser",
  );
  assert.equal(
    resolvePenDownAction({ pointerType: "pen", button: 0, buttons: 33 }, { tool: "pen", buttonEraser: false, autoInkInSelect: false }),
    "tool",
  );
  assert.equal(
    resolvePenDownAction({ pointerType: "pen", button: 0, buttons: 33 }, { tool: "select", buttonEraser: true, autoInkInSelect: false }),
    "none",
  );
  assert.equal(
    resolvePenDownAction({ pointerType: "pen", button: 0, buttons: 33 }, { tool: "select", buttonEraser: true, autoInkInSelect: true }),
    "side-eraser",
  );
  assert.equal(
    resolvePenDownAction({ pointerType: "pen", button: 0, buttons: 1 }, { tool: "select", buttonEraser: true, autoInkInSelect: true }),
    "tool",
  );
});

test("classifyPenProbe 与 sampleSegment：悬停/接触判定及快速扫过路径采样", () => {
  assert.equal(
    classifyPenProbe({ type: "pointermove", pointerType: "pen", pointerId: 1, button: 0, buttons: 32, pressure: 0 }),
    "悬停（按住侧键）",
  );
  assert.equal(
    classifyPenProbe({ type: "pointerdown", pointerType: "pen", pointerId: 1, button: 0, buttons: 33, pressure: 0.4 }),
    "侧键接触（触发橡皮）",
  );
  assert.equal(
    classifyPenProbe({ type: "pointerup", pointerType: "pen", pointerId: 1, button: 5, buttons: 0, pressure: 0 }),
    "抬笔结束",
  );
  const pts = sampleSegment(0, 0, 10, 0, 2.5);
  assert.equal(pts.length, 4);
  assert.deepEqual(pts[pts.length - 1], [10, 0]);
});

test("createContextMenuGuard：只消费一次同页邻近侧键菜单，鼠标右键和触摸后不误吞", () => {
  const guard = createContextMenuGuard(1200, 48);
  guard.recordSideGesture({ page: 2, x: 100, y: 200, pointerId: 7, at: 1000 });
  // 同页邻近、无类型上下文菜单：消费一次
  assert.equal(guard.shouldConsume({ page: 2, x: 110, y: 205, now: 1200 }), true);
  // 第二次不重复消费
  assert.equal(guard.shouldConsume({ page: 2, x: 110, y: 205, now: 1210 }), false);

  // 紧接着发生新的鼠标/触摸输入：即使时间很近也不误吞鼠标右键或手指长按
  guard.recordSideGesture({ page: 2, x: 100, y: 200, pointerId: 7, at: 2000 });
  guard.recordNonPenDown(2050);
  assert.equal(guard.shouldConsume({ page: 2, x: 100, y: 200, now: 2100 }), false);
});

test("createSerialQueue：待定点先结算再擦除，支持两次撤销/失败恢复/无命中不入栈", async () => {
  const enqueue = createSerialQueue();
  const db = new Set();
  const undoStack = [];
  let failNextRemove = false;

  const add = (id) =>
    enqueue(async () => {
      await new Promise((r) => setTimeout(r, 10));
      db.add(id);
      undoStack.push({ undo: async () => void db.delete(id), redo: async () => void db.add(id) });
    });
  const remove = (ids) =>
    enqueue(async () => {
      if (!ids.length) return;
      if (failNextRemove) {
        failNextRemove = false;
        throw new Error("disk full");
      }
      for (const id of ids) db.delete(id);
      undoStack.push({
        undo: async () => {
          for (const id of ids) db.add(id);
        },
        redo: async () => {
          for (const id of ids) db.delete(id);
        },
      });
    });

  // 1. 画点后立即擦点：共享待定写入并按顺序先加后删
  const pAdd = add("dot-1");
  const pDel = remove(["dot-1"]);
  await Promise.all([pAdd, pDel]);
  assert.equal(db.has("dot-1"), false);
  assert.equal(undoStack.length, 2);

  // 撤销一次恢复点，再撤销一次撤回点
  await undoStack.pop().undo();
  assert.equal(db.has("dot-1"), true);
  await undoStack.pop().undo();
  assert.equal(db.has("dot-1"), false);

  // 2. 删除失败：原点仍在存储中，不建删除撤销项
  await add("dot-2");
  failNextRemove = true;
  await assert.rejects(() => remove(["dot-2"]));
  assert.equal(db.has("dot-2"), true);
  assert.equal(undoStack.length, 1);

  // 3. 无命中不建删除项
  await remove([]);
  assert.equal(undoStack.length, 1);
});

test("createPalmTracker：书写期间锁定手掌直到离开，抬笔后允许新手指立刻滑动且不误触缩放", () => {
  const palm = createPalmTracker(400, 250);
  palm.onPenDown(10);

  // 书写期间落下的触点锁定为手掌，且禁止捏合清空笔画
  assert.deepEqual(palm.onTouchDown(20, 1000), { isPalm: true, inTapCooldown: true });
  assert.equal(palm.isPalm(20), true);
  assert.equal(palm.canPinch(1000), false);

  // 抬笔后：原手掌触点在离开前继续保持被保护，且此时仍不能捏合
  palm.onPenUp(10, 1100);
  assert.equal(palm.isPalm(20), true);
  assert.equal(palm.canPinch(1200), false);

  // 原手掌离开后，新手指（冷却期内）不会被锁成手掌，可立即滑动；过冷却期后也不再抑制点按
  palm.onTouchEnd(20);
  assert.equal(palm.canPinch(1250), true);
  assert.deepEqual(palm.onTouchDown(21, 1260), { isPalm: false, inTapCooldown: true });
  assert.equal(palm.isPalm(21), false);
  assert.deepEqual(palm.onTouchDown(22, 1600), { isPalm: false, inTapCooldown: false });
});

test("原生同步桥：清洗掉 Web buttons 后仍准确区分悬停、快点侧键擦与普通落笔", () => {
  const prevWindow = globalThis.window;
  let state = {
    sideHeld: false,
    hoverSide: true,
    downSide: false,
    downSeq: 0,
    recentDowns: [],
  };
  globalThis.window = {
    __cetpathNativeBridge: {
      getStateJson: () => JSON.stringify(state),
    },
  };
  try {
    resetNativeDownTracking();
    // 1. 悬停按侧键时，WebView 收到 buttons=0，仍可从实时悬停位识别橡皮预览
    assert.equal(hasPenSideButton({ pointerType: "pen", buttons: 0 }), true);

    // 2. 悬停松开侧键后，哪怕上一笔曾留有 downSide=true，悬停也不得误亮
    state = { sideHeld: false, hoverSide: false, downSide: true, downSeq: 1, recentDowns: [[1, 1, 100, 200]] };
    assert.equal(hasPenSideButton({ pointerType: "pen", buttons: 0 }), false);

    // 3. 同一 nativeEvent 被捕获阶段与气泡阶段连续读取两次，都按 seq=1 判定为侧键擦（不消耗下一笔）
    state = {
      sideHeld: false,
      hoverSide: false,
      downSide: false,
      downSeq: 2,
      recentDowns: [
        [1, 1, 100, 200],
        [2, 0, 140, 220],
      ],
    };
    const nativeEv1 = {};
    assert.equal(
      isPenEraserDown({ pointerType: "pen", button: 0, buttons: 1, clientX: 102, clientY: 198, nativeEvent: nativeEv1 }),
      true,
    );
    assert.equal(
      isPenEraserDown({ pointerType: "pen", button: 0, buttons: 1, clientX: 102, clientY: 198, nativeEvent: nativeEv1 }),
      true,
    );

    // 4. 紧接着的普通落笔 seq=2 坐标匹配后判定为普通书写，不被第一笔连带
    const nativeEv2 = {};
    assert.equal(
      resolvePenDownAction(
        { pointerType: "pen", button: 0, buttons: 1, clientX: 141, clientY: 220, nativeEvent: nativeEv2 },
        { tool: "pen", buttonEraser: true, autoInkInSelect: false },
      ),
      "tool",
    );

    // 5. seq=2 消费之后，即使再次回到旧坐标 (100,200) 也不能重新捡起遗留的 seq=1；过期 >400ms 的旧记录同样被丢弃
    state = {
      sideHeld: false,
      hoverSide: false,
      downSide: false,
      downSeq: 3,
      nowMs: 5000,
      downAgeMs: 10,
      recentDowns: [
        [1, 1, 100, 200, 4950, 50],
        [3, 0, 300, 300, 4990, 10],
      ],
    };
    assert.equal(
      isPenEraserDown({ pointerType: "pen", button: 0, buttons: 1, clientX: 100, clientY: 200, nativeEvent: {} }),
      false,
    );

    resetNativeDownTracking();
    state = {
      sideHeld: false,
      hoverSide: false,
      downSide: true,
      downSeq: 10,
      nowMs: 10000,
      downAgeMs: 600,
      recentDowns: [[10, 1, 200, 200, 9400, 600]],
    };
    assert.equal(
      isPenEraserDown({ pointerType: "pen", button: 0, buttons: 1, clientX: 200, clientY: 200, nativeEvent: {} }),
      false,
    );
  } finally {
    resetNativeDownTracking();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});
