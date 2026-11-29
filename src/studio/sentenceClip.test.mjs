import { test } from "node:test";
import assert from "node:assert/strict";
import { computePlayWindow } from "./playWindow.ts";

test("computePlayWindow：前句紧贴与后句零间隔时不越界串音", () => {
  const lines = [
    { start: 10.0, end: 14.5 },
    { start: 14.5, end: 18.2 },
    { start: 18.2, end: 21.0 },
  ];
  const mid = computePlayWindow(lines, 1, 0, 30);
  assert.equal(mid.playStart, 14.5);
  assert.equal(mid.playEnd, 18.2);
});

test("computePlayWindow：句间有空隙时保留呼吸垫片", () => {
  const lines = [
    { start: 10.0, end: 13.0 },
    { start: 14.0, end: 18.0 },
    { start: 19.0, end: 22.0 },
  ];
  const mid = computePlayWindow(lines, 1, 0, 30);
  assert.ok(Math.abs(mid.playStart - 13.92) < 1e-6);
  assert.ok(Math.abs(mid.playEnd - 18.2) < 1e-6);
});

test("computePlayWindow：短句紧贴下一句时不为满足最小时长而越界", () => {
  const lines = [
    { start: 3.0, end: 3.2 },
    { start: 3.2, end: 5.0 },
  ];
  const first = computePlayWindow(lines, 0, 0, 6);
  assert.equal(first.playStart, 2.92);
  assert.equal(first.playEnd, 3.2);
});
