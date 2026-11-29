import { db } from "./db";
import { learnerStorage } from "./learnerStorage";
import { isSyncKvKey } from "./sync";
import { savePreviewModel } from "./preview";
import {
  LEGACY_DICTATION_KEY,
  mergeLegacyDictationIntoKv,
  migrateLegacyDictationStorage,
} from "../studio/dictationKeys";
import { clearCurrentLearnerRecordings } from "../studio/recordingStorage";

const TABLES = ["vocab", "cards", "logs", "attempts", "days", "settings", "marks", "mastery", "memory", "chats", "methods", "aiSyntax"] as const;

/** 所有学习数据（含当前账号的外刊与单句听写记录）导出成一个 JSON，换设备或清缓存前用来备份 */
export async function exportBackup() {
  migrateLegacyDictationStorage(learnerStorage);
  const tables: Record<string, unknown[]> = {};
  for (const t of TABLES) tables[t] = await db.table(t).toArray();
  const kv: Record<string, string> = {};
  for (const k of learnerStorage.keys()) {
    if (!isSyncKvKey(k)) continue;
    const v = learnerStorage.getItem(k);
    if (v !== null) kv[k] = v;
  }
  mergeLegacyDictationIntoKv(learnerStorage, kv);
  return { app: "yingyu-zhidao", version: 1, exportedAt: new Date().toISOString(), tables, kv };
}

export async function importBackup(json: unknown) {
  const data = json as { app?: string; tables?: Record<string, unknown[]>; kv?: Record<string, unknown> };
  if (data?.app !== "yingyu-zhidao" || !data.tables) throw new Error("这不是英语之道的备份文件");
  await db.transaction("rw", TABLES.map((t) => db.table(t)), async () => {
    for (const t of TABLES) {
      await db.table(t).clear();
      const rows = data.tables![t];
      if (Array.isArray(rows) && rows.length) await db.table(t).bulkPut(rows);
    }
  });
  for (const k of learnerStorage.keys()) {
    if (isSyncKvKey(k) || k === LEGACY_DICTATION_KEY) learnerStorage.removeItem(k);
  }
  if (data.kv && typeof data.kv === "object") {
    for (const [k, v] of Object.entries(data.kv)) {
      if (isSyncKvKey(k) && typeof v === "string") {
        learnerStorage.setItem(k, v);
      }
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("yz-sentence-dictation-change"));
  }
}

export async function clearAll() {
  await db.transaction("rw", TABLES.map((t) => db.table(t)), async () => {
    for (const t of TABLES) await db.table(t).clear();
  });
  await clearCurrentLearnerRecordings();
  savePreviewModel(null);
  for (const k of learnerStorage.keys()) {
    if (isSyncKvKey(k) || k === LEGACY_DICTATION_KEY) learnerStorage.removeItem(k);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("yz-sentence-dictation-change"));
  }
}
