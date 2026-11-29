/** 计算带防串音边界与呼吸垫片的单句起止播放时间 */
export function computePlayWindow(
  lines: readonly { start: number; end: number }[],
  pos: number,
  segStart: number,
  segEnd: number,
) {
  const cur = lines[pos];
  const prevEnd = pos > 0 ? Math.min(cur.start, lines[pos - 1].end) : Math.max(0, segStart);
  const nextStart = pos < lines.length - 1 ? Math.max(cur.end, lines[pos + 1].start) : segEnd;
  const playStart = Math.max(0, Math.max(prevEnd, cur.start - 0.08));
  const playEnd = Math.max(playStart, Math.min(nextStart, Math.max(cur.end + 0.2, cur.start + 0.65)));
  return { playStart, playEnd };
}
