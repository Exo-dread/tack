import { focusRecord, isObject, readFocus, readSheetRecord, readSpaceRecord, readTaskRecord, sheetRecord, spaceRecord, taskRecord } from '../model/file';
import { isPlausibleStamp, isStamp, MAX_AHEAD_MS, stampTime, ZERO, type Stamp } from '../model/hlc';
import { MAX_FILE_BYTES, MAX_NOTE_TEXT, MAX_RECORDS, MAX_TAKEN, MAX_TAKEN_BYTES, MAX_TASK_TEXT, MAX_TRICKLE, MAX_TRICKLE_BYTES } from '../model/limits';
import { mergeSheet, mergeSpace, mergeTask } from '../model/merge';
import { MAX_SPACE_NAME } from '../model/spaces';
import { wellFormedValues } from '../model/text';
import type { Focus, Sheet, Space, Task, WorkspaceData } from '../model/types';

/**
 * A device file: everything one device knows, written only by that device, read by all the
 * others. The sync folder holds one per device (`<device id>.json`), so devices never write the
 * same file and a sync client can't make "conflicted copies" of anything that matters.
 *
 *   format, version   what this is (a newer, incompatible Tack would bump `version`)
 *   device            the writer's id: the same id its clock puts in every stamp
 *   name, app         for people: "Tack Focus on Android", "Tack Focus 1.1.0"
 *   written           the writer's clock when it wrote the file (later than every stamp inside)
 *   seen              for each other device, the `written` of the latest version of its file
 *                     merged into this one (directly, or through a third device's file)
 *   focus, tasks, sheets   live records, exactly as in tack.json's tackFocus section (a record's
 *                     `space` and its clock only once it has been put in one)
 *   spaces            live spaces, only once there are any
 *   deleted           deleted records, as id → the clock of the deletion. Deletions are kept
 *                     for good while sync is on (about 45 bytes each), so a copy that's out of
 *                     date (a device back after months, a file uploaded late) can never bring
 *                     back something that was deleted.
 */

export const DEVICE_FORMAT = 'tack-sync-device';
export const DEVICE_VERSION = 1;
/**
 * Limits inside a device file (model/limits.ts), far beyond any real use. A file over them is
 * refused whole (and set aside), and an over-long record is skipped, so a damaged or crafted file
 * can't swell every device's own file for good. Tack for Windows uses the same numbers. (A space
 * name is the one thing cut rather than skipped: every device keeps names to MAX_SPACE_NAME
 * wherever they come from, so no device can hold a name its peers would refuse.) A file with
 * more `seen` entries than MAX_SEEN isn't refused: it's marked `seenOver` (see trimSeen).
 */
export const MAX_SEEN = 1_000;
export { MAX_FILE_BYTES, MAX_NOTE_TEXT, MAX_RECORDS, MAX_SPACE_NAME, MAX_TAKEN, MAX_TAKEN_BYTES, MAX_TASK_TEXT, MAX_TRICKLE, MAX_TRICKLE_BYTES };

const DEVICE_ID = /^[0-9A-Za-z]{4,32}$/;
const FILE_NAME = /^([0-9A-Za-z]{4,32})\.json$/;
const RECORD_ID = /^[\w-]{1,64}$/;

export interface DeviceFile {
  format: typeof DEVICE_FORMAT;
  version: number;
  device: string;
  name: string;
  app: string;
  written: Stamp;
  seen: Record<string, Stamp>;
  focus: Focus;
  /** Live and deleted records (deleted ones carry only their id and deletion clock). */
  tasks: Task[];
  sheets: Sheet[];
  spaces: Space[];
  /**
   * More `seen` claims than any device writes (passed on by a version before trimSeen, from a
   * crafted file): only those about the reader and the devices in the folder count (engine.ts).
   */
  seenOver?: boolean;
}

export const isDeviceId = (id: unknown): id is string => typeof id === 'string' && DEVICE_ID.test(id);

export const fileName = (device: string): string => `${device}.json`;

/** The device a file in the folder belongs to, or null for anything else (sync clients' copies, temp files). */
export function deviceOfFile(name: string): string | null {
  return FILE_NAME.exec(name)?.[1] ?? null;
}

/** A deleted task as a device file carries it: just enough to win against any older copy. */
export function deadTask(id: string, deleted: Stamp): Task {
  return { id, text: '', created: '', completed: null, order: 'V', deleted: true, space: '', clk: { text: ZERO, completed: ZERO, order: ZERO, deleted, space: ZERO } };
}

export function deadSheet(id: string, deleted: Stamp): Sheet {
  return { id, text: '', updated: '', order: 'V', deleted: true, space: '', clk: { text: ZERO, order: ZERO, deleted, space: ZERO } };
}

export function deadSpace(id: string, deleted: Stamp): Space {
  return { id, name: '', order: 'V', deleted: true, clk: { name: ZERO, order: ZERO, deleted } };
}

/**
 * The file's content, key by key (never memory's objects as they are): with no spaces and nothing
 * put in one, it's byte for byte what versions before spaces wrote. Tack for Windows writes the same.
 */
export function makeDeviceFile(
  data: WorkspaceData,
  meta: { device: string; name: string; app: string; written: Stamp; seen: Record<string, Stamp> },
): Record<string, unknown> {
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const gone = (records: { id: string; deleted: boolean; clk: { deleted: Stamp } }[]) => {
    // No prototype: an id such as "__proto__" stays a plain key.
    const out: Record<string, Stamp> = Object.create(null);
    for (const r of records.filter((x) => x.deleted).sort(byId)) out[r.id] = r.clk.deleted;
    return out;
  };
  const spaces = data.spaces ?? [];
  const live = spaces.filter((s) => !s.deleted).sort(byId);
  const deadSpaces = gone(spaces);
  return {
    format: DEVICE_FORMAT,
    version: DEVICE_VERSION,
    device: meta.device,
    name: meta.name,
    app: meta.app,
    written: meta.written,
    seen: sortedMap(meta.seen, meta.device),
    focus: focusRecord(data.focus),
    tasks: data.tasks.filter((t) => !t.deleted).sort(byId).map((t) => taskRecord(t)),
    sheets: data.sheets.filter((s) => !s.deleted).sort(byId).map((s) => sheetRecord(s)),
    ...(live.length ? { spaces: live.map((s) => spaceRecord(s)) } : {}),
    deleted: {
      tasks: gone(data.tasks),
      sheets: gone(data.sheets),
      ...(Object.keys(deadSpaces).length ? { spaces: deadSpaces } : {}),
    },
  };
}

export function serializeDeviceFile(file: Record<string, unknown>): string {
  return JSON.stringify(file, wellFormedValues);
}

/**
 * Why a device file isn't used. 'full' is never thrown by the reader: the engine sets a file aside
 * so when taking it in would leave this device holding more than it takes from elsewhere.
 * 'ahead': written further in the future than this device's clock accepts. That passes with time,
 * so `due` says when (ms): the engine reads the file again then, changed or not.
 */
export class DeviceFileError extends Error {
  constructor(
    readonly reason: 'unreadable' | 'newer' | 'mismatch' | 'full' | 'ahead',
    readonly due?: number,
  ) {
    super(
      reason === 'newer'
        ? 'Written by a newer version of Tack'
        : reason === 'mismatch'
          ? 'Device id does not match the file name'
          : reason === 'full'
            ? 'Holds more than this device takes in'
            : reason === 'ahead'
              ? 'Written too far in the future'
              : 'Not a readable Tack device file',
    );
  }
}

/**
 * Reads a device file, checking everything: a damaged or hand-edited file costs that file's
 * records at worst, never the rest. `device` is the id its name says it belongs to.
 */
export function parseDeviceFile(text: string, device: string, now = Date.now()): DeviceFile {
  if (text.length > MAX_FILE_BYTES) throw new DeviceFileError('unreadable');
  let doc: unknown;
  try {
    // Lone surrogates ("\ud800") are valid JSON but not text: they become U+FFFD here, so they
    // can never travel on to Tack for Windows, which can't read them.
    doc = JSON.parse(text.replace(/^﻿/, ''), wellFormedValues);
  } catch {
    throw new DeviceFileError('unreadable');
  }
  if (!isObject(doc) || doc.format !== DEVICE_FORMAT || typeof doc.version !== 'number' || !Number.isInteger(doc.version) || doc.version < 1) {
    throw new DeviceFileError('unreadable');
  }
  if (doc.version > DEVICE_VERSION) throw new DeviceFileError('newer');
  if (doc.device !== device || !isDeviceId(doc.device)) throw new DeviceFileError('mismatch');
  if (!isStamp(doc.written) || !Array.isArray(doc.tasks) || !Array.isArray(doc.sheets)) {
    throw new DeviceFileError('unreadable');
  }
  // Not damaged: an honest device writes one too, after taking in a clock this one, a little behind,
  // doesn't accept yet.
  if (!isPlausibleStamp(doc.written, now)) throw new DeviceFileError('ahead', stampTime(doc.written) - MAX_AHEAD_MS);
  const deleted = isObject(doc.deleted) ? doc.deleted : {};
  // Files from before spaces have none (and anything but a list is none).
  const rawSpaces = Array.isArray(doc.spaces) ? doc.spaces : [];
  const count = (map: unknown) => (isObject(map) ? Object.keys(map).length : 0);
  const records = doc.tasks.length + doc.sheets.length + rawSpaces.length + count(deleted.tasks) + count(deleted.sheets) + count(deleted.spaces);
  if (records > MAX_RECORDS) throw new DeviceFileError('unreadable');
  // More `seen` claims than any device writes: the file is still read, and only its claims about
  // devices that matter count (engine.ts). Versions before trimSeen passed a crafted file's claims
  // on, and refusing their files would stop sync between them for good.
  const seenOver = count(doc.seen) > MAX_SEEN;

  // Duplicate ids (only a hand edit makes them) merge rather than one silently replacing the other.
  const tasks = new Map<string, Task>();
  const addTask = (t: Task | null) => {
    if (t && t.text.length <= MAX_TASK_TEXT) tasks.set(t.id, mergeTask(tasks.get(t.id), t).value);
  };
  const sheets = new Map<string, Sheet>();
  const addSheet = (s: Sheet | null) => {
    if (s && s.text.length <= MAX_NOTE_TEXT) sheets.set(s.id, mergeSheet(sheets.get(s.id), s).value);
  };
  const spaces = new Map<string, Space>();
  // Names arrive cut to MAX_SPACE_NAME (readSpaceRecord), as every device keeps them.
  const addSpace = (s: Space | null) => {
    if (s) spaces.set(s.id, mergeSpace(spaces.get(s.id), s).value);
  };
  doc.tasks.forEach((raw) => addTask(readTaskRecord(raw, now)));
  doc.sheets.forEach((raw) => addSheet(readSheetRecord(raw, now)));
  rawSpaces.forEach((raw) => addSpace(readSpaceRecord(raw, now)));
  for (const [id, stamp] of entries(deleted.tasks, now)) addTask(deadTask(id, stamp));
  for (const [id, stamp] of entries(deleted.sheets, now)) addSheet(deadSheet(id, stamp));
  for (const [id, stamp] of entries(deleted.spaces, now)) addSpace(deadSpace(id, stamp));

  return {
    format: DEVICE_FORMAT,
    version: doc.version,
    device,
    name: typeof doc.name === 'string' ? doc.name.slice(0, 100) : '',
    app: typeof doc.app === 'string' ? doc.app.slice(0, 100) : '',
    written: doc.written,
    seen: Object.fromEntries(entries(doc.seen, now).filter(([k]) => isDeviceId(k))),
    focus: readFocus(doc.focus, now),
    tasks: [...tasks.values()],
    sheets: [...sheets.values()],
    spaces: [...spaces.values()],
    ...(seenOver ? { seenOver } : {}),
  };
}

/** Well-formed `id: clock` pairs of a JSON object (anything else is skipped). */
function entries(raw: unknown, now: number): [string, Stamp][] {
  if (!isObject(raw)) return [];
  return Object.entries(raw).filter((e): e is [string, Stamp] => RECORD_ID.test(e[0]) && isPlausibleStamp(e[1], now));
}

/**
 * Keeps this device's `seen` (changed in place) within MAX_SEEN before it goes into its file, so
 * every reader takes the file: only a crafted file's made-up claims, passed on, ever make it
 * longer. Devices with a file in the folder (`present`: file names) stay first, then the latest
 * claims. Dropping a claim costs little: at worst a note edited on both sides is kept twice.
 * Tack for Windows trims the same way (DeviceFile.TrimSeen).
 */
export function trimSeen(seen: Record<string, Stamp>, me: string, present: ReadonlySet<string>): void {
  const ids = Object.keys(seen).filter((d) => d !== me && isDeviceId(d));
  if (ids.length <= MAX_SEEN) return;
  const here = (d: string) => (present.has(fileName(d)) ? 1 : 0);
  ids.sort((a, b) => here(b) - here(a) || (seen[a]! < seen[b]! ? 1 : seen[a]! > seen[b]! ? -1 : a < b ? -1 : 1));
  for (const d of ids.slice(MAX_SEEN)) delete seen[d];
}

function sortedMap(map: Record<string, Stamp>, without: string): Record<string, Stamp> {
  const out: Record<string, Stamp> = Object.create(null);
  for (const k of Object.keys(map).sort()) if (k !== without && isDeviceId(k)) out[k] = map[k]!;
  return out;
}

/**
 * A device's entry in a map keyed by device id, ignoring what every object inherits: an id such
 * as "constructor" is valid, and must read as absent until that device is actually seen.
 */
export function stampOf(map: Record<string, Stamp>, device: string): Stamp | undefined {
  return Object.hasOwn(map, device) ? map[device] : undefined;
}
