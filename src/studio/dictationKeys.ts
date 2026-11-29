export type DictationPracticeMode = "cloze" | "blind";

export interface SentenceDictationStat {
  count: number;
  bestAcc: number;
  lastAcc: number;
  mode: DictationPracticeMode;
  updatedAt: number;
}

export const DICTATION_PREFIX = "yz-dictation:";
export const LEGACY_DICTATION_KEY = "yz-sentence-dictation-v1";

export const isDictationKey = (k: string): boolean => k.startsWith(DICTATION_PREFIX);

export interface StorageLike {
  getItem: (k: string) => string | null;
  setItem: (k: string, v: string) => void;
  removeItem: (k: string) => void;
}

/** 解析旧版整包键 yz-sentence-dictation-v1 中的合法单句统计 */
export function parseLegacyDictationBundle(raw: string | null | undefined): Record<string, SentenceDictationStat> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const entries: Record<string, SentenceDictationStat> = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key || !entry || typeof entry !== "object") continue;
      const stat = parseSentenceDictationStat(JSON.stringify(entry));
      if (stat) entries[key] = stat;
    }
    return entries;
  } catch {
    return {};
  }
}

/** 一次性把旧版整包键 yz-sentence-dictation-v1 拆成每句独立键 yz-dictation:<key> 后再删除旧键 */
export function migrateLegacyDictationStorage(store: StorageLike): number {
  const raw = store.getItem(LEGACY_DICTATION_KEY);
  if (!raw) return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    store.removeItem(LEGACY_DICTATION_KEY);
    return 0;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    store.removeItem(LEGACY_DICTATION_KEY);
    return 0;
  }
  const entries = parseLegacyDictationBundle(raw);
  let migrated = 0;
  try {
    for (const [key, incoming] of Object.entries(entries)) {
      const targetKey = DICTATION_PREFIX + key;
      const existing = parseSentenceDictationStat(store.getItem(targetKey));
      const merged = mergeSentenceDictationStat(existing, incoming);
      if (merged) {
        store.setItem(targetKey, JSON.stringify(merged));
        migrated++;
      }
    }
    store.removeItem(LEGACY_DICTATION_KEY);
  } catch {
    // 写入失败时保留旧键，避免丢失数据
    return 0;
  }
  return migrated;
}

/** 读取单句听写统计：新键为主，若旧整包因写入配额等原因仍存在则一并回退合并 */
export function readSentenceDictationStat(
  store: Pick<StorageLike, "getItem">,
  sentenceKey: string,
): SentenceDictationStat | null {
  const current = parseSentenceDictationStat(store.getItem(DICTATION_PREFIX + sentenceKey));
  const legacy = parseLegacyDictationBundle(store.getItem(LEGACY_DICTATION_KEY))[sentenceKey] ?? null;
  return mergeSentenceDictationStat(legacy, current);
}

/** 备份兜底：当旧整包键未能成功拆写迁移时，直接将其合法记录合并进导出 kv 的 yz-dictation:<key> */
export function mergeLegacyDictationIntoKv(
  store: Pick<StorageLike, "getItem">,
  kv: Record<string, string>,
): void {
  const legacy = parseLegacyDictationBundle(store.getItem(LEGACY_DICTATION_KEY));
  for (const [key, entry] of Object.entries(legacy)) {
    const targetKey = DICTATION_PREFIX + key;
    const current = parseSentenceDictationStat(kv[targetKey]);
    const merged = mergeSentenceDictationStat(entry, current);
    if (merged) {
      kv[targetKey] = JSON.stringify(merged);
    }
  }
}

export function parseSentenceDictationStat(raw: string | null | undefined): SentenceDictationStat | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as Partial<SentenceDictationStat>;
    if (typeof d?.count !== "number" || typeof d?.bestAcc !== "number" || typeof d?.updatedAt !== "number") {
      return null;
    }
    return {
      count: Math.max(0, Math.round(d.count)),
      bestAcc: Math.max(0, Math.min(100, Math.round(d.bestAcc))),
      lastAcc: typeof d.lastAcc === "number" ? Math.max(0, Math.min(100, Math.round(d.lastAcc))) : Math.max(0, Math.min(100, Math.round(d.bestAcc))),
      mode: d.mode === "blind" ? "blind" : "cloze",
      updatedAt: d.updatedAt,
    };
  } catch {
    return null;
  }
}

/** 合并同一句的本机与远端听写统计：保留最高正确率与最大次数，最近一次模式/分数按较新时间取 */
export function mergeSentenceDictationStat(
  local: SentenceDictationStat | null,
  remote: SentenceDictationStat | null,
): SentenceDictationStat | null {
  if (!local) return remote;
  if (!remote) return local;
  const newer = remote.updatedAt >= local.updatedAt ? remote : local;
  return {
    count: Math.max(local.count, remote.count),
    bestAcc: Math.max(local.bestAcc, remote.bestAcc),
    lastAcc: newer.lastAcc,
    mode: newer.mode,
    updatedAt: newer.updatedAt,
  };
}
