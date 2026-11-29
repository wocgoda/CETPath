import Dexie, { type EntityTable } from "dexie";
import { IDBKeyRange as fakeIDBKeyRange, indexedDB as fakeIndexedDB } from "fake-indexeddb";
import { memoryDb } from "@/lib/db";
import { databaseName, learner } from "@/lib/learner";

export interface StudioRecordingRow {
  id: string;
  targetKey: string;
  createdAt: number;
  durationSec: number;
  mime: string;
  blob: Blob;
  transcript?: string;
}

const MAX_RECORDINGS_PER_TARGET = 5;

type StudioAudioDb = Dexie & {
  recordings: EntityTable<StudioRecordingRow, "id">;
};

const dbPool = new Map<string, StudioAudioDb>();

export function recordingDatabaseName(who = learner): string {
  return databaseName(who).replace(/^yingyu-zhidao/, "yingyu-studio-audio");
}

function getAudioDb(): StudioAudioDb {
  const name = recordingDatabaseName(learner);
  let inst = dbPool.get(name);
  if (!inst) {
    inst = new Dexie(
      name,
      memoryDb ? { indexedDB: fakeIndexedDB, IDBKeyRange: fakeIDBKeyRange } : undefined,
    ) as StudioAudioDb;
    inst.version(1).stores({
      recordings: "id, targetKey, createdAt",
    });
    dbPool.set(name, inst);
  }
  return inst;
}

export function makeRecordingId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function listRecordings(targetKey: string): Promise<StudioRecordingRow[]> {
  try {
    const rows = await getAudioDb().recordings.where("targetKey").equals(targetKey).toArray();
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

export async function saveRecording(row: StudioRecordingRow): Promise<StudioRecordingRow[]> {
  const adb = getAudioDb();
  await adb.recordings.put(row);
  const all = await listRecordings(row.targetKey);
  if (all.length > MAX_RECORDINGS_PER_TARGET) {
    const dropIds = all.slice(MAX_RECORDINGS_PER_TARGET).map((x) => x.id);
    await adb.recordings.bulkDelete(dropIds);
  }
  return listRecordings(row.targetKey);
}

export async function deleteRecording(id: string, targetKey: string): Promise<StudioRecordingRow[]> {
  const adb = getAudioDb();
  await adb.recordings.delete(id);
  return listRecordings(targetKey);
}

export async function clearCurrentLearnerRecordings(): Promise<void> {
  await getAudioDb().recordings.clear();
}
