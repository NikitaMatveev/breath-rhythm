import type { PlannedCycle } from './sequence';

/** Журнал записанной сессии. Все времена — секунды от начала записи. */
export interface SessionJournal {
  id: string;
  createdAt: string;
  seed: number;
  sampleRate: number;
  durationSec: number;
  warmupEndSec: number;
  /** Сдвиг: время начала сессии (вдох первого цикла) относительно начала записи */
  sessionOffsetSec: number;
  cycles: (PlannedCycle & { startRec: number; exhaleStartRec: number })[];
  microphone: string;
  referenceVolume: number;
  stoppedEarly: boolean;
  config: unknown;
}

export interface SessionLabels {
  id: string;
  /** Начала выдохов, отмеченные вручную, с от начала записи */
  exhales: number[];
  complete: boolean;
  updatedAt: string;
}

const DB = 'breath-rhythm-stage1';

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore('journals', { keyPath: 'id' });
      db.createObjectStore('audio');
      db.createObjectStore('labels', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function tx<T>(stores: string[], mode: IDBTransactionMode, fn: (t: IDBTransaction) => IDBRequest<T> | void): Promise<T> {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(stores, mode);
    const req = fn(t);
    t.oncomplete = () => res(req ? req.result : (undefined as T));
    t.onerror = () => rej(t.error);
  });
}

export const store = {
  saveSession: (j: SessionJournal, wav: Blob) =>
    tx(['journals', 'audio'], 'readwrite', (t) => {
      t.objectStore('journals').put(j);
      t.objectStore('audio').put(wav, j.id);
    }),
  listJournals: () => tx<SessionJournal[]>(['journals'], 'readonly', (t) => t.objectStore('journals').getAll()),
  getAudio: (id: string) => tx<Blob>(['audio'], 'readonly', (t) => t.objectStore('audio').get(id)),
  getLabels: (id: string) => tx<SessionLabels | undefined>(['labels'], 'readonly', (t) => t.objectStore('labels').get(id)),
  listLabels: () => tx<SessionLabels[]>(['labels'], 'readonly', (t) => t.objectStore('labels').getAll()),
  saveLabels: (l: SessionLabels) => tx(['labels'], 'readwrite', (t) => { t.objectStore('labels').put(l); }),
  deleteSession: (id: string) =>
    tx(['journals', 'audio', 'labels'], 'readwrite', (t) => {
      t.objectStore('journals').delete(id);
      t.objectStore('audio').delete(id);
      t.objectStore('labels').delete(id);
    }),
};
