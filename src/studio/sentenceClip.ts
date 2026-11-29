import { findAudioLine, type AudioLine, type ExplainFields, type Paper, type Question } from "@/lib/papers";
import { computePlayWindow } from "./playWindow";

const SPEAKER_PREFIX_RE = /^\s*(?:M|W|Man|Woman)\s*[:：]\s*/;

export interface SentenceClip {
  key: string;
  paperId: string;
  paperTitle: string;
  audioSrc: string;
  segmentId: string;
  segmentLabel: string;
  lineIndex: number;
  text: string;
  speaker?: string;
  speakerReliable: boolean;
  start: number;
  end: number;
  playStart: number;
  playEnd: number;
  prevPlayStart?: number;
  prevText?: string;
  prevSpeaker?: string;
  qNumber?: number;
  translation?: string;
}

export { computePlayWindow };

/** 按定位信息解析听力题在逐字稿中对应的段落和句序号 */
export function resolvePaperAudioLine(
  paper: Paper,
  q: Question,
  loc?: ExplainFields["locate"],
): { segment: string; index: number } | null {
  if (!paper.audio || !loc) return null;
  if (loc.line) return loc.line;
  let segId: string | undefined;
  for (const s of paper.sections) {
    for (const g of s.groups) {
      if (g.audioSegment && g.questions.some((item) => item.id === q.id)) {
        segId = g.audioSegment;
        break;
      }
    }
    if (segId) break;
  }
  return loc.quote ? findAudioLine(paper.audio, loc.quote, segId) : null;
}

function cleanLineText(line: AudioLine): string {
  const raw = line.text.trim();
  return line.speaker ? raw.replace(SPEAKER_PREFIX_RE, "").trim() : raw;
}

/** 构造单句精练所需的完整上下文（音频源、防串音时间窗、前句衔接、题号与译文） */
export function buildSentenceClip(
  paper: Paper,
  segmentId: string,
  lineIndex: number,
  q?: Question,
): SentenceClip | null {
  const audio = paper.audio;
  if (!audio) return null;
  const seg = audio.segments.find((s) => s.id === segmentId);
  if (!seg || lineIndex < 0 || lineIndex >= seg.lines.length) return null;
  const cur = seg.lines[lineIndex];
  const text = cleanLineText(cur);
  if (!text) return null;

  const { playStart, playEnd } = computePlayWindow(seg.lines, lineIndex, seg.start, seg.end);
  const prevLine = lineIndex > 0 ? seg.lines[lineIndex - 1] : undefined;
  const prevWindow = prevLine ? computePlayWindow(seg.lines, lineIndex - 1, seg.start, seg.end) : undefined;

  return {
    key: `${paper.id}:${seg.id}:${lineIndex}`,
    paperId: paper.id,
    paperTitle: paper.title,
    audioSrc: audio.src,
    segmentId: seg.id,
    segmentLabel: seg.label,
    lineIndex,
    text,
    speaker: cur.speaker,
    speakerReliable: seg.speakerSource !== "pitch",
    start: cur.start,
    end: cur.end,
    playStart,
    playEnd,
    prevPlayStart: prevWindow?.playStart,
    prevText: prevLine ? cleanLineText(prevLine) : undefined,
    prevSpeaker: prevLine?.speaker,
    qNumber: q?.number,
    translation: q?.explain?.translation,
  };
}
