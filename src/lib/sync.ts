import Dexie from "dexie";
import {
  bindLegacyClaim,
  clearOfflineLease,
  isOfflineSession,
  learner,
  learnerName,
  learnerUid,
  legacyStorageCandidates,
  readLegacyClaim,
  selectLearner,
  sessionConfirmed,
  storageFor,
  type LegacyClaim,
} from "./learner";
import { learnerStorage } from "@/lib/learnerStorage";
import type { Transaction } from "dexie";
import { withBase } from "./base";
import { db, memoryDb } from "./db";
import {
  DICTATION_PREFIX,
  isDictationKey,
  mergeLegacyDictationIntoKv,
  mergeSentenceDictationStat,
  migrateLegacyDictationStorage,
  parseSentenceDictationStat,
  readSentenceDictationStat,
} from "../studio/dictationKeys";

/*
 * 跨设备同步：登录后，本机每张表改过的行记进"待上传"，定时和服务器交换（POST /api/sync）。
 * 按条同步、后改的为准；从服务器拉下来写进本机时打上标记，不会又被当成本机改动传回去。
 */
const TABLES = ["vocab", "cards", "logs", "attempts", "days", "settings", "marks", "mastery", "memory", "chats", "methods", "aiSyntax"] as const;
type Tbl = (typeof TABLES)[number];
type Row = Record<string, unknown>;
const OUT = "yz-sync-out";
const SEQ = "yz-sync-seq";
export const isArticleKey = (k: string) => k === "yz-articles-read" || k.startsWith("yz-article-marks:");
export const isSyncKvKey = (k: string) => isArticleKey(k) || isDictationKey(k);

function keyOf(tbl: Tbl, row: Row): string | null {
  if (tbl === "logs") return `${row.word}|${row.reviewedAt}`;
  if (tbl === "memory") return row.kind === "profile" ? "profile" : null;
  const pk = db.table(tbl).schema.primKey.keyPath as string;
  const v = row[pk];
  return v === undefined || v === null ? null : String(v);
}

const readOut = (): Record<string, number> => JSON.parse(learnerStorage.getItem(OUT) || "{}");
export const pendingSyncCount = () => (learnerUid ? Object.keys(readOut()).length : 0);

function markDirty(id: string) {
  if (!learnerUid) return;
  try {
    const out = readOut();
    out[id] = Date.now();
    learnerStorage.setItem(OUT, JSON.stringify(out));
  } catch {
    // localStorage 满了也不能拦住学习数据的保存，这条只是暂时不同步
  }
  schedule(2000);
}

const isSync = (tx?: Transaction) => !!(tx as unknown as { __sync?: boolean } | undefined)?.__sync;
let hooked = false;
function hook() {
  if (hooked) return;
  hooked = true;
  for (const tbl of TABLES) {
    const t = db.table(tbl);
    t.hook("creating", (_pk, obj, tx) => {
      if (!isSync(tx)) {
        const k = keyOf(tbl, obj as Row);
        if (k) markDirty(`${tbl}\u0001${k}`);
      }
    });
    t.hook("updating", (mods, _pk, obj, tx) => {
      if (!isSync(tx)) {
        const k = keyOf(tbl, { ...(obj as Row), ...(mods as Row) });
        if (k) markDirty(`${tbl}\u0001${k}`);
      }
    });
    t.hook("deleting", (_pk, obj, tx) => {
      if (!isSync(tx)) {
        const k = keyOf(tbl, obj as Row);
        if (k) markDirty(`${tbl}\u0001${k}`);
      }
    });
  }
}

async function currentRow(tbl: Tbl | "kv", k: string): Promise<unknown> {
  if (tbl === "kv") {
    if (isDictationKey(k)) {
      const merged = readSentenceDictationStat(learnerStorage, k.slice(DICTATION_PREFIX.length));
      return merged ? JSON.stringify(merged) : null;
    }
    return learnerStorage.getItem(k);
  }
  if (tbl === "logs") {
    const [word, at] = [k.slice(0, k.lastIndexOf("|")), Number(k.slice(k.lastIndexOf("|") + 1))];
    const r = await db.logs.where("word").equals(word).filter((x) => x.reviewedAt === at).first();
    if (!r) return null;
    const { id: _id, ...rest } = r as unknown as Row;
    return rest;
  }
  if (tbl === "memory") return (await db.memory.where("kind").equals("profile").first()) ?? null;
  return (await db.table(tbl).get(k)) ?? (/^\d+$/.test(k) ? await db.table(tbl).get(Number(k)) : undefined) ?? null;
}

async function applyRow(tbl: string, k: string, row: unknown) {
  if (tbl === "kv") {
    if (!isSyncKvKey(k)) return;
    let nextVal = row === null ? null : String(row);
    if (nextVal !== null && isDictationKey(k)) {
      const merged = mergeSentenceDictationStat(
        parseSentenceDictationStat(learnerStorage.getItem(k)),
        parseSentenceDictationStat(nextVal),
      );
      if (merged) nextVal = JSON.stringify(merged);
    }
    if (nextVal === null) learnerStorage.removeItem(k);
    else learnerStorage.setItem(k, nextVal);
    const seen: Record<string, string> = JSON.parse(learnerStorage.getItem(KV_SEEN) || "{}");
    if (nextVal === null) delete seen[k];
    else seen[k] = nextVal;
    learnerStorage.setItem(KV_SEEN, JSON.stringify(seen));
    return;
  }
  if (!(TABLES as readonly string[]).includes(tbl)) return;
  const t = db.table(tbl);
  await db.transaction("rw", t, async (tx) => {
    (tx as unknown as { __sync: boolean }).__sync = true;
    if (tbl === "logs") {
      const [word, at] = [k.slice(0, k.lastIndexOf("|")), Number(k.slice(k.lastIndexOf("|") + 1))];
      const old = await db.logs.where("word").equals(word).filter((x) => x.reviewedAt === at).first();
      if (row === null) {
        if (old) await db.logs.delete(old.id!);
      } else if (!old) await db.logs.add(row as never);
      return;
    }
    if (tbl === "memory") {
      const old = await db.memory.where("kind").equals("profile").first();
      if (row === null) {
        if (old) await db.memory.delete(old.id!);
      } else {
        const { id: _id, ...rest } = row as Row;
        await db.memory.put({ ...rest, ...(old ? { id: old.id } : {}) } as never);
      }
      return;
    }
    if (row === null) {
      await t.delete(k);
      await t.delete(Number(k)).catch(() => {});
    } else await t.put(row);
  });
}

function kvSnapshot(): Record<string, string> {
  migrateLegacyDictationStorage(learnerStorage);
  const out: Record<string, string> = {};
  for (const k of learnerStorage.keys()) {
    if (isSyncKvKey(k)) out[k] = learnerStorage.getItem(k)!;
  }
  mergeLegacyDictationIntoKv(learnerStorage, out);
  return out;
}
const KV_SEEN = "yz-sync-kv";

export type SyncState = { status: "off" | "idle" | "syncing" | "error"; at?: number; error?: string };
let state: SyncState = { status: "off" };
const setState = (s: SyncState) => {
  state = s;
  dispatchEvent(new Event("yz-sync"));
};
export const syncState = () => state;

let timer = 0;
let running = false;
let importing = false;
let activeSyncP: Promise<void> | null = null;
let enabled = false;
function schedule(ms: number) {
  if (!enabled) return;
  clearTimeout(timer);
  timer = window.setTimeout(() => void syncNow(), ms);
}

export async function syncNow() {
  if (!enabled || running || importing || !learnerUid || !sessionConfirmed() || isOfflineSession()) return;
  const syncUid = learnerUid;
  const syncAccount = learnerName;
  running = true;
  setState({ ...state, status: "syncing" });
  const task = (async () => {
    try {
      const seen: Record<string, string> = JSON.parse(learnerStorage.getItem(KV_SEEN) || "{}");
      const kv = kvSnapshot();
      const out = readOut();
      for (const k of new Set([...Object.keys(seen), ...Object.keys(kv)])) if (seen[k] !== kv[k]) out[`kv\u0001${k}`] = Date.now();
      learnerStorage.setItem(OUT, JSON.stringify(out));
      learnerStorage.setItem(KV_SEEN, JSON.stringify(kv));
      let more = true;
      let first = true;
      while (more) {
        if (learnerUid !== syncUid) {
          stopSync();
          location.reload();
          return;
        }
        const ids = first ? Object.keys(out).slice(0, 1500) : [];
        const push = await Promise.all(
          ids.map(async (id) => {
            const [tbl, k] = id.split("\u0001");
            return { tbl, k, row: await currentRow(tbl as Tbl, k), t: out[id] };
          }),
        );
        const r = await fetch(withBase("/api/sync"), {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "cetpath" },
          body: JSON.stringify({ uid: syncUid, account: syncAccount, since: Number(learnerStorage.getItem(SEQ) || 0), push }),
        });
        if (r.status === 401) {
          stopSync();
          clearOfflineLease(syncUid);
          selectLearner(null, true);
          return;
        }
        if (r.status === 409) {
          stopSync();
          location.reload();
          return;
        }
        const x = (await r.json()) as { pull: { tbl: string; k: string; row: unknown; t: number }[]; seq: number; more: boolean; error?: string };
        if (!r.ok) throw new Error(x.error || "同步失败");
        if (learnerUid !== syncUid) {
          stopSync();
          location.reload();
          return;
        }
        const now = readOut();
        for (const id of ids) if (now[id] === out[id]) delete now[id];
        learnerStorage.setItem(OUT, JSON.stringify(now));
        const pend = readOut();
        for (const it of x.pull) if (!(pend[`${it.tbl}\u0001${it.k}`] > it.t)) await applyRow(it.tbl, it.k, it.row);
        learnerStorage.setItem(SEQ, String(x.seq));
        more = x.more;
        first = false;
      }
      setState({ status: "idle", at: Date.now() });
      if (Object.keys(readOut()).length) schedule(1000);
    } catch (e) {
      setState({ status: "error", at: state.at, error: e instanceof Error ? e.message : "同步失败" });
    } finally {
      running = false;
      activeSyncP = null;
    }
  })();
  activeSyncP = task;
  await task;
}

export async function startSync(user: string) {
  if (!learner || learner !== user || !learnerUid || !sessionConfirmed() || isOfflineSession()) return;
  hook();
  enabled = true;
  void syncNow();
  if (!pollTimer) pollTimer = window.setInterval(() => void syncNow(), 30_000);
  if (!listenersBound) {
    listenersBound = true;
    addEventListener("online", () => void syncNow());
    addEventListener("yz-sentence-dictation-change", () => schedule(2000));
    document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void syncNow());
  }
}
let pollTimer = 0;
let listenersBound = false;

export type LegacyPreview = {
  dbName: string;
  storagePrefix: string;
  label: string;
  claimedBy: LegacyClaim | null;
  migrated: boolean;
  counts: { attempts: number; vocab: number; marks: number; mastery: number; articles: number; total: number };
};

/** 扫描本机历史遗留数据库并预览各类记录数量，不会改动任何数据 */
export async function previewLegacySources(): Promise<LegacyPreview[]> {
  if (memoryDb) return [];
  const results: LegacyPreview[] = [];
  for (const cand of legacyStorageCandidates()) {
    const exists = await Dexie.exists(cand.dbName).catch(() => false);
    const kvKeys = storageFor(learner, cand.storagePrefix).keys().filter(isArticleKey);
    if (!exists && !kvKeys.length) continue;
    const g = new Dexie(cand.dbName);
    let attempts = 0;
    let vocab = 0;
    let marks = 0;
    let mastery = 0;
    let total = kvKeys.length;
    try {
      if (exists) {
        await g.open();
        const tbls = new Set(g.tables.map((t) => t.name));
        if (tbls.has("attempts")) attempts = await g.table("attempts").count();
        if (tbls.has("vocab")) vocab = await g.table("vocab").count();
        if (tbls.has("marks")) marks = await g.table("marks").count();
        if (tbls.has("mastery")) mastery = await g.table("mastery").count();
        for (const t of TABLES) if (tbls.has(t)) total += await g.table(t).count();
      }
    } finally {
      g.close();
    }
    if (total > 0) {
      const claim = readLegacyClaim(cand.dbName);
      results.push({
        ...cand,
        claimedBy: claim,
        migrated: !!claim && claim.uid === learnerUid,
        counts: { attempts, vocab, marks, mastery, articles: kvKeys.length, total },
      });
    }
  }
  return results;
}

function assertLegacyAccess(
  dbName: string,
  opts: { personalDeviceConfirmed?: boolean },
  action: "export" | "import",
): LegacyClaim | null {
  if (!learnerUid) throw new Error("请先登录账号");
  const claim = readLegacyClaim(dbName);
  if (claim && claim.uid !== learnerUid) {
    const verb = action === "export" ? "导出备份" : "认领导入";
    throw new Error(`该旧库已绑定给账号 UID:${claim.uid}（${claim.name}），不可在其他账号${verb}`);
  }
  if (!claim && !opts.personalDeviceConfirmed) {
    throw new Error("共用设备默认禁止认领或导出无主旧库，请先确认这是个人专用设备");
  }
  return claim;
}

/** 只读导出指定的本机历史库（遵循与导入相同的归属与个人设备确认权限，不泄露给共用设备上其他账号） */
export async function exportLegacySource(
  dbName: string,
  storagePrefix: string,
  opts: { personalDeviceConfirmed?: boolean } = {},
) {
  if (memoryDb) throw new Error("当前使用临时存储，无法读取本机历史库");
  assertLegacyAccess(dbName, opts, "export");
  const tables: Record<string, unknown[]> = {};
  const g = new Dexie(dbName);
  try {
    if (await Dexie.exists(dbName)) {
      await g.open();
      for (const t of TABLES) {
        if (g.tables.some((tbl) => tbl.name === t)) {
          tables[t] = await g.table(t).toArray();
        }
      }
    }
  } finally {
    g.close();
  }
  const kv: Record<string, string> = {};
  const guestStorage = storageFor(learner, storagePrefix);
  for (const k of guestStorage.keys().filter(isArticleKey)) {
    const v = guestStorage.getItem(k);
    if (v !== null) kv[k] = v;
  }
  return {
    app: "yingyu-zhidao",
    version: 1,
    legacySource: dbName,
    exportedAt: new Date().toISOString(),
    tables,
    kv,
  };
}

/** 在用户确认归属后先预占归属锁再幂等迁入指定的本机历史库；已绑定其他 UID 的旧库禁止再次导入 */
export async function importLegacySource(dbName: string, storagePrefix: string, opts: { personalDeviceConfirmed?: boolean } = {}) {
  if (memoryDb) throw new Error("当前使用临时存储，请在可以保存数据的浏览器里导入");
  if (!learnerUid || !enabled || !sessionConfirmed() || isOfflineSession()) throw new Error("请先联网完成账号同步后再导入");
  if (importing) throw new Error("正在导入其他历史库，请稍候");
  assertLegacyAccess(dbName, opts, "import");
  importing = true;
  // 开始复制前先将旧库预锁定为当前 UID（migrating），即使中途失败也只允许原账号续传
  bindLegacyClaim(dbName, learnerUid, learnerName, "migrating");
  const guest = new Dexie(dbName);
  let count = 0;
  try {
    if (activeSyncP) await activeSyncP;
    const exists = await Dexie.exists(dbName);
    if (exists) await guest.open();
    const add = async (tbl: Tbl | "kv", k: string, row: unknown) => {
      if ((await currentRow(tbl, k)) != null || row == null) return;
      await applyRow(tbl, k, row);
      const out = readOut();
      out[`${tbl}\u0001${k}`] = 1;
      learnerStorage.setItem(OUT, JSON.stringify(out));
      count++;
    };
    for (const tbl of TABLES) {
      if (!exists || !guest.tables.some((t) => t.name === tbl)) continue;
      const rows = (await guest.table(tbl).toArray()) as Row[];
      if (tbl === "memory" && rows.length && !rows.some((row) => row.kind === "profile")) {
        const { legacyProfile } = await import("./profile");
        const text = legacyProfile(rows.map(({ kind, text }) => ({ kind, text })));
        rows.push({ kind: "profile", text, createdAt: Date.now(), updatedAt: Date.now() });
      }
      for (const row of rows) {
        const k = keyOf(tbl, row);
        if (!k) continue;
        if (tbl === "logs" || tbl === "memory") delete row.id;
        await add(tbl, k, row);
      }
    }
    const guestStorage = storageFor(learner, storagePrefix);
    for (const k of guestStorage.keys().filter(isArticleKey)) await add("kv", k, guestStorage.getItem(k));
    bindLegacyClaim(dbName, learnerUid, learnerName, "done");
    learnerStorage.removeItem(SEQ);
    return count;
  } finally {
    guest.close();
    importing = false;
    schedule(0);
  }
}

export function stopSync() {
  enabled = false;
  clearTimeout(timer);
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = 0;
  }
  setState({ status: "off" });
}

hook();
