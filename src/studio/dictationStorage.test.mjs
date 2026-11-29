import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DICTATION_PREFIX,
  isDictationKey,
  LEGACY_DICTATION_KEY,
  mergeLegacyDictationIntoKv,
  mergeSentenceDictationStat,
  migrateLegacyDictationStorage,
  parseSentenceDictationStat,
  readSentenceDictationStat,
} from "./dictationKeys.ts";

test("isDictationKey 仅匹配单句听写前缀，不误匹配其他键", () => {
  assert.equal(isDictationKey("yz-dictation:cet4-2026-06-1:news1:13"), true);
  assert.equal(isDictationKey("yz-articles-read"), false);
  assert.equal(isDictationKey("yz-sentence-dictation-v1"), false);
});

test("mergeSentenceDictationStat 保留最高正确率与较新记录，不退化", () => {
  const older = parseSentenceDictationStat(JSON.stringify({ count: 2, bestAcc: 90, lastAcc: 90, mode: "cloze", updatedAt: 1000 }));
  const newer = parseSentenceDictationStat(JSON.stringify({ count: 1, bestAcc: 75, lastAcc: 75, mode: "blind", updatedAt: 2000 }));
  const merged = mergeSentenceDictationStat(older, newer);
  assert.deepEqual(merged, {
    count: 2,
    bestAcc: 90,
    lastAcc: 75,
    mode: "blind",
    updatedAt: 2000,
  });
});

test("migrateLegacyDictationStorage 一次性拆分多条未访问旧记录并删除旧键", () => {
  const map = new Map();
  const store = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
  store.setItem(
    LEGACY_DICTATION_KEY,
    JSON.stringify({
      "p1:s1:0": { count: 2, bestAcc: 85, lastAcc: 85, mode: "cloze", updatedAt: 1000 },
      "p2:s2:3": { count: 1, bestAcc: 60, lastAcc: 60, mode: "blind", updatedAt: 1500 },
    }),
  );
  // 假设其中一句已有部分新记录，合并时不能覆盖较高分
  store.setItem(`${DICTATION_PREFIX}p1:s1:0`, JSON.stringify({ count: 1, bestAcc: 95, lastAcc: 95, mode: "cloze", updatedAt: 2000 }));

  const migrated = migrateLegacyDictationStorage(store);
  assert.equal(migrated, 2);
  assert.equal(store.getItem(LEGACY_DICTATION_KEY), null);
  assert.deepEqual(JSON.parse(store.getItem(`${DICTATION_PREFIX}p1:s1:0`)), {
    count: 2,
    bestAcc: 95,
    lastAcc: 95,
    mode: "cloze",
    updatedAt: 2000,
  });
  assert.deepEqual(JSON.parse(store.getItem(`${DICTATION_PREFIX}p2:s2:3`)), {
    count: 1,
    bestAcc: 60,
    lastAcc: 60,
    mode: "blind",
    updatedAt: 1500,
  });
});

test("迁移写入抛出配额错误时保留旧键，且读取与备份兜底仍能拿到全部旧记录", () => {
  const map = new Map();
  let writes = 0;
  const store = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      writes++;
      // 第一条新键写入成功，第二条模拟 QuotaExceededError 失败
      if (k.startsWith(DICTATION_PREFIX) && writes >= 2) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      map.set(k, v);
    },
    removeItem: (k) => void map.delete(k),
  };
  map.set(
    LEGACY_DICTATION_KEY,
    JSON.stringify({
      "p1:s1:0": { count: 2, bestAcc: 85, lastAcc: 85, mode: "cloze", updatedAt: 1000 },
      "p2:s2:3": { count: 3, bestAcc: 92, lastAcc: 90, mode: "blind", updatedAt: 2500 },
    }),
  );

  const migrated = migrateLegacyDictationStorage(store);
  assert.equal(migrated, 0);
  // 旧整包键必须保留，不能丢失第二条记录
  assert.ok(store.getItem(LEGACY_DICTATION_KEY));

  // 单句读取回退合并：哪怕第二条还没写入独立新键，也能读到
  assert.equal(readSentenceDictationStat(store, "p1:s1:0")?.bestAcc, 85);
  assert.equal(readSentenceDictationStat(store, "p2:s2:3")?.count, 3);
  assert.equal(readSentenceDictationStat(store, "p2:s2:3")?.bestAcc, 92);

  // 备份兜底合并：即使迁移失败，导出 kv 仍能收齐两条 yz-dictation:* 记录且不丢较高统计
  const kv = {
    [`${DICTATION_PREFIX}p1:s1:0`]: JSON.stringify({ count: 1, bestAcc: 98, lastAcc: 98, mode: "cloze", updatedAt: 3000 }),
  };
  mergeLegacyDictationIntoKv(store, kv);
  assert.deepEqual(JSON.parse(kv[`${DICTATION_PREFIX}p1:s1:0`]), {
    count: 2,
    bestAcc: 98,
    lastAcc: 98,
    mode: "cloze",
    updatedAt: 3000,
  });
  assert.deepEqual(JSON.parse(kv[`${DICTATION_PREFIX}p2:s2:3`]), {
    count: 3,
    bestAcc: 92,
    lastAcc: 90,
    mode: "blind",
    updatedAt: 2500,
  });
});
