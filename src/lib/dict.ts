import { withBase } from "./base";
import { db } from "./db";

/** 词典条目，字段名和 scripts/build-dict.mjs 输出的一致 */
export interface DictEntry {
  w: string;
  p?: string; // 音标
  t: string; // 中文释义，多行
  tags?: string[];
  c?: number; // 柯林斯星级
  o?: 1; // 牛津核心词
  f?: number; // 词频排名
  x?: string; // 词形变化，如 p:went/d:gone/i:going/3:goes
}

export interface LookupResult {
  query: string; // 原文里的写法
  lemma: string; // 还原后的原形
  entry: DictEntry;
  form?: string; // 变形说明，如 "复数"、"英式拼写"
  /** 连字符复合词整体查不到时，各部分分别的结果（gallery-going → gallery、going）；entry/lemma 是第一个部分的，老的调用方照旧能用 */
  parts?: LookupResult[];
}

export interface StrictWordInfo {
  query: string;
  lemma: string;
  entry: DictEntry;
  form?: string;
  source: "exact" | "lemma";
}

export type LookupMatchKind = "exact" | "lemma" | "americanized" | "variant" | "contraction" | "hyphen" | "guessed" | "miss" | "unavailable";

export interface DetailedLookupResult {
  result: LookupResult | null;
  kind: LookupMatchKind;
}

const shardCache = new Map<string, Promise<Record<string, DictEntry>>>();
let lemmaPromise: Promise<Record<string, string>> | null = null;

// 后台预取（warmDict）正在取的文件：点词时先等它取完再从缓存读，不重复下载
const warming = new Map<string, Promise<unknown>>();

/** 取词典类文件：后台正在预取同一个文件就先等它 */
export async function fetchDict(url: string, init?: RequestInit) {
  const target = withBase(url);
  await warming.get(target)?.catch(() => {});
  return fetch(target, init);
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetchDict(url);
  if (!res.ok) throw new Error(`加载 ${url} 失败：${res.status}`);
  return res.json() as Promise<T>;
}

function shardOf(word: string) {
  const s = word[0];
  return s >= "a" && s <= "z" ? s : "_";
}

function loadShard(s: string) {
  let p = shardCache.get(s);
  if (!p) {
    p = getJson<Record<string, DictEntry>>(`/dict/shards/${s}.json`);
    p.catch(() => shardCache.delete(s));
    shardCache.set(s, p);
  }
  return p;
}

export function loadLemma() {
  if (!lemmaPromise) {
    lemmaPromise = getJson<Record<string, string>>("/dict/lemma.json");
    lemmaPromise.catch(() => (lemmaPromise = null));
  }
  return lemmaPromise;
}

function reviewedEntry(entry: DictEntry): DictEntry {
  const key = entry.w.toLowerCase();
  if (key === "well-being" && entry.t === "a. 安宁的, 康乐的")
    return { ...entry, t: "n. 健康；幸福；福祉" };
  if (key === "ice-cream" && entry.t === "a. 冰淇淋的, 乳白色的")
    return { ...entry, t: "n. 冰淇淋\n" + entry.t };
  return entry;
}

export async function getEntry(word: string): Promise<DictEntry | undefined> {
  const key = word.toLowerCase();
  const shard = await loadShard(shardOf(key));
  const v = await db.vocab.get(key);
  // 离线词典里没有的短语、在线查到的词：加入生词本时存了释义（生词本、复习、考场的生词面板都走这里）
  const compoundGloss = COMPOUND_GLOSSES.get(key);
  const base = shard[key] ? reviewedEntry(shard[key]) : v?.gloss ?? (compoundGloss ? { w: word, t: compoundGloss } : undefined);
  const own = v?.meaning?.trim();
  if (!own) return base;
  const mine = own.split("\n").map((l) => l.trim()).filter(Boolean);
  const rest = base ? translationLines(base).filter((l) => !mine.includes(l)) : [];
  return { ...(base ?? { w: v!.word }), t: [...mine, ...rest].join("\n") };
}

const FORM_NAMES: Record<string, string> = {
  p: "过去式",
  d: "过去分词",
  i: "现在分词",
  "3": "第三人称单数",
  r: "比较级",
  t: "最高级",
  s: "复数",
};

/** 根据原形的 exchange 字段说明 query 是哪种变形 */
export function describeForm(query: string, entry: DictEntry): string | undefined {
  if (!entry.x || query === entry.w.toLowerCase()) return undefined;
  const names = entry.x
    .split("/")
    .map((part) => part.split(":"))
    .filter(([k, v]) => v?.toLowerCase() === query && FORM_NAMES[k])
    .map(([k]) => FORM_NAMES[k]);
  return names.length ? [...new Set(names)].join("、") : undefined;
}

// 常见规则变形的兜底（lemma 表里没有时）
function guessBases(w: string): string[] {
  const out: string[] = [];
  if (w.endsWith("ies")) out.push(w.slice(0, -3) + "y");
  if (w.endsWith("es")) out.push(w.slice(0, -2));
  if (w.endsWith("s")) out.push(w.slice(0, -1));
  if (w.endsWith("ied")) out.push(w.slice(0, -3) + "y");
  if (w.endsWith("ed")) out.push(w.slice(0, -2), w.slice(0, -1));
  if (w.endsWith("ing")) out.push(w.slice(0, -3), w.slice(0, -3) + "e");
  if (w.endsWith("ly")) out.push(w.slice(0, -2));
  if (w.endsWith("'s")) out.push(w.slice(0, -2));
  return out.filter((x) => x.length > 1);
}

/**
 * 英式拼写换成美式（词典里多半只有美式，或者英式那条只写"= democratize"）：
 * democratised → democratized、colour → color、centre → center、travelled → traveled、defence → defense、analyse → analyze
 */
function americanize(w: string): string[] {
  const rules: [RegExp, string][] = [
    [/is(e|es|ed|ing|er|ers|ation|ations|ational)$/, "iz$1"],
    [/ys(e|es|ed|ing)$/, "yz$1"],
    [/our(s|ed|ing|ful|fully|able|ite|ites|less|ism)?$/, "or$1"],
    [/([^aeiou])re(s|d)?$/, "$1er$2"],
    [/ll(ed|ing|er|ers)$/, "l$1"],
    [/ence(s)?$/, "ense$1"],
    [/ogue(s)?$/, "og$1"],
    [/ae/, "e"],
    [/oe/, "e"],
  ];
  return rules.filter(([re]) => re.test(w)).map(([re, to]) => w.replace(re, to));
}

/** 缩写：you'll = you will；won't = will not */
const CONTRACTION: Record<string, string> = { "n't": "not", "'ll": "will", "'d": "would / had", "'re": "are", "'ve": "have", "'m": "am" };
const IRREGULAR_NT: Record<string, string> = { wo: "will", ca: "can", sha: "shall", ai: "am" };

// 只收录已对照卷面和本地释义核过的同义拼写。re-sign 和 resign 等不能类推。
const COMPOUND_VARIANTS = new Map([
  ["air-strips", "airstrips"], ["bio-sciences", "biosciences"], ["care-givers", "caregivers"],
  ["child-care", "childcare"], ["feed-lot", "feedlot"], ["group-think", "groupthink"],
  ["hand-made", "handmade"], ["health-care", "healthcare"], ["life-long", "lifelong"],
  ["non-governmental", "nongovernmental"], ["non-toxic", "nontoxic"], ["out-moded", "outmoded"],
  ["per-capita", "per capita"], ["sea-water", "seawater"], ["smart-phone", "smartphone"],
  ["state-wide", "statewide"], ["team-building", "teambuilding"], ["under-privileged", "underprivileged"],
  ["water-borne", "waterborne"],
]);

// 卷面中反复出现、当前分片未收录的完整义项。保留上游词条和个人释义的优先级。
const COMPOUND_GLOSSES = new Map([
  ["grass-fed", "adj. 用草饲养的；草饲的（如 grass-fed beef 草饲牛肉）"],
  ["work-life", "adj. 与工作和个人生活有关的（如 work-life balance 工作与生活的平衡）"],
  ["low-income", "adj. 低收入的"], ["high-income", "adj. 高收入的"],
  ["year-old", "adj. ……岁的；有……年历史的（年龄或年数见前面的数字）"],
  ["year-olds", "n. ……岁的人（具体年龄见前面的数字）"],
  ["plant-based", "adj. 以植物为基础的；以植物性食物为主的"],
  ["in-class", "adj. 课堂上的；课内的"],
  ["pre-k", "n. 幼儿园前的学前教育阶段（美国）\nadj. 学前班的"],
  ["dual-language", "adj. 使用两种语言的；双语的"],
  ["facial-recognition", "n. 人脸识别\nadj. 用于人脸识别的"],
  ["work-related", "adj. 与工作有关的"], ["human-made", "adj. 人造的；人为的"],
  ["protein-rich", "adj. 富含蛋白质的"], ["better-paying", "adj. 报酬更高的"],
  ["profit-shifting", "n. 利润转移（如企业将利润转至低税率地区）"],
  ["low-paying", "adj. 报酬低的"], ["non-gmo", "adj. 非转基因的"],
  ["project-based", "adj. 以项目为基础的"], ["e-waste", "n. 电子废弃物"],
  ["sugar-free", "adj. 无糖的"], ["computer-generated", "adj. 由计算机生成的"],
  ["machine-learning", "n. 机器学习\nadj. 与机器学习有关的"],
  ["gene-editing", "n. 基因编辑\nadj. 与基因编辑有关的"],
]);

export function vocabLemma(word: string, lemma: Record<string, string>): string {
  const clean = word.replace(/[’]/g, "'");
  const norm = clean.endsWith("s'") ? clean.slice(0, -1) : clean;
  const spelling = COMPOUND_VARIANTS.get(norm) ?? norm;
  return lemma[norm] ?? lemma[spelling] ?? spelling;
}

/**
 * 严格查词：仅查词形表（lemma）和直接词条（shard），绝不退回 guessBases 规则瞎猜。
 */
export async function lookupStrictWord(raw: string): Promise<StrictWordInfo | null> {
  const query = raw.trim().replace(/[’]/g, "'").toLowerCase();
  if (!query) return null;
  const lemmaMap = await loadLemma();
  const base = lemmaMap[query];
  if (base) {
    const entry = await getEntry(base);
    if (entry) return { query, lemma: base, entry, form: describeForm(query, entry), source: "lemma" };
  }
  const direct = await getEntry(query);
  if (direct) return { query, lemma: query, entry: direct, source: "exact" };
  return null;
}

function hasPairedSingleQuote(sentence: string | undefined, stem: string): boolean {
  if (!sentence || !stem) return false;
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s("“])['‘]${escaped}['’](?=$|[\\s,.;:!?)"”])`, "i").test(sentence);
}

/**
 * 查词（含命中来源分级）：区分词形/直接命中、规则猜测（guessed）、未收录与离线分片缺失（unavailable）。
 */
export async function lookupDetailed(raw: string, sentence?: string): Promise<DetailedLookupResult> {
  const query = raw.trim().replace(/[’]/g, "'").toLowerCase();
  if (!query) return { result: null, kind: "miss" };
  try {
    const plain = await lookupPlainDetailed(query);
    if (plain.result) return plain;
    const spelling = COMPOUND_VARIANTS.get(query);
    if (spelling) {
      const strict = await lookupStrictWord(spelling);
      if (strict) return {
        kind: "variant",
        result: { query, lemma: strict.lemma, entry: strict.entry, form: [strict.form, "拼写变体"].filter(Boolean).join("，") },
      };
    }
    for (const v of americanize(query)) {
      const r = await lookupPlainDetailed(v);
      if (r.result) {
        return {
          result: { ...r.result, query, form: r.result.form ? `${r.result.form}（英式拼写）` : "英式拼写" },
          kind: "americanized",
        };
      }
    }
    const c = query.match(/^([a-z]+?)(n't|'ll|'d|'re|'ve|'m)$/);
    if (c) {
      const head = c[2] === "n't" && IRREGULAR_NT[c[1]] ? IRREGULAR_NT[c[1]] : c[1];
      const r = await lookupStrictWord(head);
      if (r) {
        return {
          result: { query, lemma: r.lemma, entry: r.entry, form: `缩写（= ${head} ${CONTRACTION[c[2]]}）` },
          kind: "contraction",
        };
      }
    }
    if (query.endsWith("s'")) {
      const stem = query.slice(0, -1);
      const r = await lookupStrictWord(stem);
      if (r) {
        const quoted = hasPairedSingleQuote(sentence, stem);
        return {
          result: {
            query: quoted ? r.query : query,
            lemma: r.lemma,
            entry: r.entry,
            form: quoted ? r.form : [r.form, "所有格"].filter(Boolean).join("，"),
          },
          kind: r.source,
        };
      }
    }
    if (query.includes("-")) {
      const parts: LookupResult[] = [];
      for (const part of query.split("-")) {
        const r = part.length > 1 ? await lookup(part) : null;
        if (r) parts.push(r);
      }
      if (parts.length) {
        return { result: { query, lemma: parts[0].lemma, entry: parts[0].entry, parts }, kind: "hyphen" };
      }
    }
    return { result: null, kind: "miss" };
  } catch {
    return { result: null, kind: "unavailable" };
  }
}

export async function lookup(raw: string): Promise<LookupResult | null> {
  const detail = await lookupDetailed(raw);
  if (detail.kind === "unavailable") {
    throw new Error("词典分片加载失败");
  }
  return detail.result;
}

async function lookupPlainDetailed(query: string): Promise<DetailedLookupResult> {
  const lemmaMap = await loadLemma();
  const base = lemmaMap[query];
  if (base) {
    const entry = await getEntry(base);
    if (entry) return { result: { query, lemma: base, entry, form: describeForm(query, entry) }, kind: "lemma" };
  }
  const direct = await getEntry(query);
  if (direct) return { result: { query, lemma: query, entry: direct }, kind: "exact" };
  for (const guess of guessBases(query)) {
    const entry = await getEntry(lemmaMap[guess] ?? guess);
    if (entry) return { result: { query, lemma: entry.w.toLowerCase(), entry, form: describeForm(query, entry) }, kind: "guessed" };
  }
  return { result: null, kind: "miss" };
}

/** 只做词形还原，不加载释义（用于标记生词） */
export async function toLemma(raw: string): Promise<string> {
  const q = raw.toLowerCase().replace(/[’]/g, "'");
  const map = await loadLemma();
  return vocabLemma(q, map);
}

export const TAG_LABELS: Record<string, string> = {
  zk: "中考",
  gk: "高考",
  cet4: "四级",
  cet6: "六级",
  ky: "考研",
  toefl: "托福",
  ielts: "雅思",
  gre: "GRE",
};

export function translationLines(entry: DictEntry): string[] {
  return entry.t.split("\n").filter(Boolean);
}

export function shortTranslation(entry: DictEntry, max = 2): string {
  return translationLines(entry).slice(0, max).join("；");
}

export function phonetic(entry: DictEntry): string | undefined {
  return entry.p ? `/${entry.p}/` : undefined;
}

export interface BookInfo {
  id: string;
  name: string;
  count: number;
}

export async function loadBookMeta(): Promise<BookInfo[]> {
  const meta = await getJson<{ books: BookInfo[] }>("/dict/meta.json");
  return meta.books;
}

const bookCache = new Map<string, Promise<DictEntry[]>>();
export function loadBook(id: string): Promise<DictEntry[]> {
  let p = bookCache.get(id);
  if (!p) {
    p = getJson<DictEntry[]>(`/dict/books/${id}.json`).then(entries => entries.map(reviewedEntry));
    p.catch(() => bookCache.delete(id));
    bookCache.set(id, p);
  }
  return p;
}

/**
 * 卷子打开后在后台把查词要用的文件先取进缓存：词形表、短语表，再按卷面单词首字母出现多少依次取词典分片和词根分片。
 * 只下载不解析（进 Service Worker / 浏览器缓存），点词时就不用现等网络。一个接一个取，不和原卷抢带宽
 */
export async function warmDict(words: string[], signal: AbortSignal) {
  const count = new Map<string, number>();
  for (const w of words) {
    const s = shardOf(w.toLowerCase());
    if (s !== "_") count.set(s, (count.get(s) ?? 0) + 1);
  }
  const letters = [...count].sort((a, b) => b[1] - a[1]).map(([s]) => s);
  const urls = ["/dict/lemma.json", "/dict/phrases.json", ...letters.flatMap((s) => [`/dict/shards/${s}.json`, `/dict/roots/${s}.json`])].map(withBase);
  for (const u of urls) {
    if (signal.aborted) return;
    // 低优先级：点词、翻页的请求先走
    const p = fetch(u, { signal, priority: "low" } as RequestInit).then((r) => r.blob());
    warming.set(u, p);
    try {
      await p;
    } catch {
      return;
    } finally {
      warming.delete(u);
    }
  }
}
