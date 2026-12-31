import { decode, stampTime, ZERO, type Stamp } from '../model/hlc';
import { mergeSheet, mergeSpace, mergeTask, type ConcurrentText } from '../model/merge';
import { normalSheet, normalTask } from '../model/spaces';
import type { Sheet, WorkspaceData } from '../model/types';
import type { Workspace } from '../model/workspace';
import { deviceOfFile, DeviceFileError, fileName, makeDeviceFile, MAX_FILE_BYTES, MAX_RECORDS, MAX_SEEN, MAX_TAKEN, MAX_TAKEN_BYTES, MAX_TRICKLE, MAX_TRICKLE_BYTES, parseDeviceFile, serializeDeviceFile, stampOf, trimSeen, type DeviceFile } from './devicefile';

/**
 * Sync through a shared folder that every device can read and write (OneDrive's app folder, or
 * that same folder on a PC through the OneDrive app). Each device writes only its own file, with
 * everything it knows; each device merges everyone else's. Records merge field by field with
 * clocks (model/merge.ts), so devices that have read the same files agree, whatever the order,
 * however late a file arrives, and however many times it's read.
 *
 * Deletions are kept for good while sync is on (see devicefile.ts), so no copy, however out of
 * date, can bring a deleted task back. Notes written in two places at once are both kept: the
 * `seen` lists in the files say which edits each device had seen when it wrote.
 */

/** A file in the sync folder. `tag` changes whenever its content does. */
export interface FolderEntry {
  name: string;
  tag: string;
  /** Its size in bytes, if the listing says (a file too big to be Tack's is never downloaded). */
  size?: number;
}

/** The sync folder, as a provider (OneDrive, a folder on disk, memory in tests) offers it. */
export interface SyncFolder {
  /** The files in the folder (device files and anything else that's there). */
  list(): Promise<FolderEntry[]>;
  read(entry: FolderEntry): Promise<string>;
  /** Creates or replaces a file in one go (readers see the old or the new content, never half). */
  write(name: string, text: string): Promise<FolderEntry>;
}

export type SyncErrorKind =
  /** No connection, or the request didn't complete. Try again when online. */
  | 'offline'
  /** Signed out, or the sign-in expired. */
  | 'auth'
  /** Asked to slow down; `retryAfter` says how long (ms). */
  | 'throttled'
  /** The storage is full. */
  | 'full'
  /** The file vanished between listing and reading (someone deleted it). */
  | 'gone'
  /** The folder can't be reached for a reason that won't fix itself (permissions, misconfiguration). */
  | 'denied'
  /** The service had a problem; try again later. */
  | 'server'
  /** This device's own file would be over what every device accepts (records or size), so it isn't written. */
  | 'toolarge'
  /** The folder holds far more files than Tack keeps there (something else filled it): listing it all would hammer Microsoft. */
  | 'crowded';

export class SyncError extends Error {
  constructor(
    readonly kind: SyncErrorKind,
    message: string = kind,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

/** A Retry-After header (in seconds) as ms, if it's there and sensible. */
export function retryAfterMs(response: Response): number | undefined {
  const seconds = Number(response.headers.get('Retry-After'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/** What a device remembers about another device's file. */
export interface FileSummary {
  tag: string;
  device: string;
  name: string;
  app: string;
  written: Stamp;
  /** This version couldn't be used (and isn't fetched again until it changes). */
  problem?: DeviceFileError['reason'];
  /** For a file set aside as 'ahead': when this device's clock accepts it (ms). It's read again from then on. */
  due?: number;
  /**
   * The reader that read it (READER). A file read by an older one is read once more, whether or
   * not it changed: that reader dropped what it didn't know (spaces), and only a new read learns it.
   */
  reader?: number;
}

/**
 * This version of the device file reader. Raise it whenever a new version learns to read
 * something older ones dropped: every device then reads every file once more. 2: spaces. 3: files
 * written too far ahead, which older ones set aside for good, are read again in time.
 */
export const READER = 3;

/**
 * This version of the device file writer, noted with each write of this device's own file.
 * Raise it whenever a new version writes something older ones leave out: a file last written by
 * an older version under this device's id (an old tab still open in the same browser, or the app
 * downgraded and upgraded again) is then written again in full, though nothing else changed. 2: spaces.
 */
export const WRITER = 2;

/** What this device keeps between cycles, next to its data. */
export interface SyncMeta {
  /** Which folder this is about; a different folder (another account) starts afresh. */
  folder: string;
  /** For each other device, the latest version of its file merged here (its `written`). */
  seen: Record<string, Stamp>;
  /** Other devices' files, by file name, as last read. */
  files: Record<string, FileSummary>;
  /**
   * Files set aside as 'full' that you asked to take in anyway (Settings), by file name: the tag
   * of the version you saw. Taken in as long as this device then holds no more than its own file
   * may carry; a new version of the file is judged afresh. See takeIn.
   */
  take?: Record<string, string>;
  own: {
    tag: string | null;
    written: Stamp | null;
    /** A write whose answer never came back: if the folder has it, it's ours. */
    pending: Stamp | null;
    /**
     * The writer (WRITER) of this device's latest write of its file, a pending one included.
     * None: an older version wrote it (it notes its writes without this), so it's written again.
     */
    writer?: number;
  };
  /** When the last cycle completed (ms), for the status line. */
  lastSync: number;
}

export function emptyMeta(folder: string): SyncMeta {
  return { folder, seen: {}, files: {}, own: { tag: null, written: null, pending: null }, lastSync: 0 };
}

/**
 * You asked to take in `device`'s file though this device set it aside as 'full' (Settings → Take
 * it in anyway): the next cycle takes that version in, held only to what this device's own file
 * may carry (MAX_RECORDS), not to what it takes in at once (MAX_TAKEN). The way out when a file
 * sized between two devices' totals was taken by one and set aside by the other, which then sets
 * aside that device's whole file too, for good. False if that file isn't set aside as 'full'.
 * Tack for Windows: SyncEngine.TakeIn.
 */
export function takeIn(meta: SyncMeta, device: string): boolean {
  const name = fileName(device);
  const known = Object.hasOwn(meta.files, name) ? meta.files[name] : undefined;
  if (known?.problem !== 'full') return false;
  meta.take = { ...meta.take, [name]: known.tag };
  return true;
}

/** Is this version of the file (by its tag) one you asked to take in anyway? */
const takeAsked = (meta: SyncMeta, name: string, tag: string | undefined): boolean =>
  !!meta.take && Object.hasOwn(meta.take, name) && meta.take[name] === tag;

export interface PeerInfo {
  device: string;
  name: string;
  app: string;
  /** When its file was last written (ms). */
  written: number;
}

export interface CycleResult {
  /** Devices whose changes were merged in this time. */
  merged: string[];
  wrote: boolean;
  /** Files that couldn't be used, and why. */
  problems: { device: string; reason: DeviceFileError['reason'] }[];
  /** The other devices syncing through this folder. */
  peers: PeerInfo[];
}

/** Another device writes files under this device's id (a copied data folder): take a new id. */
export class DeviceCollision extends Error {}

export interface EngineHooks {
  /** This device's name and app, for its file. */
  label(): { name: string; app: string };
  /** Everything in the workspace is on disk (throws if it can't be saved). */
  flush(): Promise<void>;
  /** Saves `meta` (called before a write, so an interrupted one is recognised later). */
  saveMeta(meta: SyncMeta): Promise<void>;
  /** This device is joining a folder other devices already use (after merging theirs, before its first write). */
  joined?(): void;
}

const nodeOf = (stamp: Stamp): string => decode(stamp)?.node ?? '';
const later = (a: Stamp | undefined, b: Stamp | undefined): Stamp => ((a ?? ZERO) > (b ?? ZERO) ? a! : (b ?? ZERO));

/**
 * Had `device`, whose view of the others is `seen`, seen this stamp? Stamps carry the id of the
 * device that made them, and a device's file has everything it made up to its `written`.
 * Records from tack.json files (device "") count as seen by everyone.
 */
export function seenBy(stamp: Stamp, device: string, seen: Record<string, Stamp>): boolean {
  const node = nodeOf(stamp);
  return node === '' || node === device || (stampOf(seen, node) ?? ZERO) >= stamp;
}

export class SyncEngine {
  constructor(
    private readonly ws: Workspace,
    private readonly folder: SyncFolder,
    private readonly hooks: EngineHooks,
  ) {}

  /**
   * One exchange with the folder: read what changed, merge it, and write this device's file if
   * it now knows anything its file doesn't say. Every step can be interrupted (network, app
   * closed) and simply runs again next time: merges are idempotent and files are written whole.
   * `meta` is updated in place; save it only if the cycle completes.
   */
  async cycle(meta: SyncMeta, now: number = Date.now()): Promise<CycleResult> {
    const me = this.ws.hlc.node;
    const result: CycleResult = { merged: [], wrote: false, problems: [], peers: [] };
    const entries = (await this.folder.list()).slice().sort((a, b) => (a.name < b.name ? -1 : 1));

    // ---- this device's own file first: still ours, and as written? (Before anything else is
    // noted down, so a cycle that stops here leaves nothing half done.)
    const ownEntry = entries.find((e) => deviceOfFile(e.name) === me);
    let damaged = false;
    let adopted: DeviceFile | null = null;
    if (ownEntry && ownEntry.tag !== meta.own.tag) {
      let own: DeviceFile | null = null;
      try {
        if (!tooBig(ownEntry)) own = parseDeviceFile(await this.folder.read(ownEntry), me, now);
      } catch (error) {
        if (error instanceof SyncError && error.kind !== 'gone') throw error;
      }
      if (own && (own.written === meta.own.written || own.written === meta.own.pending)) {
        // The write noted (or the pending one, now arrived): the writer noted with it stays.
        const writer = meta.own.writer;
        meta.own = { tag: ownEntry.tag, written: own.written, pending: null, ...(writer === undefined ? {} : { writer }) };
      } else if (own && meta.own.written === null && meta.own.pending === null) {
        // No memory of ever writing here (this device's sync state was lost): it's this device's
        // own file from before. Take it back rather than mistaking it for another device's.
        adopted = own;
        meta.own = { tag: ownEntry.tag, written: own.written, pending: null };
      } else if (own && own.written > (meta.own.written ?? ZERO)) {
        // Someone else writes under this id (a copy of this device's data, started elsewhere).
        throw new DeviceCollision(`Another device writes as ${me}`);
      } else {
        damaged = true; // damaged, or an older version put back
      }
    }
    // Missing, damaged, a write whose arrival was never confirmed, or one by an older version (it
    // leaves out what it doesn't know, such as spaces): say it all again.
    const rewrite = !ownEntry || damaged || meta.own.pending !== null || meta.own.writer !== WRITER;

    // ---- read what changed
    const fresh: DeviceFile[] = [];
    const present = new Set<string>();
    for (const entry of entries) {
      const device = deviceOfFile(entry.name);
      if (!device || device === me) continue;
      present.add(entry.name);
      const known = Object.hasOwn(meta.files, entry.name) ? meta.files[entry.name] : undefined;
      // Unchanged since this reader read it (one before it may have dropped what it couldn't read),
      // unless it was set aside as too much and you asked to take it in anyway, or as written too far
      // ahead and this device's clock has got there: nothing would change that file again if its
      // device has nothing new to say, and its changes would never arrive.
      const again = (known?.problem === 'full' && takeAsked(meta, entry.name, entry.tag)) || (known?.problem === 'ahead' && known.due !== undefined && now >= known.due);
      if (known?.tag === entry.tag && known.reader === READER && !again) {
        if (known.problem) result.problems.push({ device, reason: known.problem });
        continue;
      }
      // Noted, so it isn't fetched again until it changes.
      const unusable = (reason: DeviceFileError['reason'], due?: number) => {
        result.problems.push({ device, reason });
        meta.files[entry.name] = { tag: entry.tag, device, name: known?.name ?? '', app: known?.app ?? '', written: known?.written ?? ZERO, problem: reason, ...(due === undefined ? {} : { due }), reader: READER };
      };
      if (tooBig(entry)) {
        unusable('unreadable'); // never downloaded
        continue;
      }
      try {
        const file = parseDeviceFile(await this.folder.read(entry), device, now);
        fresh.push(file);
        meta.files[entry.name] = { tag: entry.tag, device, name: file.name, app: file.app, written: file.written, reader: READER };
      } catch (error) {
        if (error instanceof DeviceFileError) unusable(error.reason, error.due);
        else if (error instanceof SyncError && (error.kind === 'offline' || error.kind === 'server')) {
          // This one file couldn't be fetched (a dropped download, a link that failed): the rest
          // still sync, and it's tried again next time. Merges don't depend on order.
        } else if (!(error instanceof SyncError && error.kind === 'gone')) throw error;
      }
    }
    for (const name of Object.keys(meta.files)) if (!present.has(name)) delete meta.files[name];
    // A request to take a file in anyway is for the version you saw: once it's gone or changed, so is the request.
    if (meta.take) {
      for (const name of Object.keys(meta.take)) if (!takeAsked(meta, name, Object.hasOwn(meta.files, name) ? meta.files[name]!.tag : undefined)) delete meta.take[name];
      if (Object.keys(meta.take).length === 0) delete meta.take;
    }
    // More claims than any device writes (a version before trimSeen passing on a crafted file's):
    // those about this device and the devices in the folder still count, so a note that device
    // edited after seeing another's isn't kept twice. The rest are made up.
    const claimsOf = (file: DeviceFile) => (file.seenOver ? Object.fromEntries(Object.entries(file.seen).filter(([d]) => d === me || present.has(fileName(d)))) : file.seen);

    // ---- merge what's new
    let news = false;
    const off = this.ws.subscribe((c) => {
      if (c.origin === 'remote') news = true;
    });
    try {
      if (adopted) {
        this.ws.merge({ tasks: adopted.tasks, sheets: adopted.sheets, focus: adopted.focus, spaces: adopted.spaces }, 'remote');
        // This device holds all its own file held again, so what that file says it had seen of
        // the others holds too (as for any file, no further than its `written`). Without it, an
        // older text of a note in an out-of-date device's file would look like an edit made at the
        // same time as this device's, and be kept as a copy beside it.
        for (const [d, w] of Object.entries(claimsOf(adopted))) {
          if (d !== me) meta.seen[d] = later(stampOf(meta.seen, d), w < adopted.written ? w : adopted.written);
        }
      }
      for (const file of fresh.sort((a, b) => (a.device < b.device ? -1 : 1))) {
        // Taking this file in would leave this device holding more than its own file may carry
        // (each file is within the limits, but not several, or one on top of all this device
        // has): it's set aside, noted until it changes, so this device's file stays one its
        // peers take. One you asked to take in anyway is held to what that file may carry only.
        const name = fileName(file.device);
        const anyway = takeAsked(meta, name, meta.files[name]?.tag);
        // Answered either way (taken, or still too much for this device's own file): not read again for it.
        if (anyway) delete meta.take![name];
        file.seen = claimsOf(file);
        const seenHere = { ...meta.seen };
        // A note changed on both sides is kept twice only if neither side had seen the other's text.
        const concurrent = (local: Sheet, remote: Sheet) => !seenBy(local.clk.text, file.device, file.seen) && !seenBy(remote.clk.text, me, seenHere);
        if (overBudget(this.ws, file, anyway) || overWeight(this.ws, file, anyway, concurrent)) {
          meta.files[name] = { ...meta.files[name]!, problem: 'full' };
          result.problems.push({ device: file.device, reason: 'full' });
          continue;
        }
        // Every changed file is merged, even one that seems already had through another device:
        // merges are idempotent, and skipping on another file's word would let one bad file
        // hide a device's changes from everyone.
        this.ws.merge({ tasks: file.tasks, sheets: file.sheets, focus: file.focus, spaces: file.spaces }, 'remote', concurrent);
        meta.seen[file.device] = later(stampOf(meta.seen, file.device), file.written);
        // Whatever that device had merged, this one now has too; no device can have seen past its
        // own clock, so a claim beyond the file's `written` is cut back to it.
        for (const [d, w] of Object.entries(file.seen)) {
          if (d !== me) meta.seen[d] = later(stampOf(meta.seen, d), w < file.written ? w : file.written);
        }
        result.merged.push(file.device);
      }
    } finally {
      off();
    }
    // Claims passed on stay within what every reader takes (a crafted file may make up a thousand).
    trimSeen(meta.seen, me, present);
    if (meta.take && Object.keys(meta.take).length === 0) delete meta.take;

    if (meta.own.written === null && meta.own.pending === null && present.size > 0) this.hooks.joined?.();

    // ---- write this device's file if it knows something its file doesn't say
    const edited = ownClock(this.ws, me) > (meta.own.written ?? ZERO);
    if (rewrite || edited || news) {
      await this.hooks.flush();
      // The clock and the records together, with no await between: the file holds exactly what
      // this device knew at `written`, and anything later is news for the next write.
      const written = this.ws.hlc.now();
      const data = this.ws.toData();
      const file = makeDeviceFile(data, { device: me, ...this.hooks.label(), written, seen: meta.seen });
      const text = serializeDeviceFile(file);
      // Every device refuses a file this big, so writing it would only look like syncing.
      if (data.tasks.length + data.sheets.length + (data.spaces?.length ?? 0) > MAX_RECORDS || new TextEncoder().encode(text).length > MAX_FILE_BYTES) {
        // Noted as not written by this version, so the next cycle tries (and says so) again
        // rather than finding nothing new and reporting all is well.
        delete meta.own.writer;
        await this.hooks.saveMeta(meta);
        throw new SyncError('toolarge', 'This device holds more than sync can carry');
      }
      meta.own.pending = written;
      meta.own.writer = WRITER;
      await this.hooks.saveMeta(meta);
      const entry = await this.folder.write(fileName(me), text);
      meta.own = { tag: entry.tag, written, pending: null, writer: WRITER };
      result.wrote = true;
    }

    await this.hooks.flush();
    meta.lastSync = now;
    result.peers = Object.values(meta.files).map((s) => ({ device: s.device, name: s.name, app: s.app, written: stampTime(s.written) }));
    return result;
  }
}

/**
 * Would taking `file` in leave this device holding more than it takes from elsewhere? Records
 * (tasks, sheets and spaces, deleted ones included, as its own file counts them): a few more, as
 * a peer's everyday edits bring, up to MAX_RECORDS; more at once (MAX_TRICKLE), up to MAX_TAKEN,
 * unless you asked to take this one in `anyway`. Only a file that adds records can be over; one
 * that changes what's here never is. Spaces count as records and no more: a limit on how many
 * show would stop devices that differ by one space taking each other's files, for good, so the
 * screen draws only so many at once instead (MAX_SPACES_LISTED). Tack for Windows: OverBudget.
 */
function overBudget(ws: Workspace, file: DeviceFile, anyway = false): boolean {
  const adds = (list: { id: string }[], have: ReadonlyMap<string, unknown>) => list.reduce((n, r) => n + (have.has(r.id) ? 0 : 1), 0);
  const added = adds(file.tasks, ws.tasks) + adds(file.sheets, ws.sheets) + adds(file.spaces, ws.spaces);
  const total = ws.tasks.size + ws.sheets.size + ws.spaces.size + added;
  return added > 0 && (total > MAX_RECORDS || (!anyway && added > MAX_TRICKLE && total > MAX_TAKEN));
}

/**
 * The same question in bytes: would this device's own file, with `file` taken in, be more than it
 * takes from elsewhere? Up to MAX_TRICKLE_BYTES more may bring it to MAX_FILE_BYTES, more at once only
 * to MAX_TAKEN_BYTES (unless you asked to take this one in `anyway`). Otherwise a couple of files of
 * long notes, each within the limits, would leave this device with a file no device reads, for good.
 * A file that makes it no bigger is always taken. Tack for Windows: OverWeight.
 */
function overWeight(ws: Workspace, file: DeviceFile, anyway: boolean, concurrent: ConcurrentText): boolean {
  // Nearly always far from it, whatever the merge comes to: nothing is written out to find out.
  if (atMost(ws.tasks.values(), ws.sheets.values(), ws.spaces.values()) + atMost(file.tasks, file.sheets, file.spaces) <= MAX_TAKEN_BYTES) return false;
  const now = ws.toData();
  const after = ownBytes(takenIn(now, file, concurrent));
  const added = after - ownBytes(now);
  return added > 0 && (after > MAX_FILE_BYTES || (!anyway && added > MAX_TRICKLE_BYTES && after > MAX_TAKEN_BYTES));
}

/** Room in a device file for all but its records: its own fields, and `seen` at its longest (about 85 bytes a claim). */
const HEAD_BYTES = 4096 + MAX_SEEN * 100;

/** The size of this device's file, holding `data`. */
const ownBytes = (data: WorkspaceData): number =>
  new TextEncoder().encode(serializeDeviceFile(makeDeviceFile(data, { device: '', name: '', app: '', written: ZERO, seen: {} }))).length + HEAD_BYTES;

/** More than these records can come to in a device file: six bytes a character (\u0001), and 800 for the rest of a record. */
function atMost(tasks: Iterable<{ text: string; order: string }>, sheets: Iterable<{ text: string; order: string }>, spaces: Iterable<{ name: string; order: string }>): number {
  let bytes = HEAD_BYTES;
  for (const list of [tasks, sheets]) for (const r of list) bytes += 6 * r.text.length + r.order.length + 800;
  for (const s of spaces) bytes += 6 * s.name.length + s.order.length + 800;
  return bytes;
}

/** What the workspace would hold with `file` merged in (as Workspace.merge does it), without touching it. */
function takenIn(now: WorkspaceData, file: DeviceFile, concurrent: ConcurrentText): WorkspaceData {
  const tasks = new Map(now.tasks.map((t) => [t.id, t]));
  for (const t of file.tasks) tasks.set(t.id, mergeTask(tasks.get(t.id), normalTask(t)).value);
  const sheets = new Map(now.sheets.map((s) => [s.id, s]));
  for (const s of file.sheets) {
    const { value, conflict } = mergeSheet(sheets.get(s.id), normalSheet(s), concurrent);
    sheets.set(s.id, value);
    if (conflict && !sheets.has(conflict.id)) sheets.set(conflict.id, conflict);
  }
  const spaces = new Map((now.spaces ?? []).map((s) => [s.id, s]));
  for (const s of file.spaces) spaces.set(s.id, mergeSpace(spaces.get(s.id), s).value);
  return { tasks: [...tasks.values()], sheets: [...sheets.values()], focus: now.focus, spaces: [...spaces.values()] };
}

/** A file the listing already shows to be too big to be Tack's. */
const tooBig = (entry: FolderEntry): boolean => entry.size !== undefined && entry.size > MAX_FILE_BYTES;

/** The newest stamp this device made that's still in the workspace: anything after its last write is news. */
function ownClock(ws: Workspace, me: string): Stamp {
  let max = ZERO;
  const consider = (s: Stamp) => {
    if (s > max && nodeOf(s) === me) max = s;
  };
  consider(ws.focus.clk);
  // Every clock a record has, a move to another space (clk.space) included.
  for (const t of ws.tasks.values()) Object.values(t.clk).forEach(consider);
  for (const s of ws.sheets.values()) Object.values(s.clk).forEach(consider);
  for (const s of ws.spaces.values()) Object.values(s.clk).forEach(consider);
  return max;
}
