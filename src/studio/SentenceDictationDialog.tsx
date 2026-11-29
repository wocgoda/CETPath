import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowCounterClockwise,
  Check,
  Eye,
  Headphones,
  Microphone,
  Pause,
  Play,
  RepeatOnce,
  SpeakerHigh,
  Stop,
  Trash,
  Waveform,
  X,
} from "@phosphor-icons/react";
import { PaperDialog } from "@/components/overlay";
import { Badge, Button, Segmented } from "@/components/ui";
import { bumpDay } from "@/lib/db";
import { findTrans, loadTrans } from "@/lib/trans";
import { cn } from "@/lib/utils";
import { buildClozeTokens, diffSpokenWords, isAnswerMatch, type ClozeDifficulty, type SpokenDiffResult } from "@/studio/cloze";
import { patchSentenceDictationStat, useSentenceDictationStat } from "@/studio/dictationStorage";
import {
  deleteRecording,
  listRecordings,
  makeRecordingId,
  saveRecording,
  type StudioRecordingRow,
} from "@/studio/recordingStorage";
import { SentenceAudioBar, SpeakerTag } from "@/studio/SentenceAudioBar";
import type { SentenceClip } from "@/studio/sentenceClip";
import { useClipAudio } from "@/studio/useClipAudio";
import { useRecorder } from "@/studio/useRecorder";

type DrillMode = "cloze" | "blind" | "shadow" | "text";

const RATES = [0.8, 1, 1.2];
const DIFF_OPTIONS: { value: ClozeDifficulty; label: string }[] = [
  { value: "light", label: "关键词" },
  { value: "medium", label: "进阶" },
  { value: "full", label: "全句" },
];

function formatRecDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function LevelBars({ level, active }: { level: number; active: boolean }) {
  return (
    <span className="inline-flex h-4 items-end gap-[2px]" aria-hidden="true">
      {[0.18, 0.32, 0.48, 0.64, 0.8, 0.94].map((threshold, i) => {
        const lit = active && level >= threshold * 0.45;
        return (
          <span
            key={i}
            className={cn(
              "w-[3px] rounded-full transition-all duration-75",
              lit ? "bg-[var(--red)]" : "bg-[var(--ink-300)]/60",
            )}
            style={{ height: `${38 + i * 11}%` }}
          />
        );
      })}
    </span>
  );
}

export function SentenceDictationDialog({
  target,
  onClose,
}: {
  target: SentenceClip | null;
  onClose: () => void;
}) {
  const clip = useClipAudio(target?.audioSrc ?? null);
  const rec = useRecorder();
  const stat = useSentenceDictationStat(target?.key ?? null);

  const [mode, setMode] = useState<DrillMode>("cloze");
  const [difficulty, setDifficulty] = useState<ClozeDifficulty>("light");
  const [loop, setLoop] = useState(false);
  const [inputs, setInputs] = useState<Record<number, string>>({});
  const [checked, setChecked] = useState(false);
  const [peeked, setPeeked] = useState<Record<number, boolean>>({});
  const [blindInput, setBlindInput] = useState("");
  const [blindDiff, setBlindDiff] = useState<SpokenDiffResult | null>(null);
  const [fetchedZh, setFetchedZh] = useState<string | null>(null);
  const [showPrev, setShowPrev] = useState(false);
  const [sttConsent, setSttConsent] = useState(false);
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const [takes, setTakes] = useState<StudioRecordingRow[]>([]);
  const [playingTakeId, setPlayingTakeId] = useState<string | null>(null);
  const [seqStage, setSeqStage] = useState<"idle" | "orig" | "mine">("idle");

  const inputRefs = useRef<Record<number, HTMLInputElement | null>>({});
  const localAudioRef = useRef<HTMLAudioElement | null>(null);
  const blobUrlsRef = useRef<Record<string, string>>({});
  const seqCancelRef = useRef<{ cancelled: boolean } | null>(null);
  const targetKeyRef = useRef<string | null>(null);
  targetKeyRef.current = target?.key ?? null;

  const stopLocalPlayback = useCallback(() => {
    const audio = localAudioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      localAudioRef.current = null;
    }
    setPlayingTakeId(null);
  }, []);

  const stopCompareSequence = useCallback(() => {
    if (seqCancelRef.current) {
      seqCancelRef.current.cancelled = true;
      seqCancelRef.current = null;
    }
    stopLocalPlayback();
    setSeqStage("idle");
  }, [stopLocalPlayback]);

  const revokeAllBlobUrls = useCallback(() => {
    for (const url of Object.values(blobUrlsRef.current)) {
      URL.revokeObjectURL(url);
    }
    blobUrlsRef.current = {};
  }, []);

  useEffect(() => {
    clip.pause();
    stopCompareSequence();
    revokeAllBlobUrls();
    rec.clearError();
    setMode("cloze");
    setDifficulty("light");
    setLoop(false);
    setInputs({});
    setChecked(false);
    setPeeked({});
    setBlindInput("");
    setBlindDiff(null);
    setFetchedZh(null);
    setShowPrev(false);
    setSttConsent(false);
    setRecordingError(null);
    setTakes([]);

    if (!target) return;
    let live = true;
    void listRecordings(target.key).then((rows) => {
      if (live) setTakes(rows);
    });
    if (!target.translation) {
      void loadTrans(target.paperId).then((tf) => {
        if (!live) return;
        setFetchedZh(findTrans(tf, target.text));
      });
    }
    return () => {
      live = false;
      rec.cancelStart();
      stopCompareSequence();
      revokeAllBlobUrls();
    };
  }, [target, clip.pause, stopCompareSequence, revokeAllBlobUrls, rec.clearError, rec.cancelStart]);

  const handleClose = useCallback(() => {
    clip.pause();
    stopCompareSequence();
    rec.cancelStart();
    if (rec.recording) {
      void rec.stop();
    }
    onClose();
  }, [clip, stopCompareSequence, rec.cancelStart, rec.recording, rec.stop, onClose]);

  const playTakeAudio = useCallback(
    (row: StudioRecordingRow, onDone?: () => void) => {
      stopLocalPlayback();
      const url = (blobUrlsRef.current[row.id] ??= URL.createObjectURL(row.blob));
      const audio = new Audio(url);
      localAudioRef.current = audio;
      setPlayingTakeId(row.id);
      const finish = () => {
        if (localAudioRef.current === audio) {
          localAudioRef.current = null;
        }
        setPlayingTakeId(null);
        onDone?.();
      };
      audio.onended = finish;
      audio.onerror = finish;
      void audio.play().catch(finish);
    },
    [stopLocalPlayback],
  );

  const handleToggleRecord = useCallback(async () => {
    if (!target) return;
    if (rec.recording) {
      await rec.stop();
      return;
    }
    stopCompareSequence();
    clip.pause();
    rec.clearError();
    setRecordingError(null);
    const capturedKey = target.key;
    await rec.start({
      maxSec: 60,
      withStt: sttConsent,
      onComplete: (recorded) => {
        const row: StudioRecordingRow = {
          id: makeRecordingId(),
          targetKey: capturedKey,
          createdAt: Date.now(),
          durationSec: recorded.seconds,
          mime: recorded.mime,
          blob: recorded.blob,
          transcript: recorded.transcript,
        };
        void saveRecording(row).then((rows) => {
          if (targetKeyRef.current === capturedKey) {
            setTakes(rows);
            setRecordingError(null);
          }
        }).catch((error: unknown) => {
          if (targetKeyRef.current === capturedKey) {
            setRecordingError(error instanceof Error ? `录音保存失败：${error.message}` : "录音保存失败，请检查设备存储空间");
          }
        });
      },
    });
  }, [target, rec, stopCompareSequence, clip, sttConsent]);

  const handleDeleteTake = useCallback(
    async (id: string) => {
      if (!target) return;
      if (playingTakeId === id) {
        stopCompareSequence();
      }
      const existingUrl = blobUrlsRef.current[id];
      if (existingUrl) {
        URL.revokeObjectURL(existingUrl);
        delete blobUrlsRef.current[id];
      }
      const rows = await deleteRecording(id, target.key);
      if (targetKeyRef.current === target.key) {
        setTakes(rows);
      }
    },
    [target, playingTakeId, stopCompareSequence],
  );

  const latestTake = takes[0] ?? null;
  const shadowTranscriptDiff = useMemo(
    () => (target && latestTake?.transcript ? diffSpokenWords(target.text, latestTake.transcript) : null),
    [target, latestTake],
  );

  const handleToggleCompare = useCallback(async () => {
    if (!target || !latestTake) return;
    if (seqStage !== "idle") {
      stopCompareSequence();
      clip.pause();
      return;
    }
    if (rec.recording) return;
    stopLocalPlayback();
    const token = { cancelled: false };
    seqCancelRef.current = token;
    setSeqStage("orig");
    const ok = await clip.playRange(target.playStart, target.playEnd, {
      key: target.key,
      loop: false,
      minDuration: 0,
      onEnded: () => {
        if (token.cancelled) return;
        setSeqStage("mine");
        playTakeAudio(latestTake, () => {
          if (!token.cancelled) {
            seqCancelRef.current = null;
            setSeqStage("idle");
          }
        });
      },
    });
    if (!ok && !token.cancelled) {
      seqCancelRef.current = null;
      setSeqStage("idle");
    }
  }, [target, latestTake, seqStage, stopCompareSequence, clip, rec.recording, stopLocalPlayback, playTakeAudio]);

  const tokens = useMemo(
    () => (target ? buildClozeTokens(target.text, target.key, difficulty) : []),
    [target, difficulty],
  );
  const blanks = useMemo(() => tokens.filter((t) => t.blank && t.word), [tokens]);

  const resetCloze = useCallback(() => {
    setInputs({});
    setChecked(false);
    setPeeked({});
  }, []);

  const checkCloze = useCallback(() => {
    if (!target || !blanks.length || checked) return;
    let right = 0;
    for (const tok of blanks) {
      if (isAnswerMatch(inputs[tok.index] ?? "", tok.word ?? "")) right++;
    }
    const acc = Math.round((right / blanks.length) * 100);
    setChecked(true);
    patchSentenceDictationStat(target.key, acc, "cloze");
    void bumpDay({ questions: 1, correct: acc >= 80 ? 1 : 0 });
  }, [target, blanks, inputs, checked]);

  const checkBlind = useCallback(() => {
    if (!target || !blindInput.trim() || blindDiff) return;
    const res = diffSpokenWords(target.text, blindInput);
    setBlindDiff(res);
    patchSentenceDictationStat(target.key, res.score, "blind");
    void bumpDay({ questions: 1, correct: res.score >= 80 ? 1 : 0 });
  }, [target, blindInput, blindDiff]);

  const clozeRightCount = useMemo(() => {
    if (!checked) return 0;
    return blanks.filter((t) => isAnswerMatch(inputs[t.index] ?? "", t.word ?? "")).length;
  }, [checked, blanks, inputs]);

  const zh = target?.translation ?? fetchedZh;

  return (
    <>
      <audio ref={clip.audioRef} src={target?.audioSrc ?? undefined} preload="metadata" hidden />
      <PaperDialog
        open={!!target}
        onClose={handleClose}
        width={680}
        className="max-h-[90dvh] overflow-y-auto p-5 sm:p-6"
        title={
          target ? (
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Headphones className="size-5 text-[var(--blue)]" />
                  <span>单句精练</span>
                  {target.qNumber !== undefined && <Badge tone="primary">第 {target.qNumber} 题答案句</Badge>}
                  {stat && (
                    <Badge tone={stat.bestAcc >= 80 ? "success" : "neutral"}>
                      已练 {stat.count} 次 · 最佳 {stat.bestAcc}%
                    </Badge>
                  )}
                </div>
                <p className="mt-1 truncate text-[13px] font-normal text-[var(--ink-500)]">
                  {target.paperTitle} · {target.segmentLabel}
                </p>
              </div>
              <button
                type="button"
                onClick={handleClose}
                aria-label="关闭单句精练"
                className="gr-iconbtn -mt-1 -mr-1 shrink-0"
              >
                <X className="size-[18px]" />
              </button>
            </div>
          ) : null
        }
      >
        {target && (
        <div className="mt-4 space-y-4">
          <SentenceAudioBar
            clip={clip}
            playKey={target.key}
            start={target.playStart}
            end={target.playEnd}
            loop={loop}
            minDuration={0}
            ctxStart={target.prevPlayStart}
            ctxKey={target.prevPlayStart !== undefined ? `${target.key}:ctx` : undefined}
            badge={
              <div className="flex items-center gap-1.5">
                {RATES.map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => clip.setRate(r)}
                    className={cn(
                      "rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium tabular-nums transition",
                      clip.rate === r
                        ? "bg-[var(--blue)] text-white"
                        : "bg-white text-[var(--ink-500)] hover:text-[var(--ink)]",
                    )}
                  >
                    {r}x
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    const next = !loop;
                    setLoop(next);
                    clip.setActiveLoop(next);
                  }}
                  aria-pressed={loop}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium transition",
                    loop ? "bg-[var(--blue-tint)] text-[var(--blue)]" : "bg-white text-[var(--ink-500)] hover:text-[var(--ink)]",
                  )}
                >
                  <RepeatOnce className="size-3" /> 循环
                </button>
              </div>
            }
          />

          {clip.error && (
            <div className="flex items-center justify-between gap-2 rounded-[10px] border border-[var(--red)]/25 bg-[var(--red)]/5 px-3 py-2 text-[13px] text-[var(--red)]">
              <span>{clip.error}</span>
              <button
                type="button"
                onClick={() => void clip.playRange(target.playStart, target.playEnd, { key: target.key, loop, minDuration: 0 })}
                className="font-medium underline"
              >
                重试
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <Segmented
              label="精练模式"
              value={mode}
              onChange={(v) => {
                if (v !== "shadow") {
                  stopCompareSequence();
                }
                setMode(v);
              }}
              options={[
                { value: "cloze", label: "关键词听写" },
                { value: "blind", label: "盲听整句" },
                { value: "shadow", label: "跟读对比" },
                { value: "text", label: "核对原文" },
              ]}
            />
            {mode === "cloze" && (
              <div className="flex items-center gap-1">
                {DIFF_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      setDifficulty(opt.value);
                      resetCloze();
                    }}
                    className={cn(
                      "rounded-full px-2.5 py-1 text-[12px] font-medium transition",
                      difficulty === opt.value
                        ? "bg-[var(--blue-tint)] text-[var(--blue)]"
                        : "text-[var(--ink-500)] hover:bg-[var(--paper-50)] hover:text-[var(--ink)]",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {target.prevText && (
            <div>
              <button
                type="button"
                onClick={() => setShowPrev((v) => !v)}
                className="text-[12px] font-medium text-[var(--ink-500)] hover:text-[var(--blue)]"
              >
                {showPrev ? "收起前一句" : "查看前一句语境"}
              </button>
              {showPrev && (
                <p className="serif mt-1.5 flex items-start gap-2 rounded-[10px] bg-[var(--paper-50)] px-3 py-2 text-[14px] leading-6 text-[var(--ink-500)]">
                  <SpeakerTag speaker={target.prevSpeaker} reliable={target.speakerReliable} />
                  <span>{target.prevText}</span>
                </p>
              )}
            </div>
          )}

          {mode === "cloze" && (
            <div className="space-y-3 rounded-[12px] border border-[var(--line)] bg-white p-4">
              <div className="serif flex flex-wrap items-baseline gap-y-2.5 text-[16px] leading-[2.1] text-[var(--ink)]">
                {target.speaker && (
                  <span className="mr-2 self-center">
                    <SpeakerTag speaker={target.speaker} reliable={target.speakerReliable} />
                  </span>
                )}
                {tokens.map((tok) => {
                  if (!tok.blank || !tok.word) {
                    return (
                      <span key={tok.index} className="whitespace-pre-wrap">
                        {tok.text}
                      </span>
                    );
                  }
                  const expected = tok.word;
                  const val = inputs[tok.index] ?? "";
                  const isPeeked = !!peeked[tok.index];
                  const ok = checked && isAnswerMatch(val, expected);
                  const bad = checked && !ok;
                  const blankPos = blanks.findIndex((b) => b.index === tok.index);
                  return (
                    <span key={tok.index} className="inline-flex flex-wrap items-baseline gap-1">
                      <input
                        ref={(el) => {
                          inputRefs.current[tok.index] = el;
                        }}
                        type="text"
                        value={isPeeked && !val ? expected : val}
                        onChange={(e) => {
                          const v = e.target.value;
                          setInputs((prev) => ({ ...prev, [tok.index]: v }));
                          if (checked) setChecked(false);
                        }}
                        onKeyDown={(e) => {
                          if (e.key !== "Enter") return;
                          e.preventDefault();
                          const nextBlank = blanks[blankPos + 1];
                          if (nextBlank) {
                            inputRefs.current[nextBlank.index]?.focus();
                          } else {
                            checkCloze();
                          }
                        }}
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        aria-label={`第 ${blankPos + 1} 个空`}
                        style={{ width: `${Math.max(4, Math.min(18, expected.length + 2))}ch` }}
                        className={cn(
                          "mx-0.5 border-b-2 bg-[var(--paper-50)] px-1.5 py-0.5 text-center font-[family-name:var(--font-mono)] text-[15px] leading-6 outline-none transition",
                          ok
                            ? "border-[var(--green,#16a34a)] bg-emerald-50 text-emerald-700"
                            : bad
                              ? "border-[var(--red)] bg-red-50 text-[var(--red)]"
                              : isPeeked
                                ? "border-[var(--blue)] text-[var(--blue)]"
                                : "border-[var(--line-control)] focus:border-[var(--blue)] focus:bg-white",
                        )}
                      />
                      {bad && (
                        <span className="rounded-[5px] bg-emerald-50 px-1.5 text-[12px] leading-5 font-semibold text-emerald-700">
                          {expected}
                        </span>
                      )}
                      {!checked && !isPeeked && !val && (
                        <button
                          type="button"
                          onClick={() => setPeeked((prev) => ({ ...prev, [tok.index]: true }))}
                          className="text-[var(--ink-400)] hover:text-[var(--blue)]"
                          title="提示这一空"
                          aria-label={`提示第 ${blankPos + 1} 个空`}
                        >
                          <Eye className="size-3.5" />
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>

              {checked && (
                <div
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-2 rounded-[10px] px-3 py-2 text-[13px]",
                    clozeRightCount === blanks.length ? "bg-emerald-50 text-emerald-800" : "bg-[var(--paper-50)] text-[var(--ink-700)]",
                  )}
                >
                  <span>
                    命中 <b>{clozeRightCount}</b> / {blanks.length} 个关键词（
                    {Math.round((clozeRightCount / Math.max(1, blanks.length)) * 100)}%）
                  </span>
                  {zh && <span className="text-[var(--ink-500)]">{zh}</span>}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <Button size="sm" onClick={resetCloze}>
                  <ArrowCounterClockwise className="size-3.5" /> 清空重填
                </Button>
                <Button variant="primary" size="sm" onClick={checkCloze} disabled={!blanks.length || checked}>
                  <Check className="size-3.5" weight="bold" /> {checked ? "已核对" : "核对答案"}
                </Button>
              </div>
            </div>
          )}

          {mode === "blind" && (
            <div className="space-y-3 rounded-[12px] border border-[var(--line)] bg-white p-4">
              <textarea
                value={blindInput}
                onChange={(e) => {
                  setBlindInput(e.target.value);
                  if (blindDiff) setBlindDiff(null);
                }}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                    e.preventDefault();
                    checkBlind();
                  }
                }}
                rows={3}
                placeholder="盲听这句后，输入你听到的英文整句…"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full rounded-[10px] border border-[var(--line)] bg-[var(--paper-50)] px-3 py-2 text-[14px] leading-6 text-[var(--ink)] outline-none focus:border-[var(--blue)] focus:bg-white"
              />

              {blindDiff && (
                <div className="space-y-2 rounded-[10px] bg-[var(--paper-50)] p-3">
                  <div className="flex items-center justify-between text-[13px] font-medium text-[var(--ink-700)]">
                    <span>
                      词级命中 <b>{blindDiff.hitCount}</b> / {blindDiff.total}（{blindDiff.score}%）
                    </span>
                    <span className="text-[12px] text-[var(--ink-500)]">红字为漏听或拼写偏差</span>
                  </div>
                  <p className="serif flex flex-wrap gap-x-1.5 gap-y-1 text-[15px] leading-7">
                    {blindDiff.items.map((item, idx) => (
                      <span
                        key={idx}
                        className={cn(
                          item.hit
                            ? "text-emerald-700"
                            : "rounded-[4px] bg-red-50 px-1 text-[var(--red)] underline decoration-[var(--red)]/60 decoration-2 underline-offset-4",
                        )}
                      >
                        {item.word}
                      </span>
                    ))}
                  </p>
                  {zh && <p className="text-[13px] leading-6 text-[var(--ink-500)]">{zh}</p>}
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                <Button
                  size="sm"
                  onClick={() => {
                    setBlindInput("");
                    setBlindDiff(null);
                  }}
                >
                  <ArrowCounterClockwise className="size-3.5" /> 清空
                </Button>
                <Button variant="primary" size="sm" onClick={checkBlind} disabled={!blindInput.trim() || !!blindDiff}>
                  <Check className="size-3.5" weight="bold" /> {blindDiff ? "已比对" : "比对原句"}
                </Button>
              </div>
            </div>
          )}

          {mode === "shadow" && (
            <div className="space-y-3 rounded-[12px] border border-[var(--line)] bg-white p-4">
              <div className="space-y-1.5">
                <p className="serif flex items-start gap-2 text-[16px] leading-7 text-[var(--ink)]">
                  <SpeakerTag speaker={target.speaker} reliable={target.speakerReliable} />
                  <span>{target.text}</span>
                </p>
                {zh && <p className="text-[13px] leading-6 text-[var(--ink-500)]">{zh}</p>}
              </div>

              {(!rec.supported || !rec.secureOk) && (
                <div className="rounded-[10px] border border-[var(--amber)]/30 bg-[var(--amber)]/5 px-3 py-2 text-[13px] text-[var(--ink-700)]">
                  {!rec.secureOk
                    ? "麦克风录音需要 HTTPS 安全环境或 App 内使用。"
                    : "当前浏览器或设备不支持麦克风录音。"}
                </div>
              )}

              {rec.error && (
                <div className="rounded-[10px] border border-[var(--red)]/25 bg-[var(--red)]/5 px-3 py-2 text-[13px] text-[var(--red)]">
                  {rec.error}
                </div>
              )}

              {recordingError && (
                <div role="alert" className="rounded-[10px] border border-[var(--red)]/25 bg-[var(--red)]/5 px-3 py-2 text-[13px] text-[var(--red)]">
                  {recordingError}
                </div>
              )}

              <div className="space-y-2 rounded-[10px] bg-[var(--paper-50)] px-3 py-2.5 text-[12px] leading-5 text-[var(--ink-600)]">
                <p>跟读录音保存在本机，不会加入云端同步或 JSON 备份；清理浏览器数据或更换设备后无法恢复。</p>
                {rec.sttSupported ? (
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={sttConsent}
                      disabled={rec.recording}
                      onChange={(event) => setSttConsent(event.target.checked)}
                      className="mt-1"
                    />
                    <span>启用浏览器语音识别辅助比对。识别过程可能由浏览器提供的在线服务处理语音，默认关闭。</span>
                  </label>
                ) : (
                  <p>当前浏览器不支持语音识别，仍可录音并回放。</p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant={rec.recording ? "danger" : "primary"}
                  size="sm"
                  onClick={() => void handleToggleRecord()}
                  disabled={!rec.supported || !rec.secureOk}
                >
                  {rec.recording ? (
                    <>
                      <Stop className="size-3.5" weight="fill" /> 停止录音 ({formatRecDuration(rec.seconds)})
                    </>
                  ) : (
                    <>
                      <Microphone className="size-3.5" weight="fill" /> {latestTake ? "再录一遍" : "开始跟读录音"}
                    </>
                  )}
                </Button>

                {rec.recording && (
                  <span className="inline-flex items-center gap-2 rounded-[8px] bg-[var(--red)]/5 px-2.5 py-1 text-[12px] text-[var(--red)]">
                    <LevelBars level={rec.level} active={rec.recording} />
                    <span>正在录音…</span>
                  </span>
                )}

                {latestTake && !rec.recording && (
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        if (playingTakeId === latestTake.id && seqStage === "idle") {
                          stopCompareSequence();
                        } else {
                          stopCompareSequence();
                          clip.pause();
                          playTakeAudio(latestTake);
                        }
                      }}
                    >
                      {playingTakeId === latestTake.id && seqStage === "idle" ? (
                        <>
                          <Pause className="size-3.5" weight="fill" /> 暂停我的跟读
                        </>
                      ) : (
                        <>
                          <Waveform className="size-3.5" /> 听我的跟读
                        </>
                      )}
                    </Button>

                    <Button
                      variant={seqStage !== "idle" ? "primary" : "secondary"}
                      size="sm"
                      onClick={() => void handleToggleCompare()}
                    >
                      {seqStage === "idle" ? (
                        <>
                          <SpeakerHigh className="size-3.5" /> 原声 → 我的跟读
                        </>
                      ) : (
                        <>
                          <Stop className="size-3.5" weight="fill" />{" "}
                          {seqStage === "orig" ? "原声播放中（点击停止）" : "我的跟读中（点击停止）"}
                        </>
                      )}
                    </Button>
                  </>
                )}
              </div>

              {rec.recording && rec.liveTranscript && (
                <p className="rounded-[8px] bg-[var(--paper-50)] px-3 py-2 text-[13px] text-[var(--ink-700)]">
                  实时识别：{rec.liveTranscript}
                </p>
              )}

              {shadowTranscriptDiff && !rec.recording && (
                <div className="space-y-1.5 rounded-[10px] border border-[var(--line)] bg-[var(--paper-50)] p-3">
                  <div className="flex items-center justify-between text-[12px]">
                    <span className="font-medium text-[var(--ink-700)]">语音识别参考比对（仅供参考）</span>
                    <Badge tone={shadowTranscriptDiff.score >= 80 ? "success" : "accent"}>
                      词面重合度 {shadowTranscriptDiff.score}%
                    </Badge>
                  </div>
                  <p className="flex flex-wrap gap-1.5 text-[14px] leading-6">
                    {shadowTranscriptDiff.items.map((w, i) => (
                      <span
                        key={i}
                        className={cn(
                          "rounded px-1",
                          w.hit ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-[var(--red)]",
                        )}
                      >
                        {w.word}
                      </span>
                    ))}
                  </p>
                </div>
              )}

              {takes.length > 0 && (
                <div className="space-y-1.5 border-t border-[var(--line)] pt-2.5">
                  <p className="text-[12px] font-medium text-[var(--ink-500)]">本句跟读记录（保留最近 {takes.length} 条）</p>
                  <div className="space-y-1">
                    {takes.map((row, idx) => {
                      const active = playingTakeId === row.id;
                      return (
                        <div
                          key={row.id}
                          className="flex items-center justify-between gap-2 rounded-[8px] border border-[var(--line)] bg-[var(--paper-50)] px-2.5 py-1.5 text-[12px]"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              if (active) {
                                stopCompareSequence();
                              } else {
                                stopCompareSequence();
                                clip.pause();
                                playTakeAudio(row);
                              }
                            }}
                            className="inline-flex min-w-0 flex-1 items-center gap-2 text-left text-[var(--ink)] hover:text-[var(--blue)]"
                          >
                            {active ? <Pause className="size-3.5 shrink-0" weight="fill" /> : <Play className="size-3.5 shrink-0" weight="fill" />}
                            <span className="font-medium">{idx === 0 ? "最新跟读" : `第 ${takes.length - idx} 次`}</span>
                            <span className="tabular-nums text-[var(--ink-500)]">{formatRecDuration(row.durationSec)}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteTake(row.id)}
                            aria-label="删除录音"
                            className="rounded p-1 text-[var(--ink-500)] hover:bg-white hover:text-[var(--red)]"
                          >
                            <Trash className="size-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {mode === "text" && (
            <div className="space-y-2.5 rounded-[12px] border border-[var(--line)] bg-white p-4">
              <p className="serif flex items-start gap-2 text-[16px] leading-7 text-[var(--ink)]">
                <SpeakerTag speaker={target.speaker} reliable={target.speakerReliable} />
                <span>{target.text}</span>
              </p>
              {zh && <p className="text-[14px] leading-6 text-[var(--ink-700)]">{zh}</p>}
            </div>
          )}
        </div>
      )}
      </PaperDialog>
    </>
  );
}
