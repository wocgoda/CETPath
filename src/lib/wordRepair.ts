import type { DetailedLookupResult, StrictWordInfo } from "./dict";
import type { PdfWord } from "./papers";

export type TokenQuality = "normal" | "weak" | "invalid";

export interface WordRepairCandidate {
  kind: "merge" | "split" | "strip" | "shift";
  /** 单点可查的规范词；"split" 时为拼接后的展示名，具体词条在 parts 里 */
  query: string;
  label: string;
  parts?: string[];
}

export interface WordRepairPlan {
  /** 高置信且无歧义的自动拼合（例如 m+arked → marked，holidaym+akers → holidaymakers） */
  autoMerge: {
    word: string;
    rawSpanText: string;
    range: [number, number];
  } | null;
  /** 需要用户确认的候选（如 Im+provi+ng、cThey、ofAfrican、internalmedicine） */
  candidates: WordRepairCandidate[];
}

export interface WordRepairContext {
  tokens: string[];
  at: number;
  boxes?: PdfWord[] | null;
  sentence?: string;
}

export interface WordRepairDeps {
  lookupStrict: (word: string) => Promise<StrictWordInfo | null>;
  lookupDetailed?: (word: string) => Promise<DetailedLookupResult>;
}

const VALID_SINGLE_WORDS = new Set(["a", "i"]);

const PROTECTED_SOURCE_WORDS = new Set(["was"]);

export function classifyStrictToken(raw: string, info: StrictWordInfo | null): TokenQuality {
  if (!info) return "invalid";
  const clean = raw.trim();
  const lower = clean.toLowerCase();
  if (clean.length === 1) {
    // 只有单独成词的 a / 大写 I 算正常词；行内孤立小写 i（如 i + m + provi + ng）视作碎片
    if (lower === "a" || clean === "I") return "normal";
    return "weak";
  }
  if (PROTECTED_SOURCE_WORDS.has(lower)) return "normal";

  const head = info.entry.w;
  const hasExamTag = Boolean(info.entry.tags && info.entry.tags.length > 0);
  const freq = info.entry.f;

  // 词头全大写缩略词（如 IM）不应把混合大小写碎片 Im 算作普通词
  if (head.length >= 2 && head === head.toUpperCase() && !hasExamTag && clean !== head && clean !== head.toLowerCase()) {
    return "weak";
  }
  // 极低频专有名词或无考纲高频缺标词（如 Akers 30281、ty 39834、ings 30578、ons undefined）：保护原词但允许相邻碎片按强词拼合
  if (!hasExamTag && (freq === undefined || freq > 25000)) {
    return "weak";
  }
  return "normal";
}

/** 作为自动拼合的目标词，必须明确是常用词/考纲词，绝不自动并成生僻词（dowel、councilor、ings、foreach） */
export function isStrongMergeTarget(raw: string, info: StrictWordInfo | null): boolean {
  if (!info) return false;
  if (classifyStrictToken(raw, info) !== "normal") return false;
  const hasExamTag = Boolean(info.entry.tags && info.entry.tags.length > 0);
  const freq = info.entry.f;
  const maxUntaggedFreq = raw.trim().length >= 6 ? 20000 : 12000;
  return hasExamTag || (freq !== undefined && freq <= maxUntaggedFreq);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasPunctuationBetween(sentence: string | undefined, aText: string, bText: string): boolean {
  if (!sentence) return false;
  const re = new RegExp(`${escapeRe(aText)}\\s*[,.;:!?()[\\]"”’]+\\s*${escapeRe(bText)}`);
  return re.test(sentence);
}

function isAttachedSuffixInSentence(sentence: string | undefined, token: string): boolean {
  if (!sentence || token.length !== 1) return false;
  return new RegExp(`[0-9'’\\u0080-\\uFFFF]${escapeRe(token)}\\b`).test(sentence);
}

function hasArtifactBetweenInSentence(sentence: string | undefined, aText: string, bText: string): boolean {
  if (!sentence) return false;
  return new RegExp(`${escapeRe(aText)}[0-9'’\\u0080-\\uFFFF]+${escapeRe(bText)}`).test(sentence);
}

/**
 * 判断同页相邻两个词框是否属于同一视觉行且横向紧密相邻。
 * 结合行高比例容忍轻微重叠或略宽识别切分空隙，拒绝换行/跨栏/标点阻断。
 */
export function canPairTokenBoxes(a: PdfWord, b: PdfWord, sentence?: string): boolean {
  if (a[5] !== b[5]) return false;
  const ha = Math.max(a[4] - a[2], 4);
  const hb = Math.max(b[4] - b[2], 4);
  const overlapY = Math.min(a[4], b[4]) - Math.max(a[2], b[2]);
  if (overlapY < 0.35 * Math.min(ha, hb)) return false;
  if (b[1] < a[1] - 1) return false;
  const lineH = Math.max(ha, hb, 8);
  const gap = b[1] - a[3];
  if (gap < -0.55 * lineH || gap > 0.65 * lineH) return false;
  if (gap > 0.1 * lineH && hasPunctuationBetween(sentence, a[0], b[0])) return false;
  if (hasArtifactBetweenInSentence(sentence, a[0], b[0])) return false;
  return true;
}

function isGoodCompoundHalf(raw: string, info: StrictWordInfo | null): boolean {
  if (classifyStrictToken(raw, info) !== "normal" || !info) return false;
  if (raw.length < 2) return false;
  const hasTag = Boolean(info.entry.tags?.length);
  const freq = info.entry.f;
  return hasTag || (freq !== undefined && freq <= 25000);
}

/**
 * 解析卷面点词的坏词拼合与点击确认候选。
 * 仅对 PDF 卷面同页同行紧邻片段执行自动拼合；其余情况生成只读候选，由用户点选确认。
 */
export async function resolveWordClick(
  ctx: WordRepairContext | null,
  rawWord: string,
  deps: WordRepairDeps,
): Promise<WordRepairPlan> {
  const candidates: WordRepairCandidate[] = [];
  const seenCand = new Set<string>();
  const addCand = (c: WordRepairCandidate) => {
    const key = `${c.kind}:${c.query.toLowerCase()}:${c.parts?.join("+") ?? ""}`;
    if (!seenCand.has(key)) {
      seenCand.add(key);
      candidates.push(c);
    }
  };

  const strictCache = new Map<string, Promise<StrictWordInfo | null>>();
  let anyUnavailable = false;
  const checkStrict = (w: string) => {
    const k = w.trim();
    let p = strictCache.get(k);
    if (!p) {
      p = deps.lookupStrict(k).catch(() => {
        anyUnavailable = true;
        return null;
      });
      strictCache.set(k, p);
    }
    return p;
  };

  const qualityOf = async (w: string): Promise<{ info: StrictWordInfo | null; q: TokenQuality }> => {
    const info = await checkStrict(w);
    return { info, q: classifyStrictToken(w, info) };
  };

  // 1. 仅当带有同页 PDF 词框坐标时，检查覆盖点击位置的同行紧邻碎片拼合（支持最多 4~5 片连续断词如 i+m+provi+ng）
  let autoMerge: WordRepairPlan["autoMerge"] = null;
  if (ctx?.boxes && ctx.boxes.length === ctx.tokens.length && ctx.at >= 0 && ctx.at < ctx.tokens.length) {
    const { tokens, at, boxes, sentence } = ctx;
    // 先沿同行紧邻关系向外找连续邻居链，只为实际能紧邻配对的下标查严格词表
    let chainLo = at;
    while (chainLo > 0 && at - chainLo < 4 && canPairTokenBoxes(boxes[chainLo - 1], boxes[chainLo], sentence)) {
      chainLo--;
    }
    let chainHi = at;
    while (chainHi + 1 < tokens.length && chainHi - at < 4 && canPairTokenBoxes(boxes[chainHi], boxes[chainHi + 1], sentence)) {
      chainHi++;
    }

    const qualities = new Map<number, TokenQuality>();
    for (let i = chainLo; i <= chainHi; i++) {
      qualities.set(i, (await qualityOf(tokens[i])).q);
    }

    // 在整条紧邻链 [chainLo..chainHi] 内枚举所有合理子区间；>=4 字母作为主拼合候选，>=2 字母作边界证据（如 m+ay=may、w+e=we）
    if (!anyUnavailable) {
      type SpanItem = { start: number; end: number; merged: string; hit: StrictWordInfo };
      const allValidSpans: SpanItem[] = [];
      const allEvidenceSpans: SpanItem[] = [];
      for (let start = chainLo; start <= chainHi; start++) {
        for (let end = start + 1; end <= chainHi; end++) {
          const len = end - start + 1;
          if (len > 4) break;

          let chainOk = true;
          let hasBroken = false;
          for (let k = start; k <= end; k++) {
            if (qualities.get(k) !== "normal") hasBroken = true;
          }
          if (!hasBroken) continue;

          for (let k = start; k < end; k++) {
            const qa = qualities.get(k)!;
            const qb = qualities.get(k + 1)!;
            const singleWeakVsNormal =
              (tokens[k].length === 1 && qa === "weak" && qb === "normal") ||
              (tokens[k + 1].length === 1 && qb === "weak" && qa === "normal");
            if (singleWeakVsNormal) {
              const lh = Math.max(boxes[k][4] - boxes[k][2], boxes[k + 1][4] - boxes[k + 1][2], 8);
              const g = boxes[k + 1][1] - boxes[k][3];
              if (g > 0.15 * lh || isAttachedSuffixInSentence(sentence, tokens[k]) || isAttachedSuffixInSentence(sentence, tokens[k + 1])) {
                chainOk = false;
                break;
              }
            }
          }
          if (!chainOk) continue;

          const merged = tokens.slice(start, end + 1).join("");
          if (merged.length < 2 || /[-']/.test(merged)) continue;
          const info = await checkStrict(merged);
          if (anyUnavailable) break;
          if (isStrongMergeTarget(merged, info)) {
            const item = { start, end, merged, hit: info! };
            allEvidenceSpans.push(item);
            if (merged.length >= 4) {
              allValidSpans.push(item);
            }
          }
        }
        if (anyUnavailable) break;
      }

      // 保留所有合法长短候选（如 information 与 formation），绝不提前删掉完整词；仅识别是否越界吞并了独立正常词（如 m+ay + be -> maybe）
      const findAbsorbedInnerEvidence = (s: SpanItem): SpanItem | undefined => {
        const hasOtherNonNormal = (inner: SpanItem) => {
          for (let k = s.start; k <= s.end; k++) {
            if (k < inner.start || k > inner.end) {
              if (qualities.get(k) !== "normal") return true;
            }
          }
          return false;
        };
        const leftNormal =
          qualities.get(s.start) === "normal" &&
          allEvidenceSpans.find((inner) => inner.start > s.start && inner.end <= s.end && !hasOtherNonNormal(inner));
        if (leftNormal) return leftNormal;
        const rightNormal =
          qualities.get(s.end) === "normal" &&
          allEvidenceSpans.find((inner) => inner.start >= s.start && inner.end < s.end && !hasOtherNonNormal(inner));
        return rightNormal || undefined;
      };
      const coveringSpans = allValidSpans.filter((s) => s.start <= at && at <= s.end);

      if (!anyUnavailable && coveringSpans.length > 0) {
        if (coveringSpans.length === 1) {
          const only = coveringSpans[0];
          const clickedQ = qualities.get(at)!;
          const absorbedInner = findAbsorbedInnerEvidence(only);
          const otherBroken = Array.from({ length: only.end - only.start + 1 }, (_, d) => only.start + d).some(
            (idx) =>
              idx !== at &&
              (qualities.get(idx) === "invalid" || (tokens[idx].length === 1 && qualities.get(idx) === "weak")),
          );
          const leftInDisjoint = (idx: number) =>
            allEvidenceSpans.some((o) => o !== only && o.end < only.start && o.start <= idx && idx <= o.end);
          const rightInDisjoint = (idx: number) =>
            allEvidenceSpans.some((o) => o !== only && o.start > only.end && o.start <= idx && idx <= o.end);
          const brokenLeftOuter =
            only.start > chainLo && qualities.get(only.start - 1) !== "normal" && !leftInDisjoint(only.start - 1);
          const brokenRightOuter =
            only.end < chainHi && qualities.get(only.end + 1) !== "normal" && !rightInDisjoint(only.end + 1);
          const edgeGapRatio = (i: number, j: number) => {
            const lh = Math.max(boxes[i][4] - boxes[i][2], boxes[j][4] - boxes[j][2], 8);
            return (boxes[j][1] - boxes[i][3]) / lh;
          };
          // 若点中的是边界完整词（如 universities 后紧跟 say），而拟借用的邻片（es）已属于更强或跨词距的独立拼合（universities），保住原词并将跨界拼法降为候选
          const borrowedClaimedByOther =
            clickedQ === "normal" &&
            (at === only.start || at === only.end) &&
            (() => {
              const bLo = at === only.start ? at + 1 : only.start;
              const bHi = at === only.start ? only.end : at - 1;
              const pairGap = at === only.start ? edgeGapRatio(at, at + 1) : edgeGapRatio(at - 1, at);
              return allValidSpans.some(
                (o) =>
                  o !== only &&
                  !(o.start <= at && at <= o.end) &&
                  o.start <= bLo &&
                  bHi <= o.end &&
                  (o.merged.length > only.merged.length || (o.merged.length === only.merged.length && pairGap > 0.12)),
              );
            })();

          if (!absorbedInner && !brokenLeftOuter && !brokenRightOuter && !borrowedClaimedByOther && (clickedQ !== "normal" || otherBroken)) {
            autoMerge = {
              word: only.merged,
              rawSpanText: tokens.slice(only.start, only.end + 1).join(" "),
              range: [only.start, only.end],
            };
          } else {
            // 若因边界正常词存在短词证据而阻止了自动合并（如 m+ay+be 点 m），把 3+ 字母内部短词证据（may）也纳入候选
            if (absorbedInner && absorbedInner.merged.length >= 3 && absorbedInner.start <= at && at <= absorbedInner.end) {
              addCand({
                kind: "merge",
                query: absorbedInner.merged,
                label: `${absorbedInner.merged}（拼合 ${tokens.slice(absorbedInner.start, absorbedInner.end + 1).join("+")}）`,
              });
            }
            addCand({
              kind: "merge",
              query: only.merged,
              label: `${only.merged}（拼合 ${tokens.slice(only.start, only.end + 1).join("+")}）`,
            });
          }
        } else {
          // 同位置同时存在多个合法合并（如 information vs formation / Im+provi+ng）：排长跨度在先，全部转候选
          coveringSpans.sort((a, b) => b.end - b.start - (a.end - a.start));
          for (const s of coveringSpans) {
            addCand({
              kind: "merge",
              query: s.merged,
              label: `${s.merged}（${tokens.slice(s.start, s.end + 1).join("+")}）`,
            });
          }
        }
      }
    }
  }

  if (anyUnavailable) {
    return { autoMerge: null, candidates: [] };
  }
  if (autoMerge) {
    return { autoMerge, candidates };
  }

  // 2. 若未触发自动拼合，检查当前词的自身严格查词与默认兜底查词情况
  const ownDetail = deps.lookupDetailed
    ? await deps.lookupDetailed(rawWord)
    : { result: null, kind: (await checkStrict(rawWord)) ? "exact" : "miss" };
  const ownStrict = await qualityOf(rawWord);

  // 如果已有严格命中或像 iPhones / iPads 那样已经正确走通规则词形且没有相邻拼合歧义，不做多余干扰
  if (ownStrict.q === "normal") {
    return { autoMerge: null, candidates };
  }
  if (ownDetail.kind === "guessed" && candidates.length === 0) {
    // 只有明显为混合大小写品牌复数（如 iPads / iPhones）时直接保留原判断；若是 arked（周围无更优解且用户没别的问题）亦不强加噪声
    if (/^[a-z]+[A-Z][A-Za-z]*$/.test(rawWord)) {
      return { autoMerge: null, candidates };
    }
  }

  // 3. 边界 1 字母借还候选（如把前词尾字母粘到后词头，或后词首字母粘到前词尾）
  if (ctx?.boxes && ctx.boxes.length === ctx.tokens.length && ctx.at >= 0) {
    const { tokens, at, boxes, sentence } = ctx;
    const cur = tokens[at];
    const prev = at > 0 ? tokens[at - 1] : null;
    if (prev && canPairTokenBoxes(boxes[at - 1], boxes[at], sentence)) {
      if (prev.length >= 2) {
        const l1 = prev.slice(0, -1);
        const r1 = prev.slice(-1) + cur;
        if (isGoodCompoundHalf(l1, await checkStrict(l1)) && isGoodCompoundHalf(r1, await checkStrict(r1))) {
          addCand({ kind: "shift", query: r1, label: `${r1}（调整边界为 ${l1} / ${r1}）` });
        }
      }
      if (cur.length >= 3) {
        const l2 = prev + cur[0];
        const r2 = cur.slice(1);
        if (isGoodCompoundHalf(l2, await checkStrict(l2)) && isGoodCompoundHalf(r2, await checkStrict(r2))) {
          addCand({ kind: "shift", query: r2, label: `${r2}（调整边界为 ${l2} / ${r2}）` });
        }
      }
    }
    const next = at + 1 < tokens.length ? tokens[at + 1] : null;
    if (next && canPairTokenBoxes(boxes[at], boxes[at + 1], sentence)) {
      if (cur.length >= 2) {
        const l1 = cur.slice(0, -1);
        const r1 = cur.slice(-1) + next;
        if (isGoodCompoundHalf(l1, await checkStrict(l1)) && isGoodCompoundHalf(r1, await checkStrict(r1))) {
          addCand({ kind: "shift", query: l1, label: `${l1}（调整边界为 ${l1} / ${r1}）` });
        }
      }
      if (next.length >= 3) {
        const l2 = cur + next[0];
        const r2 = next.slice(1);
        if (isGoodCompoundHalf(l2, await checkStrict(l2)) && isGoodCompoundHalf(r2, await checkStrict(r2))) {
          addCand({ kind: "shift", query: l2, label: `${l2}（调整边界为 ${l2} / ${r2}）` });
        }
      }
    }
  }

  // 4. 小写前缀 + 大写真词（cThey vs ofAfrican vs goHenry）——仅作点选候选，绝不自动删前缀
  const camelMatch = rawWord.match(/^([a-z]{1,8})([A-Z][A-Za-z]{1,})$/);
  if (camelMatch && ownDetail.result === null) {
    const [, prefix, rest] = camelMatch;
    const preInfo = await checkStrict(prefix);
    const restInfo = await checkStrict(rest);
    if (restInfo && classifyStrictToken(rest, restInfo) === "normal") {
      if (preInfo && (prefix.length === 1 ? VALID_SINGLE_WORDS.has(prefix) : isGoodCompoundHalf(prefix, preInfo))) {
        addCand({ kind: "split", query: `${prefix} ${rest}`, label: `分开看：${prefix} + ${rest}`, parts: [prefix, rest] });
      } else if (prefix.length <= 2) {
        addCand({ kind: "strip", query: rest, label: `去掉前缀：${rest}` });
      }
    }
  }

  // 5. 无连字符的双词黏连（如 internalmedicine）：仅当原词完全未查到时尝试拆为两个高频真词
  if (ownDetail.result === null && rawWord.length >= 6 && !/[-']/.test(rawWord)) {
    const lower = rawWord.toLowerCase();
    for (let i = 2; i <= lower.length - 2; i++) {
      const a = lower.slice(0, i);
      const b = lower.slice(i);
      const aInfo = await checkStrict(a);
      if (!isGoodCompoundHalf(a, aInfo)) continue;
      const bInfo = await checkStrict(b);
      if (!isGoodCompoundHalf(b, bInfo)) continue;
      addCand({ kind: "split", query: `${a} ${b}`, label: `分开看：${a} + ${b}`, parts: [a, b] });
      break;
    }
  }

  return { autoMerge: null, candidates };
}
