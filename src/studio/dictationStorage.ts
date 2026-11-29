import { useEffect, useState } from "react";
import { learnerStorage } from "@/lib/learnerStorage";
import {
  DICTATION_PREFIX,
  migrateLegacyDictationStorage,
  readSentenceDictationStat,
  type DictationPracticeMode,
  type SentenceDictationStat,
} from "./dictationKeys";

export type { DictationPracticeMode, SentenceDictationStat };

export const DICTATION_CHANGE_EVENT = "yz-sentence-dictation-change";

export function migrateLegacyDictationStats(): number {
  return migrateLegacyDictationStorage(learnerStorage);
}

export function getSentenceDictationStat(sentenceKey: string): SentenceDictationStat | null {
  migrateLegacyDictationStats();
  return readSentenceDictationStat(learnerStorage, sentenceKey);
}

export function patchSentenceDictationStat(sentenceKey: string, acc: number, mode: DictationPracticeMode): SentenceDictationStat {
  const prev = getSentenceDictationStat(sentenceKey);
  const rounded = Math.max(0, Math.min(100, Math.round(acc)));
  const next: SentenceDictationStat = {
    count: (prev?.count ?? 0) + 1,
    bestAcc: Math.max(prev?.bestAcc ?? 0, rounded),
    lastAcc: rounded,
    mode,
    updatedAt: Date.now(),
  };
  try {
    learnerStorage.setItem(DICTATION_PREFIX + sentenceKey, JSON.stringify(next));
  } catch {
    // 忽略本地存储空间不足，不打断练习流程
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(DICTATION_CHANGE_EVENT));
  }
  return next;
}

export function useSentenceDictationStat(sentenceKey: string | null): SentenceDictationStat | null {
  const [stat, setStat] = useState<SentenceDictationStat | null>(() =>
    sentenceKey ? getSentenceDictationStat(sentenceKey) : null,
  );

  useEffect(() => {
    setStat(sentenceKey ? getSentenceDictationStat(sentenceKey) : null);
    if (!sentenceKey) return;
    const sync = () => setStat(getSentenceDictationStat(sentenceKey));
    window.addEventListener(DICTATION_CHANGE_EVENT, sync);
    window.addEventListener("yz-sync", sync);
    return () => {
      window.removeEventListener(DICTATION_CHANGE_EVENT, sync);
      window.removeEventListener("yz-sync", sync);
    };
  }, [sentenceKey]);

  return stat;
}
