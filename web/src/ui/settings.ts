import { exportFile, FileError, importFile } from '../model/file';
import { MAX_SPACES_LISTED } from '../model/limits';
import { cleanSpaceName, listed, MAIN, spaceLabel } from '../model/spaces';
import { shorten } from '../model/text';
import { parseDate } from '../model/time';
import type { SpaceTab, Workspace } from '../model/workspace';
import type { Snapshot } from '../store/db';
import { isPersisted, persistenceNeedsPrompt, requestPersistence, type Store } from '../store/persist';
import { prefs, setPrefs, type ThemePref } from '../store/prefs';
import type { SyncController, SyncProvider, SyncStatus } from '../sync/controller';
import { h, svg } from './dom';
import { hapticsSupported, setHaptics } from './haptics';
import { icons } from './icons';
import { installKind, onInstallChange, promptInstall } from './install';
import { afterAnimation, animate, EASE_IN, SPRING } from './motion';
import { moreSpaces, newSpaceEntry, type SpaceUi } from './spaces';
import { ACCENTS } from './theme';
import type { Toasts } from './toast';

const VERSION = __APP_VERSION__;
const SOURCE_URL = 'https://github.com/Exo-dread/tack';
const PRIVACY_URL = '/privacy/';

/**
 * Settings, as a sheet that slides up from the bottom (within thumb reach) and can be swiped
 * away. Appearance, feel, your data, installing, and what Tack Focus is (and isn't).
 */
export class Settings {
  private dialog: HTMLDialogElement | null = null;
  private cleanups: (() => void)[] = [];
  private dataStatus: HTMLElement | null = null;
  private dataIntro: HTMLElement | null = null;

  constructor(
    private readonly ws: Workspace,
    private readonly store: Store,
    private readonly toasts: Toasts,
    private readonly sync: SyncController,
    private readonly spaces: SpaceUi,
  ) {}

  open(): void {
    if (this.dialog) return;
    const panel = h('div.sheet-panel', {}, ...this.build());
    const dialog = h('dialog.sheet', { 'aria-labelledby': 'settings-title' }, panel);
    this.dialog = dialog;
    document.body.append(dialog);
    dialog.showModal();
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      this.close();
    });
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) this.close();
    });
    this.dragToDismiss(panel);
    animate(panel, [{ transform: 'translateY(100%)' }, { transform: 'none' }], { duration: SPRING.duration, easing: SPRING.easing });
  }

  close(): void {
    const dialog = this.dialog;
    if (!dialog) return;
    this.dialog = null;
    this.cleanups.splice(0).forEach((c) => c());
    // A toast shown in here ("Deleted Dev · Undo") carries on outside.
    this.toasts.mount(null);
    dialog.classList.add('closing');
    const panel = dialog.querySelector<HTMLElement>('.sheet-panel')!;
    const from = getComputedStyle(panel).transform;
    const a = animate(panel, [{ transform: from === 'none' ? 'none' : from }, { transform: 'translateY(100%)' }], {
      duration: 220,
      easing: EASE_IN,
      fill: 'forwards',
    });
    const finish = () => {
      dialog.close();
      dialog.remove();
    };
    afterAnimation(a, finish, 400);
  }

  private build(): Node[] {
    const p = prefs();
    const title = h('div.sheet-head', {}, h('h2#settings-title', { text: 'Settings' }), h('button.text-button', { type: 'button', text: 'Done', onclick: () => this.close() }));

    // --- appearance
    const themes: [ThemePref, string][] = [
      ['system', 'Auto'],
      ['light', 'Light'],
      ['dark', 'Dark'],
    ];
    const themeGroup = h('div.segmented', { role: 'radiogroup', 'aria-label': 'Theme' });
    for (const [value, label] of themes) {
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(p.theme === value), text: label });
      b.addEventListener('click', () => {
        setPrefs({ theme: value });
        themeGroup.querySelectorAll('button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
      });
      themeGroup.append(b);
    }
    const swatches = h('div.swatches', { role: 'radiogroup', 'aria-label': 'Accent colour' });
    for (const a of ACCENTS) {
      const b = h('button.swatch', { type: 'button', role: 'radio', 'aria-checked': String(p.accent === a.id), 'aria-label': a.name, title: a.name, 'data-accent': a.id });
      b.addEventListener('click', () => {
        setPrefs({ accent: a.id });
        swatches.querySelectorAll('button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
      });
      swatches.append(b);
    }
    const appearance = group('Appearance', row('Theme', themeGroup), row('Accent', swatches));

    // --- notes
    const notes = group(
      'Notes',
      row(
        'Format notes',
        toggle('Format notes', p.formatNotes, (on) => setPrefs({ formatNotes: on })),
        'Show headings, lists, checkboxes and bold while you read a note. Click or type to write: the text stays exactly as you typed it. This device only.',
      ),
    );

    // --- feel
    const feel = hapticsSupported()
      ? group(
          'Feel',
          row(
            'Haptics',
            toggle('Haptics', p.haptics, (on) => {
              setPrefs({ haptics: on });
              setHaptics(on);
            }),
            'A light tap when you tick, swipe or reorder.',
          ),
        )
      : null;

    // --- data
    const persistLine = h('p.note', { text: 'Checking storage…' });
    void this.describeStorage(persistLine);
    const fileInput = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (file) void this.importFile(file);
      fileInput.value = '';
    });
    const snapList = h('div.snapshots', { hidden: true });
    // Messages about export and import appear here: toasts would sit behind this sheet.
    this.dataStatus = h('p.note.small.data-status', { role: 'status', hidden: true });
    const data = group(
      'Your data',
      (this.dataIntro = h('p.note', { text: dataIntroText(this.sync.status) })),
      persistLine,
      h(
        'div.button-row',
        {},
        h('button.button', { type: 'button', onclick: () => void this.exportData() }, svg(icons.download), 'Export'),
        h('button.button', { type: 'button', onclick: () => fileInput.click() }, svg(icons.upload), 'Import'),
        h('button.button', { type: 'button', 'aria-expanded': 'false', onclick: (e: Event) => void this.toggleSnapshots(snapList, e.currentTarget as HTMLElement) }, svg(icons.restore), 'Restore'),
      ),
      this.dataStatus,
      h('p.note.small', { text: 'Export saves a tack.json file that Tack for Windows can read. Import adds what’s new from either app’s file. Where both changed, the newer edit wins, and a note written in both places is kept twice.' }),
      snapList,
      fileInput,
    );

    // --- install
    const install = h('div');
    const renderInstall = () => install.replaceChildren(...this.installSection());
    renderInstall();
    this.cleanups.push(onInstallChange(renderInstall));

    // --- about
    const about = group(
      'About',
      h('p.note', {}, h('strong', { text: `Tack Focus ${VERSION}` }), ' · the pocket companion to Tack for Windows.'),
      h('p.note', { text: 'Free and open source under the MIT licence. No Tack accounts, no ads, no tracking, no paid tier.' }),
      h('p.note', {}, h('a', { href: SOURCE_URL, target: '_blank', rel: 'noopener noreferrer', text: 'Source code' }), ' · ', privacyLink()),
      h(
        'details.shortcuts',
        {},
        h('summary', { text: 'Keyboard shortcuts' }),
        h(
          'dl',
          {},
          ...[
            ['N or /', 'New task'],
            ['Ctrl+F', 'Search tasks and notes'],
            ['Enter / Ctrl+Enter', 'Add task / add it as your focus'],
            ['1 / 2', 'Tasks / Notes'],
            ['↑ ↓', 'Move between tasks'],
            ['Alt+↑ / Alt+↓', 'Move a task'],
            ['Ctrl+Enter', 'Focus on a task'],
            ['Ctrl+D', 'Mark done'],
            ['Delete', 'Delete a task'],
            ['Ctrl+Z', 'Undo the last delete'],
            ['Ctrl+Enter (notes)', 'Make a task from the line'],
            ['F5 (notes)', 'Insert the date and time'],
            ...(this.spaces.on ? [['Alt+0 / Alt+1–9', 'All / the 1st–9th space']] : []),
          ].flatMap(([k, v]) => [h('dt', {}, h('kbd', { text: k })), h('dd', { text: v })]),
        ),
      ),
    );

    return [h('div.sheet-grip', { 'aria-hidden': 'true' }), title, h('div.sheet-scroll', {}, appearance, notes, feel, this.spacesSection(), this.syncSection(), install, data, about)];
  }

  // ------------------------------------------------------------------ spaces

  /**
   * Settings → Spaces: Main (to rename), each space (rename, move up or down, delete with Undo)
   * and "+ New space". With no spaces yet, this is the one place they show: Main and New space.
   * Kept up to date while open (another tab or device may change spaces meanwhile).
   */
  private spacesSection(): HTMLElement {
    const rows = h('div.space-rows');
    let focusNext: string | null = null;
    let waiting = false;
    // Drawn MAX_SPACES_LISTED at a time (only a crafted file or import makes that many).
    let limit = MAX_SPACES_LISTED;
    const render = () => {
      // Never under someone's typing: a name being changed is put back on screen when it's done.
      const typing = document.activeElement;
      if (typing instanceof HTMLInputElement && rows.contains(typing) && typing.value !== typing.dataset.shown) {
        waiting = true;
        return;
      }
      waiting = false;
      const tabs = this.ws.spaceTabs;
      const { list, more } = listed(tabs, limit);
      rows.replaceChildren(
        ...list.map(({ tab, index }) => this.spaceRow(tab, index, tabs.length, (key) => (focusNext = key), () => waiting && render())),
        ...(more > 0
          ? [
              moreSpaces(more, () => {
                // The first one it draws takes the focus.
                focusNext = `name:${tabs[list.length]?.id ?? MAIN}`;
                limit += MAX_SPACES_LISTED;
                render();
              }),
            ]
          : []),
      );
      if (focusNext) {
        const key = focusNext;
        focusNext = null;
        const el = rows.querySelector<HTMLButtonElement>(`[data-key="${CSS.escape(key)}"]`);
        // Moved to the top or bottom: its other arrow keeps the focus.
        const other = key.replace(/^(up|down):/, (_, d: string) => (d === 'up' ? 'down:' : 'up:'));
        (el && !el.disabled ? el : rows.querySelector<HTMLElement>(`[data-key="${CSS.escape(other)}"]`))?.focus();
      }
    };
    const entry = newSpaceEntry((name) => this.spaces.create(name) !== null);
    render();
    // Done (or a tap outside) with a new space's name typed: it's made, as Enter would make it.
    this.cleanups.push(() => entry.keep());
    this.cleanups.push(this.ws.subscribe((change) => change.spaces.size > 0 && render()));
    return group(
      'Spaces',
      rows,
      entry.el,
      h('p.note.small', { text: 'Spaces keep work, development and personal tasks apart. Everything starts in Main; tap a name to rename it. Each device remembers which space it shows.' }),
    );
  }

  private spaceRow(tab: SpaceTab, i: number, count: number, focusNext: (key: string) => void, renamed: () => void): HTMLElement {
    const { id, label } = tab;
    const input = h('input.space-name', {
      type: 'text',
      value: label,
      maxlength: '100',
      'aria-label': `Name of ${label}`,
      'data-key': `name:${id}`,
      'data-shown': label,
      enterkeyhint: 'done',
      autocomplete: 'off',
      autocapitalize: 'words',
      spellcheck: 'false',
    });
    const commit = () => {
      const typed = cleanSpaceName(input.value);
      // Main called "Main", or nothing, is simply Main again (no name of its own); another space keeps a name.
      const name = id === MAIN && typed === 'Main' ? '' : typed;
      const current = this.ws.spaces.get(id)?.name ?? '';
      if (name === current || (!name && id !== MAIN)) {
        input.value = spaceLabel(id, current);
      } else {
        input.value = spaceLabel(id, name);
        input.dataset.shown = input.value;
        // Renaming never moves a space (Main's first name gives it a record without a place).
        this.ws.renameSpace(id, name);
      }
      renamed();
    };
    input.addEventListener('change', commit);
    input.addEventListener('blur', renamed);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        commit();
        input.blur();
      } else if (e.key === 'Escape') {
        // Back to the name it had (and Settings stays open).
        e.preventDefault();
        e.stopPropagation();
        input.value = input.dataset.shown!;
        input.blur();
      }
    });
    const row = h('div.space-row', {}, input);
    // Main is renamed only: it never goes, and it moves as the spaces around it do.
    if (count > 1 && id !== MAIN) {
      const button = (key: string, icon: string, name: string, disabled: boolean, run: () => void) =>
        h('button.icon-button', { type: 'button', 'aria-label': name, title: name, disabled, 'data-key': key, onclick: run }, svg(icon));
      const move = (to: number, key: string) => () => {
        focusNext(key);
        this.ws.moveSpace(id, to);
      };
      row.append(
        button(`up:${id}`, icons.up, `Move ${label} up`, i === 0, move(i - 1, `up:${id}`)),
        button(`down:${id}`, icons.down, `Move ${label} down`, i === count - 1, move(i + 1, `down:${id}`)),
        button(`delete:${id}`, icons.trash, `Delete ${label}`, false, () => {
          const tabs = this.ws.spaceTabs;
          const next = tabs[i + 1] ?? tabs[i - 1];
          if (next) focusNext(next.id === MAIN ? `name:${MAIN}` : `delete:${next.id}`);
          const undo = this.ws.deleteSpace(id);
          // Its tasks and notes show in Main meanwhile; Undo puts them all back.
          this.toasts.mount(this.dialog);
          this.toasts.show(`Deleted ${shorten(label, 24)}`, undo);
        }),
      );
      row.lastElementChild!.classList.add('space-delete');
    }
    return row;
  }

  // ------------------------------------------------------------------ sync

  /**
   * Settings → Sync. Built once per state (off, on) and then updated in place, so focus stays
   * where it is and screen readers hear about real changes only (not the minute-by-minute sync,
   * not "2 min ago" ticking over).
   */
  private syncSection(): HTMLElement | null {
    if (!this.sync.status.available) return null;
    const body = h('div.sync');
    let mode: string | null = null;
    let view: { update(st: SyncStatus): void; main: HTMLElement } | null = null;
    const ui = { userAsked: false, turnedOff: false };
    const render = () => {
      const st = this.sync.status;
      const next = st.enabled ? `on:${st.provider}` : 'off';
      if (next !== mode) {
        const hadFocus = body.contains(document.activeElement);
        mode = next;
        view = st.enabled ? this.syncOn(body, ui, st.provider) : this.syncOff(body, ui);
        if (hadFocus) view.main.focus();
      }
      view!.update(st);
      if (this.dataIntro) this.dataIntro.textContent = dataIntroText(st);
    };
    render();
    this.cleanups.push(this.sync.onStatus(render));
    const tick = setInterval(render, 30_000); // "2 min ago" stays true while you look
    this.cleanups.push(() => clearInterval(tick));
    return group('Sync', body);
  }

  /** Sync is off: OneDrive or Google Drive, as this build offers them (one per device). */
  private syncOff(body: HTMLElement, ui: { turnedOff: boolean }) {
    const offered = this.sync.status.providers;
    const both = offered.onedrive && offered.google;
    const button = (provider: SyncProvider, primary: boolean) =>
      h(primary ? 'button.button.primary' : 'button.button', { type: 'button', onclick: () => void this.sync.turnOn(provider) }, svg(icons.cloud), `Sync with ${driveName(provider)}`);
    const buttons = [offered.onedrive ? button('onedrive', true) : null, offered.google ? button('google', !offered.onedrive) : null].filter((b) => b !== null);
    const message = h('p.note.small', { role: 'status' });
    const copies = h('p.note.small', { hidden: true });
    const where = both ? 'OneDrive or Google Drive' : offered.google ? 'Google Drive' : 'OneDrive';
    body.replaceChildren(
      h('p.note', { text: `Keep Tack Focus and Tack for Windows in step through your own ${where}. There\u2019s no Tack server in between: your tasks and notes go straight between your devices and your ${both ? 'drive' : where}.` }),
      h('div.button-row', {}, ...buttons),
      message,
      h(
        'p.note.small',
        {},
        ...(offered.onedrive
          ? [`${both ? 'With OneDrive, you\u2019ll' : 'You\u2019ll'} sign in with Microsoft. Tack can open only its own folder in your OneDrive (Apps \u203a Tack Focus), nothing else. `]
          : []),
        ...(offered.google
          ? [`${both ? 'With Google Drive, you\u2019ll' : 'You\u2019ll'} sign in with Google. Tack can open only the files it makes in your Google Drive (My Drive \u203a Tack Focus), nothing else. `]
          : []),
        'Your tasks and notes are saved there as ordinary files, not end-to-end encrypted. What\u2019s on this device and what\u2019s already there are combined. ',
        privacyLink(),
      ),
      copies,
    );
    return {
      main: buttons[0]!,
      update: (st: SyncStatus) => {
        const drive = driveName(st.provider);
        const text = st.message ?? (ui.turnedOff ? `Sync is off. Your tasks and notes stay on this device, and in ${drive} for your other devices.` : '');
        if (message.textContent !== text) message.textContent = text;
        message.classList.toggle('warn', !!st.message);
        const copiesText =
          st.provider === 'google'
            ? 'Copies from when sync was on stay in your Google Drive until you delete its Tack Focus folder.'
            : 'Copies from when sync was on stay in your OneDrive until you delete its Apps \u203a Tack Focus folder.';
        if (copies.textContent !== copiesText) copies.textContent = copiesText;
        copies.hidden = !st.hasCopies;
      },
    };
  }

  private syncOn(body: HTMLElement, ui: { userAsked: boolean; turnedOff: boolean }, provider: SyncProvider) {
    const google = provider === 'google';
    const account = h('small');
    // The live part says what changed; the time beside it ticks quietly.
    const phase = h('span', { role: 'status' });
    const when = h('span.sync-when');
    const action = h('button.text-button.inline', { type: 'button', hidden: true });
    const status = h('p.note.sync-status', {}, phase, when, ' ', action);
    const peers = h('p.note.small', { hidden: true });
    const problems = h('div.sync-problems', { hidden: true });
    let problemsShown = '';
    const syncNow = h('button.button', {
      type: 'button',
      text: 'Sync now',
      onclick: () => {
        ui.userAsked = true;
        this.sync.syncNow();
      },
    });
    const turnOff = h('button.button', {
      type: 'button',
      text: 'Turn off',
      onclick: () => {
        ui.turnedOff = true;
        void this.sync.turnOff();
      },
    });
    body.replaceChildren(
      h('div.setting', {}, h('div.setting-label', {}, h('span', { text: driveName(provider) }), account), svg(icons.cloud)),
      status,
      peers,
      problems,
      h('div.button-row', {}, syncNow, turnOff),
      h(
        'p.note.small',
        {},
        google
          ? 'Your tasks and notes are saved in your Google Drive as ordinary files. You can open them; Google can read them as your storage provider, and so can any app you\u2019ve given your whole Google Drive to. They aren\u2019t end-to-end encrypted yet. '
          : 'Your tasks and notes are saved in your OneDrive as ordinary files. You can open them; Microsoft can read them as your storage provider, and so can any app you\u2019ve given your whole OneDrive to. They aren\u2019t end-to-end encrypted yet. ',
        privacyLink(),
      ),
    );
    let actionFor = '';
    let lastEnded = ''; // the phase the last sync ended in, while this section is open
    const texts: Record<string, string> = {
      syncing: 'Syncing\u2026',
      synced: 'Up to date',
      offline: 'Offline. Changes are kept here and sync when you\u2019re back online.',
      renew: 'Paused until Tack checks in with Microsoft. It will try again by itself.',
      signin: google ? 'Google Drive needs connecting again: the sign-in ran out, or its access was removed.' : 'Microsoft asked you to sign in again.',
    };
    const actions: Record<string, [string, () => void]> = {
      renew: ['Reconnect now', () => void this.sync.reconnect()],
      signin: [google ? 'Connect Google Drive again' : 'Sign in', () => void this.sync.signInAgain()],
      error: ['Try again', () => this.sync.syncNow()],
    };
    return {
      main: syncNow,
      update: (st: SyncStatus) => {
        account.textContent = st.account?.username || st.account?.name || (google && !st.account ? 'Not connected' : 'Signed in');
        status.dataset.synced = String(st.lastSync);
        // Background syncs every minute aren't news: "Syncing" shows only when you asked, the first
        // time, or when catching up (back online, or after a problem): it isn't up to date yet.
        const catchingUp = lastEnded !== '' && lastEnded !== 'synced';
        const busy = st.phase === 'syncing' && (ui.userAsked || !st.lastSync || catchingUp);
        if (st.phase !== 'syncing') {
          ui.userAsked = false;
          lastEnded = st.phase;
        }
        const shown = st.phase === 'syncing' && !busy ? 'synced' : st.phase;
        // A problem says what it is; so does Reconnect when Microsoft can't be reached.
        const text = shown === 'error' ? (st.message ?? 'Sync stopped.') : ((shown === 'renew' && st.message) || (texts[shown] ?? 'Up to date'));
        if (phase.textContent !== text) phase.textContent = text;
        when.textContent = shown === 'synced' && st.lastSync ? ` \u00b7 ${ago(st.lastSync)}` : '';
        status.classList.toggle('warn', shown === 'signin' || shown === 'error');
        if (actionFor !== shown) {
          actionFor = shown;
          const a = actions[shown];
          action.hidden = !a;
          if (a) {
            action.textContent = a[0];
            action.onclick = a[1];
          }
        }
        const others = st.peers.map((x) => `${x.name || 'another device'} (last change ${ago(x.written)})`).join(', ');
        if (peers.textContent !== `Other devices: ${others}.`) peers.textContent = others ? `Other devices: ${others}.` : '';
        peers.hidden = !others;
        const issues = st.problems.map((x) => {
          const who = st.peers.find((y) => y.device === x.device)?.name || 'another device';
          return {
            device: x.device,
            full: x.reason === 'full',
            text:
              x.reason === 'newer'
                ? `${who} has a newer Tack. Update Tack here to keep syncing with it.`
                : x.reason === 'full'
                  ? `${who} holds more than this device can take in, so its changes aren\u2019t arriving here.`
                  : x.reason === 'ahead'
                    ? `${who} has a change dated more than a year ahead, so its changes are waiting. Check the date and time on your devices.`
                    : `The sync file from ${who} couldn\u2019t be read. It\u2019ll be written again the next time that device syncs.`,
          };
        });
        // Rebuilt only when what it says changes, so a button keeps the focus through the minute-by-minute sync.
        const issueKey = JSON.stringify(issues);
        if (issueKey !== problemsShown) {
          problemsShown = issueKey;
          problems.replaceChildren(
            ...issues.map((x) =>
              h(
                'p.note.small.warn',
                {},
                x.text,
                // A file can be taken by one device and be too much at once for another, which then
                // sets aside the first one's file too: you can take it in anyway, up to what this
                // device's own file may carry.
                ...(x.full ? [' ', h('button.text-button.inline', { type: 'button', text: 'Take it in anyway', onclick: () => void this.sync.takeIn(x.device) })] : []),
              ),
            ),
          );
        }
        problems.hidden = issues.length === 0;
      },
    };
  }

  private installSection(): Node[] {
    const kind = installKind();
    if (kind === 'installed') return [];
    if (kind === 'prompt') {
      return [
        group(
          'Install',
          h('p.note', { text: 'Install Tack Focus for one-tap capture. It opens like an app, works offline, and its storage is protected.' }),
          h('div.button-row', {}, h('button.button.primary', { type: 'button', onclick: () => void promptInstall() }, svg(icons.addHome), 'Install Tack')),
        ),
      ];
    }
    if (kind === 'ios') {
      return [
        group(
          'Add to Home Screen',
          h('p.note', {}, 'In Safari, tap ', h('span.inline-icon', {}, svg(icons.share)), ' Share, then ', h('strong', { text: 'Add to Home Screen' }), '.'),
          h('p.note.small', { text: 'Tack then opens full screen and works offline, and Safari won’t clear its storage if you haven’t visited for a while.' }),
        ),
      ];
    }
    return [group('Install', h('p.note', { text: 'Use your browser’s menu (Install app, or Add to Home Screen) to keep Tack one tap away and its storage protected.' }))];
  }

  private async describeStorage(line: HTMLElement): Promise<void> {
    if (this.store.backend.kind === 'memory') {
      line.textContent = 'This browser isn’t letting Tack save anything, so changes will be lost when you close it. Private browsing can cause this.';
      line.classList.add('warn');
      return;
    }
    let persisted = await isPersisted();
    if (persisted === false && !persistenceNeedsPrompt()) persisted = await requestPersistence();
    if (persisted) {
      line.textContent = 'Storage is protected: the browser won’t clear it to free up space.';
    } else if (persisted === false) {
      line.textContent =
        'The browser may clear site data if space runs low or the site goes unused. Installing Tack protects it; exporting now and then keeps a copy.';
      if (persistenceNeedsPrompt()) {
        line.append(
          ' ',
          h('button.text-button.inline', {
            type: 'button',
            text: 'Protect storage',
            onclick: () => void requestPersistence().then(() => this.describeStorage(line)),
          }),
        );
      }
    } else {
      line.textContent = '';
    }
  }

  private async exportData(): Promise<void> {
    await this.store.flush();
    const json = JSON.stringify(exportFile(this.ws), null, 2);
    const day = new Date().toISOString().slice(0, 10);
    const name = `tack-${day}.json`;
    const file = new File([json], name, { type: 'application/json' });
    // On phones, the share sheet is the natural way to save a file (Files, Drive, AirDrop…).
    const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
    if (matchMedia('(pointer: coarse)').matches && nav.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: 'Tack export' });
        return;
      } catch (error) {
        if ((error as DOMException).name === 'AbortError') return;
      }
    }
    const url = URL.createObjectURL(file);
    const a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    this.say(`Saved ${name} to your downloads.`);
  }

  /** A message in the data section of the sheet (export and import results, errors). */
  private say(text: string, warn = false): void {
    const el = this.dataStatus;
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('warn', warn);
    el.hidden = false;
  }

  private async importFile(file: File): Promise<void> {
    if (file.size > 20 * 1024 * 1024) {
      this.say('That file is too large to be a Tack file.', true);
      return;
    }
    try {
      const text = await file.text();
      const before = this.ws.toData();
      const live = (d: { tasks: { deleted: boolean }[]; sheets: { deleted: boolean }[] }) => ({
        tasks: d.tasks.filter((t) => !t.deleted).length,
        sheets: d.sheets.filter((s) => !s.deleted).length,
      });
      const a = live(before);
      importFile(this.ws, text, { lastModified: file.lastModified || undefined });
      const after = this.ws.toData();
      const b = live(after);
      const added = b.tasks - a.tasks;
      const sheets = b.sheets - a.sheets;
      const parts = [added ? `${added} task${added === 1 ? '' : 's'}` : '', sheets ? `${sheets} sheet${sheets === 1 ? '' : 's'}` : ''].filter(Boolean);
      const changed = JSON.stringify(after) !== JSON.stringify(before);
      if (!changed) {
        this.say('Nothing new in that file: everything in it is already here.');
        return;
      }
      // Close the sheet so you can watch the tasks arrive, with Undo in reach (as Restore does).
      const message = parts.length ? `Imported ${parts.join(' and ')}` : 'Imported the latest changes';
      this.close();
      this.toasts.show(message, () => this.ws.restore(before), { duration: 8000 });
    } catch (error) {
      this.say(error instanceof FileError ? error.message : 'Couldn’t read that file.', true);
    }
  }

  private async toggleSnapshots(list: HTMLElement, button: HTMLElement): Promise<void> {
    const show = list.hidden;
    button.setAttribute('aria-expanded', String(show));
    if (!show) {
      list.hidden = true;
      return;
    }
    let snaps: Snapshot[] = [];
    try {
      snaps = await this.store.snapshots();
    } catch {
      /* none */
    }
    const fmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    list.replaceChildren(
      h('p.note.small', { text: 'Tack keeps a copy of your data from the start of each of the last seven days you used it. Restoring one replaces what’s here now (and can be undone).' }),
      ...(snaps.length
        ? snaps.map((s) => {
            const tasks = s.data.tasks.filter((t) => !t.deleted).length;
            const sheets = s.data.sheets.filter((x) => !x.deleted).length;
            const when = parseDate(s.savedAt) ?? new Date(s.day);
            return h(
              'div.snapshot',
              {},
              h('span', {}, h('strong', { text: fmt.format(when) }), ` · ${tasks} task${tasks === 1 ? '' : 's'}, ${sheets} sheet${sheets === 1 ? '' : 's'}`),
              h('button.text-button', {
                type: 'button',
                text: 'Restore',
                onclick: (e: Event) => {
                  // Two taps: restoring replaces everything since that day (Undo stays available).
                  const b = e.currentTarget as HTMLButtonElement;
                  if (b.dataset.armed !== 'true') {
                    b.dataset.armed = 'true';
                    b.textContent = 'Tap to restore';
                    setTimeout(() => {
                      b.dataset.armed = '';
                      b.textContent = 'Restore';
                    }, 4000);
                    return;
                  }
                  const before = this.ws.toData();
                  this.ws.restore(s.data);
                  this.close();
                  this.toasts.show(`Restored ${fmt.format(when)}`, () => this.ws.restore(before), { duration: 8000 });
                },
              }),
            );
          })
        : [h('p.note', { text: 'No snapshots yet.' })]),
    );
    list.hidden = false;
  }

  private dragToDismiss(panel: HTMLElement): void {
    let start: { y: number; t: number; id: number } | null = null;
    let dy = 0;
    const grip = panel.querySelector<HTMLElement>('.sheet-grip')!;
    const head = panel.querySelector<HTMLElement>('.sheet-head')!;
    const begin = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest('button')) return;
      start = { y: e.clientY, t: e.timeStamp, id: e.pointerId };
      dy = 0;
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return;
      dy = Math.max(0, e.clientY - start.y);
      panel.style.transform = `translateY(${dy}px)`;
    };
    const end = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return;
      const v = dy / Math.max(1, e.timeStamp - start.t);
      start = null;
      if (dy > 110 || (v > 0.6 && dy > 30)) {
        this.close();
      } else {
        const from = panel.style.transform;
        panel.style.transform = '';
        animate(panel, [{ transform: from || 'none' }, { transform: 'none' }], { duration: SPRING.duration, easing: SPRING.easing });
      }
    };
    for (const el of [grip, head]) {
      el.addEventListener('pointerdown', begin);
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
    }
  }
}

function privacyLink(): HTMLElement {
  return h('a', { href: PRIVACY_URL, target: '_blank', rel: 'noopener', text: 'Privacy' });
}

/** "OneDrive" or "Google Drive". */
function driveName(provider: SyncProvider): string {
  return provider === 'google' ? 'Google Drive' : 'OneDrive';
}

/** What Settings → Your data says about where your data is. */
function dataIntroText(st: SyncStatus): string {
  if (st.enabled) return `Your tasks and notes are kept on this device, and in your ${driveName(st.provider)} while sync is on. Tack Focus has no servers that keep your data.`;
  if (st.hasCopies) return `Your tasks and notes are kept on this device. Copies from when sync was on stay in your ${driveName(st.provider)} until you delete them. Tack Focus has no servers that keep your data.`;
  return 'Your tasks and notes are kept on this device only. Tack Focus sends nothing anywhere.';
}

/** "just now", "5 min. ago", "yesterday"... */
function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'just now';
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });
  if (s < 3600) return rtf.format(-Math.round(s / 60), 'minute');
  if (s < 86400) return rtf.format(-Math.round(s / 3600), 'hour');
  return rtf.format(-Math.round(s / 86400), 'day');
}

function group(title: string, ...children: (Node | null)[]): HTMLElement {
  return h('section.group', {}, h('h3.group-title', { text: title }), h('div.group-body', {}, ...children));
}

function row(label: string, control: Node, hint?: string): HTMLElement {
  return h('div.setting', {}, h('div.setting-label', {}, h('span', { text: label }), hint ? h('small', { text: hint }) : null), control);
}

function toggle(label: string, on: boolean, onChange: (on: boolean) => void): HTMLElement {
  const b = h('button.switch', { type: 'button', role: 'switch', 'aria-checked': String(on), 'aria-label': label }, h('span.knob'));
  b.addEventListener('click', () => {
    const next = b.getAttribute('aria-checked') !== 'true';
    b.setAttribute('aria-checked', String(next));
    onChange(next);
  });
  return b;
}
