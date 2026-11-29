// 卷面断词拼合与坏词纠错单测：node --test src/lib/wordRepair.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveWordClick } from "./wordRepair.ts";

function makeMockDeps(dict) {
  const toInfo = (w) => {
    const e = dict[w.toLowerCase()];
    if (!e) return null;
    return {
      query: w.toLowerCase(),
      lemma: (e.lemma ?? e.w).toLowerCase(),
      entry: { w: e.w, t: e.t, tags: e.tags, f: e.f },
      source: e.lemma ? "lemma" : "exact",
    };
  };
  return {
    lookupStrict: async (w) => toInfo(w),
    lookupDetailed: async (w) => {
      const strict = toInfo(w);
      if (strict) {
        return { result: { query: strict.query, lemma: strict.lemma, entry: strict.entry }, kind: strict.source };
      }
      // 模拟 guessBases 对 arked -> ark、iPads -> ipad、iPhones -> iphone 的行为
      const lower = w.toLowerCase();
      if (lower.endsWith("ed") && dict[lower.slice(0, -2)]) {
        const base = dict[lower.slice(0, -2)];
        return { result: { query: lower, lemma: base.w.toLowerCase(), entry: base }, kind: "guessed" };
      }
      if (lower.endsWith("s") && dict[lower.slice(0, -1)]) {
        const base = dict[lower.slice(0, -1)];
        return { result: { query: lower, lemma: base.w.toLowerCase(), entry: base }, kind: "guessed" };
      }
      return { result: null, kind: "miss" };
    },
  };
}

const TEST_DICT = {
  m: { w: "M", t: "字母 M", f: 4442 },
  ark: { w: "ark", t: "方舟", f: 11000 },
  marked: { w: "mark", lemma: "mark", t: "标记", tags: ["zk", "gk", "cet4"], f: 1200 },
  mark: { w: "mark", t: "标记", tags: ["zk", "gk", "cet4"], f: 1200 },
  akers: { w: "Akers", t: "艾克斯（人名）", f: 30281 },
  holidaymakers: { w: "holidaymaker", lemma: "holidaymaker", t: "度假者", f: 15078 },
  holidaymaker: { w: "holidaymaker", t: "度假者", f: 15078 },
  defrauded: { w: "defraud", lemma: "defraud", t: "欺诈", tags: ["cet6"], f: 14000 },
  says: { w: "say", lemma: "say", t: "说", tags: ["zk", "gk"], f: 22 },
  the: { w: "the", t: "这；那", tags: ["zk", "gk"], f: 1 },
  proving: { w: "prove", lemma: "prove", t: "证明", tags: ["zk", "gk"], f: 800 },
  improving: { w: "improve", lemma: "improve", t: "改善", tags: ["zk", "gk", "cet4"], f: 700 },
  im: { w: "IM", t: "即时通讯", f: 24105 },
  questions: { w: "question", lemma: "question", t: "问题", tags: ["zk", "gk"], f: 250 },
  ons: { w: "ons", t: "某些人名缩写" },
  on: { w: "on", t: "在……上", tags: ["zk", "gk"], f: 14 },
  conversation: { w: "conversation", t: "谈话", tags: ["zk", "gk", "cet4"], f: 1100 },
  iphone: { w: "iphone", t: "苹果手机", f: 17561 },
  ipad: { w: "ipad", t: "苹果平板", f: 18000 },
  they: { w: "they", t: "他们", tags: ["zk", "gk"], f: 18 },
  of: { w: "of", t: "……的", tags: ["zk", "gk"], f: 3 },
  african: { w: "African", t: "非洲的", tags: ["gk", "cet4"], f: 1203 },
  go: { w: "go", t: "去", tags: ["zk", "gk"], f: 35 },
  henry: { w: "Henry", t: "亨利", f: 2800 },
  internal: { w: "internal", t: "内部的", tags: ["gk", "cet4"], f: 2100 },
  medicine: { w: "medicine", t: "医学", tags: ["zk", "gk"], f: 1700 },
  this: { w: "this", t: "这", tags: ["zk", "gk"], f: 12 },
  study: { w: "study", t: "研究", tags: ["zk", "gk"], f: 220 },
  a: { w: "a", t: "一个", tags: ["zk", "gk"], f: 5 },
  way: { w: "way", t: "方法", tags: ["zk", "gk"], f: 80 },
  away: { w: "away", t: "离开", tags: ["zk", "gk"], f: 180 },
  f: { w: "F", t: "字母 F", f: 5000 },
  our: { w: "our", t: "我们的", tags: ["zk", "gk"], f: 40 },
  four: { w: "four", t: "四", tags: ["zk", "gk"], f: 184 },
  or: { w: "or", t: "或者", tags: ["zk", "gk"], f: 20 },
  each: { w: "each", t: "每个", tags: ["zk", "gk"], f: 90 },
  foreach: { w: "foreach", t: "遍历循环" },
  s: { w: "S", t: "字母 S", f: 5000 },
  and: { w: "and", t: "和", tags: ["zk", "gk"], f: 4 },
  sand: { w: "sand", t: "沙子", tags: ["zk", "gk", "cet4"], f: 2205 },
  was: { w: "was", t: "是（be 过去式）", f: 41040 },
  her: { w: "her", t: "她的", tags: ["zk", "gk"], f: 42 },
  washer: { w: "washer", t: "洗衣机；垫圈", tags: ["cet4"], f: 9800 },
  councilor: { w: "councilor", t: "议员", f: 25712 },
  council: { w: "council", t: "委员会", tags: ["cet4", "cet6", "ky"], f: 251 },
  feel: { w: "feel", t: "感觉", tags: ["zk", "gk", "ielts"], f: 134 },
  i: { w: "I", t: "我", tags: ["zk", "gk"], f: 11 },
  ings: { w: "ing", lemma: "ing", t: "某些缩写", f: 30578 },
  feelings: { w: "feeling", lemma: "feeling", t: "感情", tags: ["zk", "gk", "cet4"], f: 797 },
  ty: { w: "ty", t: "缩写", f: 39834 },
  quality: { w: "quality", t: "质量", tags: ["gk", "cet4", "ky"], f: 536 },
  do: { w: "do", t: "做", tags: ["zk", "gk"], f: 18 },
  w: { w: "W", t: "字母 W", f: 3079 },
  e: { w: "E", t: "字母 E", f: 3167 },
  l: { w: "L", t: "字母 L", f: 4865 },
  earn: { w: "earn", t: "赚得；赢得", tags: ["gk", "cet4"], f: 1305 },
  we: { w: "we", t: "我们", tags: ["zk", "gk"], f: 24 },
  learn: { w: "learn", t: "学习", tags: ["zk", "gk", "ielts"], f: 304 },
  dowel: { w: "dowel", t: "定位销", f: 24544 },
  children: { w: "child", lemma: "child", t: "孩子（复数）", tags: ["zk", "gk"], f: 112 },
  childrens: { w: "childrens", t: "错误无撇号复数", tags: ["zk"], f: 18000 },
  loth: { w: "loth", t: "不愿意的", tags: ["ielts"], f: 33209 },
  ay: { w: "ay", t: "赞成票", f: 17331 },
  may: { w: "may", t: "可能；五月", tags: ["zk", "gk", "ielts"], f: 83 },
  be: { w: "be", t: "是", tags: ["zk", "gk"], f: 2 },
  maybe: { w: "maybe", t: "也许", tags: ["zk", "gk"], f: 383 },
  f_gk: { w: "F", t: "字母 F", tags: ["gk"], f: 4238 },
  formation: { w: "formation", t: "形成；构造", tags: ["cet4", "cet6"], f: 2062 },
  information: { w: "information", t: "信息", tags: ["zk", "gk", "ielts"], f: 223 },
  col: { w: "col", t: "列；山坳", f: 6782 },
  lateral: { w: "lateral", t: "侧面的", tags: ["ky", "toefl", "ielts", "gre"], f: 7342 },
  collateral: { w: "collateral", t: "附随的；并行的", tags: ["toefl", "gre"], f: 10379 },
  em: { w: "EM", t: "媒体用毕符", f: 6683 },
  ployed: { w: "ploy", lemma: "ploy", t: "手段", tags: ["gre"], f: 9604 },
  employed: { w: "employ", lemma: "employ", t: "雇用；使用", tags: ["gk", "cet4", "cet6"], f: 1231 },
  fol: { w: "fol", t: "abbr. follow" },
  low: { w: "low", t: "低的", tags: ["zk", "gk", "gre"], f: 318 },
  lowed: { w: "low", lemma: "low", t: "低的", tags: ["zk", "gk", "gre"], f: 318 },
  follow: { w: "follow", t: "跟随", tags: ["zk", "gk", "cet4", "cet6"], f: 186 },
  followed: { w: "follow", lemma: "follow", t: "跟随", tags: ["zk", "gk", "cet4", "cet6"], f: 186 },
  abel: { w: "abel", t: "亚伯（人名）", f: 15957 },
  ling: { w: "ling", t: "鳕鱼；帚石南", f: 16771 },
  ill: { w: "ill", t: "生病的", tags: ["zk", "gk"], f: 1320 },
  lion: { w: "lion", t: "狮子", tags: ["zk", "gk"], f: 2500 },
  ti: { w: "Ti", t: "钛", f: 12000 },
  me: { w: "me", t: "我（宾格）", tags: ["zk", "gk"], f: 25 },
  time: { w: "time", t: "时间", tags: ["zk", "gk"], f: 30 },
  vi: { w: "VI", t: "六（罗马数字）", tags: ["gk"], f: 8000 },
  sit: { w: "sit", t: "坐", tags: ["zk", "gk"], f: 300 },
  visit: { w: "visit", t: "拜访；参观", tags: ["zk", "gk"], f: 450 },
  uni: { w: "uni", t: "大学（口语）", f: 28000 },
  universities: { w: "university", lemma: "university", t: "大学", tags: ["zk", "gk", "cet4"], f: 480 },
  say: { w: "say", t: "说；表明", tags: ["zk", "gk"], f: 22 },
  essay: { w: "essay", t: "文章；短文", tags: ["zk", "gk", "cet4"], f: 2400 },
  two: { w: "two", t: "二", tags: ["zk", "gk"], f: 70 },
  in: { w: "in", t: "在……里", tags: ["zk", "gk"], f: 6 },
  to: { w: "to", t: "向；去", tags: ["zk", "gk"], f: 7 },
  into: { w: "into", t: "进入", tags: ["zk", "gk"], f: 57 },
};

test("m + arked：点 m 或 arked 都自动拼合为 marked，不被 guessBases 的 ark 劫持", async () => {
  const deps = makeMockDeps(TEST_DICT);
  const boxes = [
    ["m", 99.0, 161.5, 106.6, 170.5, 7],
    ["arked", 106.6, 161.5, 129.5, 170.5, 7],
    ["and", 171.0, 161.5, 186.5, 170.5, 7],
  ];
  const tokens = boxes.map((b) => b[0]);

  const hitRight = await resolveWordClick({ tokens, at: 1, boxes }, "arked", deps);
  assert.equal(hitRight.autoMerge?.word, "marked");

  const hitLeft = await resolveWordClick({ tokens, at: 0, boxes }, "m", deps);
  assert.equal(hitLeft.autoMerge?.word, "marked");
});

test("holidaym + akers：点左右两半都自动拼合为 holidaymakers，而独立的 Akers 保持原词", async () => {
  const deps = makeMockDeps(TEST_DICT);
  const boxes = [
    ["defrauded", 139.5, 520.9, 186.6, 535.6, 9],
    ["holidaym", 193.3, 520.9, 242.0, 535.6, 9],
    ["akers", 243.8, 520.9, 270.6, 535.6, 9],
    ["says", 276.0, 520.9, 297.5, 535.6, 9],
  ];
  const tokens = boxes.map((b) => b[0]);

  const left = await resolveWordClick({ tokens, at: 1, boxes }, "holidaym", deps);
  const right = await resolveWordClick({ tokens, at: 2, boxes }, "akers", deps);
  assert.equal(left.autoMerge?.word, "holidaymakers");
  assert.equal(right.autoMerge?.word, "holidaymakers");

  const standaloneBoxes = [
    ["Sean", 100, 100, 120, 112, 1],
    ["Akers", 125, 100, 150, 112, 1],
  ];
  const standalone = await resolveWordClick({ tokens: ["Sean", "Akers"], at: 1, boxes: standaloneBoxes }, "Akers", deps);
  assert.equal(standalone.autoMerge, null);
});

test("Im + provi + ng：点 provi 或 ng 存在 proving/improving 歧义时，不武断替换，输出候选把 improving 排在首位", async () => {
  const deps = makeMockDeps(TEST_DICT);
  const boxes = [
    ["Im", 75.0, 39.0, 85.0, 48.5, 0],
    ["provi", 88.0, 39.0, 116.0, 48.5, 0],
    ["ng", 116.0, 39.0, 130.0, 48.5, 0],
  ];
  const res = await resolveWordClick({ tokens: ["Im", "provi", "ng"], at: 1, boxes }, "provi", deps);
  assert.equal(res.autoMerge, null);
  assert.deepEqual(
    res.candidates.map((c) => c.query),
    ["Improving", "proving"],
  );
});

test("questi + ons 与 conversati + on：同行紧邻碎片拼合为完整词，而正常词对 a way 不误并成 away", async () => {
  const deps = makeMockDeps(TEST_DICT);
  const qBoxes = [
    ["four", 177.5, 133.5, 196.5, 142.5, 5],
    ["questi", 199.5, 133.5, 225.5, 142.5, 5],
    ["ons", 225.5, 133.5, 240.4, 142.5, 5],
  ];
  assert.equal((await resolveWordClick({ tokens: ["four", "questi", "ons"], at: 1, boxes: qBoxes }, "questi", deps)).autoMerge?.word, "questions");

  const cBoxes = [
    ["the", 197.5, 191.5, 210.5, 200.5, 9],
    ["conversati", 213.5, 191.5, 267.5, 200.5, 9],
    ["on", 271.0, 191.5, 277.2, 200.5, 9],
  ];
  assert.equal((await resolveWordClick({ tokens: ["the", "conversati", "on"], at: 2, boxes: cBoxes }, "on", deps)).autoMerge?.word, "conversation");

  const normalBoxes = [
    ["a", 100, 100, 105, 110, 1],
    ["way", 108, 100, 125, 110, 1],
  ];
  assert.equal((await resolveWordClick({ tokens: ["a", "way"], at: 1, boxes: normalBoxes }, "way", deps)).autoMerge, null);
});

test("大小写反例：iPads/iPhones 不删前缀；ofAfrican/goHenry 分开看；cThey 给去前缀候选；internalmedicine 分开看", async () => {
  const deps = makeMockDeps(TEST_DICT);
  const ipadRes = await resolveWordClick(null, "iPads", deps);
  assert.equal(ipadRes.autoMerge, null);
  assert.equal(ipadRes.candidates.length, 0);

  const iphoneRes = await resolveWordClick(null, "iPhones", deps);
  assert.equal(iphoneRes.autoMerge, null);
  assert.equal(iphoneRes.candidates.length, 0);

  const ofAfrican = await resolveWordClick(null, "ofAfrican", deps);
  assert.equal(ofAfrican.autoMerge, null);
  assert.equal(ofAfrican.candidates[0]?.kind, "split");
  assert.deepEqual(ofAfrican.candidates[0]?.parts, ["of", "African"]);

  const goHenry = await resolveWordClick(null, "goHenry", deps);
  assert.equal(goHenry.autoMerge, null);
  assert.equal(goHenry.candidates[0]?.kind, "split");
  assert.deepEqual(goHenry.candidates[0]?.parts, ["go", "Henry"]);

  const cThey = await resolveWordClick(null, "cThey", deps);
  assert.equal(cThey.autoMerge, null);
  assert.equal(cThey.candidates[0]?.kind, "strip");
  assert.equal(cThey.candidates[0]?.query, "They");

  const internalMed = await resolveWordClick(null, "internalmedicine", deps);
  assert.equal(internalMed.autoMerge, null);
  assert.equal(internalMed.candidates[0]?.kind, "split");
  assert.deepEqual(internalMed.candidates[0]?.parts, ["internal", "medicine"]);
});

test("边界字母移位：thiss + tudy 在同句紧邻时给出 this / study 候选", async () => {
  const deps = makeMockDeps(TEST_DICT);
  const boxes = [
    ["thiss", 100, 100, 120, 110, 1],
    ["tudy", 121, 100, 140, 110, 1],
  ];
  const res = await resolveWordClick({ tokens: ["thiss", "tudy"], at: 1, boxes }, "tudy", deps);
  assert.equal(res.candidates[0]?.kind, "shift");
  assert.equal(res.candidates[0]?.query, "study");
});

test("抽查反例回归：f+our 紧贴拼合为 four，但 1960s and 的 s+and 不误并成 sand，f+or+each 不误并成 foreach", async () => {
  const deps = makeMockDeps(TEST_DICT);
  const fourBoxes = [
    ["f", 306.0, 407.5, 312.8, 421.0, 1],
    ["our", 311.0, 407.5, 324.3, 421.0, 1],
  ];
  assert.equal((await resolveWordClick({ tokens: ["f", "our"], at: 0, boxes: fourBoxes }, "f", deps)).autoMerge?.word, "four");
  assert.equal((await resolveWordClick({ tokens: ["f", "our"], at: 1, boxes: fourBoxes }, "our", deps)).autoMerge?.word, "four");

  const sandBoxes = [
    ["s", 399.8, 422.3, 405.0, 434.5, 1],
    ["and", 408.2, 422.3, 424.1, 434.5, 1],
  ];
  const sandRes = await resolveWordClick(
    { tokens: ["s", "and"], at: 1, boxes: sandBoxes, sentence: "between the 1960s and 1980s" },
    "and",
    deps,
  );
  assert.equal(sandRes.autoMerge, null);

  const foreachBoxes = [
    ["f", 100.0, 100.0, 104.0, 112.0, 1],
    ["or", 104.2, 100.0, 114.0, 112.0, 1],
    ["each", 118.0, 100.0, 138.0, 112.0, 1],
  ];
  const foreachRes = await resolveWordClick({ tokens: ["f", "or", "each"], at: 1, boxes: foreachBoxes }, "or", deps);
  assert.notEqual(foreachRes.autoMerge?.word, "foreach");
});

test("真题回放回归：was her 保留 was；counci+l+or 点 or 不误并 councilor；feelings/quality/improving/dowel/离线 in+to 均正确", async () => {
  const deps = makeMockDeps(TEST_DICT);

  // 1. was her：was 虽无考纲标签且 freq=41040，但仍是完整常用词，不与 her 并成 washer
  const wasBoxes = [
    ["was", 100.0, 100.0, 118.0, 112.0, 1],
    ["her", 121.0, 100.0, 136.0, 112.0, 1],
  ];
  const wasRes = await resolveWordClick({ tokens: ["was", "her"], at: 0, boxes: wasBoxes, sentence: "was her greatest challenge" }, "was", deps);
  assert.equal(wasRes.autoMerge, null);

  // 2. counci + l + or：点 counci/l 自动修成 council，点 or 保留 or，绝不跨过完整词 or 并成 councilor
  const councilBoxes = [
    ["counci", 100.0, 100.0, 126.0, 110.0, 1],
    ["l", 126.0, 100.0, 129.0, 110.0, 1],
    ["or", 132.0, 100.0, 141.0, 110.0, 1],
  ];
  assert.equal((await resolveWordClick({ tokens: ["counci", "l", "or"], at: 0, boxes: councilBoxes }, "counci", deps)).autoMerge?.word, "council");
  const orRes = await resolveWordClick({ tokens: ["counci", "l", "or"], at: 2, boxes: councilBoxes }, "or", deps);
  assert.equal(orRes.autoMerge, null);

  // 3. feel + i + ngs：点 i 自动还原为 feelings（不误命中低频后缀 ings）
  const feelBoxes = [
    ["feel", 100.0, 100.0, 116.0, 110.0, 1],
    ["i", 116.0, 100.0, 119.0, 110.0, 1],
    ["ngs", 119.0, 100.0, 134.0, 110.0, 1],
  ];
  assert.equal((await resolveWordClick({ tokens: ["feel", "i", "ngs"], at: 1, boxes: feelBoxes }, "i", deps)).autoMerge?.word, "feelings");

  // 4. qual + i + ty：点 qual 自动还原为 quality
  const qualBoxes = [
    ["qual", 104.5, 399.2, 119.7, 412.7, 1],
    ["i", 121.8, 399.2, 124.0, 412.7, 1],
    ["ty", 126.1, 399.2, 134.6, 412.7, 1],
  ];
  assert.equal((await resolveWordClick({ tokens: ["qual", "i", "ty"], at: 0, boxes: qualBoxes }, "qual", deps)).autoMerge?.word, "quality");

  // 5. 四片断词 i + m + provi + ng：点 provi 给 improving 候选在先，不再自动错查 proving
  const impBoxes = [
    ["i", 75.0, 39.0, 79.0, 48.5, 0],
    ["m", 79.0, 39.0, 85.0, 48.5, 0],
    ["provi", 88.0, 39.0, 116.0, 48.5, 0],
    ["ng", 116.0, 39.0, 130.0, 48.5, 0],
  ];
  const impRes = await resolveWordClick({ tokens: ["i", "m", "provi", "ng"], at: 2, boxes: impBoxes }, "provi", deps);
  assert.equal(impRes.autoMerge, null);
  assert.equal(impRes.candidates[0]?.query, "improving");

  // 6. What do w e l earn：点被切开的 w，绝不吞并 do 和 l 变 dowel
  const doWeBoxes = [
    ["do", 90.0, 100.0, 102.0, 110.0, 1],
    ["w", 105.0, 100.0, 111.0, 110.0, 1],
    ["e", 111.0, 100.0, 116.0, 110.0, 1],
    ["l", 119.0, 100.0, 122.0, 110.0, 1],
    ["earn", 122.0, 100.0, 142.0, 110.0, 1],
  ];
  const wRes = await resolveWordClick({ tokens: ["do", "w", "e", "l", "earn"], at: 1, boxes: doWeBoxes }, "w", deps);
  assert.notEqual(wRes.autoMerge?.word, "dowel");

  // 7. 离线缺 t 分片时：give in to magic 点 in 绝不把加载失败的 to 当作碎片合并为 into
  const offlineDeps = {
    ...deps,
    lookupStrict: async (w) => {
      if (w.toLowerCase().startsWith("t")) throw new Error("network offline");
      return deps.lookupStrict(w);
    },
  };
  const inToBoxes = [
    ["in", 100.0, 100.0, 109.0, 110.0, 1],
    ["to", 112.0, 100.0, 121.0, 110.0, 1],
  ];
  const offlineRes = await resolveWordClick({ tokens: ["in", "to"], at: 0, boxes: inToBoxes }, "in", offlineDeps);
  assert.equal(offlineRes.autoMerge, null);
  assert.equal(offlineRes.candidates.length, 0);

  // 8. 句中数字/乱码撇号夹断（如 l3oth、children\u{1001b3}s）不跨符号强并成 loth/childrens
  const lothBoxes = [
    ["l", 117.9, 68.2, 121.8, 80.8, 2],
    ["oth", 125.7, 68.2, 137.5, 80.8, 2],
  ];
  const lothRes = await resolveWordClick({ tokens: ["l", "oth"], at: 1, boxes: lothBoxes, sentence: "l3oth the conversation" }, "oth", deps);
  assert.equal(lothRes.autoMerge, null);

  const puaBoxes = [
    ["children", 100.0, 100.0, 138.0, 112.0, 1],
    ["s", 140.0, 100.0, 145.0, 112.0, 1],
  ];
  const puaRes = await resolveWordClick(
    { tokens: ["children", "s"], at: 1, boxes: puaBoxes, sentence: "children\u{1001b3}s study" },
    "s",
    deps,
  );
  assert.equal(puaRes.autoMerge, null);
});

test("真题第二轮回归：may be 保 be 不并 maybe；information/collateral/employed/followed 保留完整候选；ling 不误并", async () => {
  const deps = makeMockDeps(TEST_DICT);

  // 1. 2015-06 CET4-2 p4: viewing TV m ay be -> 点 be 保 be，点 m/ay 不误并 maybe 且候选含 may
  const mayBeP4 = [
    ["m", 151.2, 363.3, 159.0, 380.9, 13],
    ["ay", 155.5, 363.3, 164.2, 380.9, 13],
    ["be", 168.6, 363.3, 177.7, 380.9, 13],
  ];
  const beRes = await resolveWordClick({ tokens: ["m", "ay", "be"], at: 2, boxes: mayBeP4 }, "be", deps);
  assert.equal(beRes.autoMerge, null);
  const mRes = await resolveWordClick({ tokens: ["m", "ay", "be"], at: 0, boxes: mayBeP4 }, "m", deps);
  assert.notEqual(mRes.autoMerge?.word, "maybe");
  assert.ok(mRes.candidates.some((c) => c.query === "may"));

  // 零间隙粘连的 m+ay+be 同样不能越过 be 错并成 maybe
  const mayBeTight = [
    ["m", 125.5, 624.0, 129.8, 633.5, 30],
    ["ay", 129.8, 624.0, 136.1, 633.5, 30],
    ["be", 136.1, 624.0, 142.5, 633.5, 30],
  ];
  assert.equal((await resolveWordClick({ tokens: ["m", "ay", "be"], at: 2, boxes: mayBeTight }, "be", deps)).autoMerge, null);
  assert.notEqual((await resolveWordClick({ tokens: ["m", "ay", "be"], at: 0, boxes: mayBeTight }, "m", deps)).autoMerge?.word, "maybe");

  // 2. 2019-12 CET6-2 p5: the in f ormation is derived -> 点 f 或 ormation 绝不自动并 formation，候选首项为 information
  const infoBoxes = [
    ["the", 126.5, 598.1, 138.4, 610.2, 13],
    ["in", 143.9, 598.1, 151.7, 610.2, 13],
    ["f", 149.7, 598.1, 156.3, 610.2, 13],
    ["ormation", 154.5, 598.1, 190.4, 610.2, 13],
    ["is", 195.9, 598.1, 201.6, 610.2, 13],
  ];
  const infoF = await resolveWordClick({ tokens: ["the", "in", "f", "ormation", "is"], at: 2, boxes: infoBoxes }, "f", deps);
  assert.notEqual(infoF.autoMerge?.word, "formation");
  assert.equal(infoF.candidates[0]?.query, "information");
  const infoTail = await resolveWordClick({ tokens: ["the", "in", "f", "ormation", "is"], at: 3, boxes: infoBoxes }, "ormation", deps);
  assert.notEqual(infoTail.autoMerge?.word, "formation");
  assert.equal(infoTail.candidates[0]?.query, "information");

  // 3. 2015-12 CET4-2 p9: col l ateral -> 绝不自动并 lateral，候选首项为 collateral
  const colBoxes = [
    ["col", 254.5, 174.0, 280.5, 181.5, 9],
    ["l", 280.5, 174.0, 293.5, 181.5, 9],
    ["ateral", 297.5, 174.0, 300.0, 181.5, 9],
  ];
  const colRes = await resolveWordClick({ tokens: ["col", "l", "ateral"], at: 1, boxes: colBoxes }, "l", deps);
  assert.notEqual(colRes.autoMerge?.word, "lateral");
  assert.equal(colRes.candidates[0]?.query, "collateral");

  // 4. 2016-06 CET6-1 p6: em pl oyed -> 绝不自动并 ployed，候选首项为 employed
  const empBoxes = [
    ["em", 338.5, 573.5, 349.3, 583.0, 13],
    ["pl", 349.3, 573.5, 360.1, 583.0, 13],
    ["oyed", 360.1, 573.5, 378.0, 583.0, 13],
  ];
  const empRes = await resolveWordClick({ tokens: ["em", "pl", "oyed"], at: 1, boxes: empBoxes }, "pl", deps);
  assert.notEqual(empRes.autoMerge?.word, "ployed");
  assert.equal(empRes.candidates[0]?.query, "employed");

  // 5. followed：f+ollowed 直接拼 followed；follow+ed 或 fol+lowed 不自动误并 lowed
  const fol1Boxes = [
    ["f", 339.5, 198.3, 346.2, 211.8, 5],
    ["ollowed", 344.3, 198.3, 374.6, 211.8, 5],
  ];
  assert.equal((await resolveWordClick({ tokens: ["f", "ollowed"], at: 1, boxes: fol1Boxes }, "ollowed", deps)).autoMerge?.word, "followed");

  const fol2Boxes = [
    ["fol", 339.5, 198.3, 351.0, 211.8, 5],
    ["low", 351.0, 198.3, 365.0, 211.8, 5],
    ["ed", 365.0, 198.3, 374.6, 211.8, 5],
  ];
  assert.notEqual((await resolveWordClick({ tokens: ["fol", "low", "ed"], at: 2, boxes: fol2Boxes }, "ed", deps)).autoMerge?.word, "lowed");

  // 6. abel+l+i+ng 不自动并成生僻无标词 ling
  const lingBoxes = [
    ["abel", 246.9, 100.0, 270.2, 109.5, 6],
    ["l", 270.2, 100.0, 279.5, 109.5, 6],
    ["i", 284.5, 100.0, 288.2, 109.5, 6],
    ["ng", 288.2, 100.0, 293.7, 109.5, 6],
  ];
  assert.notEqual((await resolveWordClick({ tokens: ["abel", "l", "i", "ng"], at: 3, boxes: lingBoxes }, "ng", deps)).autoMerge?.word, "ling");

  // 7. m+i+l+l+i+on（About $45 million）：ill 与 lion 共享 l，不得误判左侧已解释而自动并成 lion
  const millionBoxes = [
    ["m", 100.0, 100.0, 108.0, 110.0, 1],
    ["i", 108.0, 100.0, 111.0, 110.0, 1],
    ["l", 111.0, 100.0, 114.0, 110.0, 1],
    ["l", 114.0, 100.0, 117.0, 110.0, 1],
    ["i", 117.0, 100.0, 120.0, 110.0, 1],
    ["on", 120.0, 100.0, 132.0, 110.0, 1],
  ];
  assert.notEqual(
    (await resolveWordClick({ tokens: ["m", "i", "l", "l", "i", "on"], at: 5, boxes: millionBoxes }, "on", deps)).autoMerge?.word,
    "lion",
  );

  // 8. ti+m+e 与 vi+si+t：点 ti / vi 不藏掉完整词 time / visit 候选
  const timeBoxes = [
    ["ti", 100.0, 100.0, 108.0, 110.0, 1],
    ["m", 108.0, 100.0, 116.0, 110.0, 1],
    ["e", 116.0, 100.0, 122.0, 110.0, 1],
  ];
  const timeRes = await resolveWordClick({ tokens: ["ti", "m", "e"], at: 0, boxes: timeBoxes }, "ti", deps);
  assert.ok(timeRes.candidates.some((c) => c.query === "time") || timeRes.autoMerge?.word === "time");

  const visitBoxes = [
    ["vi", 100.0, 100.0, 108.0, 110.0, 1],
    ["si", 108.0, 100.0, 116.0, 110.0, 1],
    ["t", 116.0, 100.0, 120.0, 110.0, 1],
  ];
  const visitRes = await resolveWordClick({ tokens: ["vi", "si", "t"], at: 0, boxes: visitBoxes }, "vi", deps);
  assert.ok(visitRes.candidates.some((c) => c.query === "visit") || visitRes.autoMerge?.word === "visit");

  // 9. 2015-06 CET4-1 p8: uni+versi+ti+es say -> 点 say 保留 say（essay 只作候选）；点 universities 片段可还原完整词
  const univSayBoxes = [
    ["tw", 195.1, 161.0, 200.0, 170.0, 8],
    ["o", 202.5, 161.0, 207.2, 170.0, 8],
    ["uni", 207.2, 161.0, 216.5, 170.0, 8],
    ["versi", 219.5, 161.0, 241.0, 170.0, 8],
    ["ti", 241.0, 161.0, 251.8, 170.0, 8],
    ["es", 251.8, 161.0, 262.5, 170.0, 8],
    ["say", 265.5, 161.0, 277.5, 170.0, 8],
  ];
  const univTokens = univSayBoxes.map((b) => b[0]);
  const sayRes = await resolveWordClick({ tokens: univTokens, at: 6, boxes: univSayBoxes }, "say", deps);
  assert.equal(sayRes.autoMerge, null);
  assert.equal(sayRes.candidates[0]?.query, "essay");

  const versiRes = await resolveWordClick({ tokens: univTokens, at: 3, boxes: univSayBoxes }, "versi", deps);
  assert.equal(versiRes.autoMerge?.word, "universities");

  const esRes = await resolveWordClick({ tokens: univTokens, at: 5, boxes: univSayBoxes }, "es", deps);
  assert.equal(esRes.candidates[0]?.query, "universities");
});
