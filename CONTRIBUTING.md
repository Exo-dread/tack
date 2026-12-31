# Contributing to Tack

Thanks for helping. Tack is deliberately small, so the most valuable contributions make it *better at
what it already does*: smoother, clearer, lighter, more reliable. Please read [docs/DESIGN.md](docs/DESIGN.md)
before proposing a new feature; if an idea adds a setting, a screen or a dependency, open an issue first.

## Getting started

You need Windows 10/11 and the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0).
Visual Studio 2026, Rider and VS Code all work; open `Tack.sln`.

```powershell
dotnet run --project src/Tack
```

For Tack Focus (`web/`): Node 22, then `cd web; npm install; npm run dev` (see [web/README.md](web/README.md)).

**Keep your real data out of the way while developing:** create an empty `TackData` folder next to the
built exe (for example `src/Tack/bin/Debug/net10.0-windows/TackData`). Tack then stores everything there
(portable mode) instead of in `%LOCALAPPDATA%\Tack`. Delete the folder's contents to see the first-run
experience again.

Only one Tack runs per user. Launching it again just opens the running one, so quit your installed copy
(right-click the orb → Quit) before debugging, or set `TACK_INSTANCE=dev` (any value) for the debug copy
so both can run side by side (with its own `TackData` folder, as above).

## Where things live

| Path | What |
|---|---|
| `src/Tack/AppShell.cs` | Coordinates the orb and panel: expand/collapse, placement, shortcut, full-screen handling, and wires in the drop, snippets and fade when idle (`IdleFade.cs` beside it) |
| `src/Tack/Model/` | `Workspace` (all user state and every mutation), `TaskItem`, `NoteSheet`, `Settings`, `Search` (what Ctrl+F matches: the same rule as Tack Focus) |
| `src/Tack/Sync/` | The data model shared with Tack Focus: clocks, sort keys, merges, the `tackFocus` section of tack.json, device files and the sync engine. A port of `web/src/model` and `web/src/sync` that must give exactly the same results |
| `src/Tack/Services/` | `StateStore` (JSON persistence), `StateFile` (tack.json and records), `FolderSync` and `LocalSyncFolder` (sync through a folder), Import, accent colour, startup registration, log, single instance |
| `src/Tack/Interop/` | Win32 and DWM: glass, monitors/DPI, hotkey, shell watcher. All P/Invoke is in `NativeMethods.cs` |
| `src/Tack/Windows/` | The windows: orb, peek bubble, panel, and the bubble beside the orb after a drop; `Unfold`, the panel opening out of the orb and folding back (a DWM thumbnail); `UndoSlot`, the one Undo every toast offers (a drop's, a snippet's, a delete's) |
| `src/Tack/Drop/` | Dropping onto the orb and the paperclips it leaves: `Core/` reads a drag into tasks (bounded, tested with real data objects and hostile ones) and keeps `attachments.json`; `OleDropData` reads another app's OLE data; `DropModule` ties the orb, its bubble and the panel's toast together |
| `src/Tack/Launcher/` | The optional radial launcher (off by default): `Core/` is platform-neutral and unit-tested; the rest is its window, settings card and Windows launching/placement. See [docs/LAUNCHER.md](docs/LAUNCHER.md) |
| `src/Tack/Snippets/` | Images pasted into Notes: reading a paste (sizes checked before anything is decoded or copied), `snippets.json` and the `snippets` folder beside tack.json (never synced), and the full-size viewer |
| `src/Tack/Views/` | Tasks, Notes and Settings pages shown inside the panel, and search's results |
| `src/Tack/Controls/` | Custom-drawn orb, animation helpers, converters |
| `src/Tack/Themes/` | `Theme.xaml` (fonts and every control style), `Dark.xaml` / `Light.xaml` (colour palettes) |
| `tests/Tack.Tests/` | Tests for the sync model, tack.json, spaces, hostile sync files and local files, the launcher and its recent files (logic, plus its window and settings card off screen), search, the look settings and fade, dropping onto the orb (real and fake OLE data objects, `OleFakes.cs`) and snippets (pastes as the clipboard hands them over, without touching this PC's clipboard). A plain console app: no test packages. Set `TACK_SHOTS` (or `TACK_RENDERS` for the drop's drawings) to a folder to have the on-screen tests save what they draw there |
| `tests/shared/` | Cases both apps' tests read: `search.json`, what search matches (folding, where a match is, a workspace searched) |
| `tests/vectors/` | Shared test vectors: `sync.json` (model) and `sync-engine.json` (sync cycles, device files) from Tack Focus, `desktop-export.json` and `desktop-device.json` from Tack for Windows, `legacy-1.1.json` written by Tack 1.1 |
| `tools/make_icon.py` | Regenerates `Assets/Tack.ico` and `docs/icon.png` (needs Pillow) |
| `tools/winget-manifest.ps1` | Writes the winget manifests for a released version (prepared, not yet submitted: [docs/WINGET.md](docs/WINGET.md)) |
| `build.ps1` | Builds the release zips and the installer into `artifacts/` |
| `installer/Tack.iss` | The installer (Inno Setup 6): the portable build's Tack.exe, for everyone or just one user, upgrades in place, never touches `%LOCALAPPDATA%\Tack` |
| `web/` | Tack Focus, the web and mobile app (TypeScript, no runtime dependencies). See [web/README.md](web/README.md) |
| `docs/` | `DESIGN.md` (why Tack is the way it is), `SYNC.md` (how sync works, live since 1.3.0 / 0.2.0), `LAUNCHER.md` (the radial launcher), `ONEDRIVE-SETUP.md` (the Microsoft app registration), `WINGET.md` (the winget package) |
| `.github/workflows/` | `ci.yml` (build and tests), `release.yml` (Tack downloads on a tag on `main`), `web.yml` (Tack Focus tests and deploy to tackfocus.app) |
| `CLAUDE.md` | The security rules on top of these house rules (untrusted input, limits, calling Microsoft, CI/CD), for coding sessions and people alike |

## House rules

- **No new dependencies** without discussion. Tack references nothing beyond .NET and WPF.
- **No network access**, no telemetry, no accounts. Ever. Sync goes through a folder on disk that the
  OneDrive app keeps in step; Tack for Windows itself never opens a connection.
- **Nothing runs while idle.** No polling timers or looping animations; react to events instead.
- **Animations are short** (≤ 260 ms), eased, and never block input.
- **Place windows in physical pixels** via `ScreenGeometry`, not WPF's `Left`/`Top`.
- **Colours come from the palettes.** Reference brushes with `DynamicResource` (never `StaticResource`
  or a hex literal), and add any new key to both `Themes/Dark.xaml` and `Themes/Light.xaml`.
- **Every user-visible mutation goes through `Workspace`**, so saving and the orb stay in sync.
- **Destructive actions get Undo**, not confirmation dialogs.
- **Icon-only buttons need `AutomationProperties.Name`** so screen readers can announce them.
- Match the surrounding code: file-scoped namespaces, `_camelCase` fields, small focused classes.

## Testing

```powershell
dotnet run --project tests/Tack.Tests -c Release            # sync model, tack.json, spaces, launcher, drop, snippets, search, look
cd web; npm test                                            # Tack Focus, including the shared vectors
```

Three tools in the same project run a copy of Tack on your screen (its own temp data, `TACK_INSTANCE=uitestLook`
unless you set another `uitest…` name, nothing typed or clicked): `-- --frames` times every animation frame by
frame (see "Smooth enough, in software" in [docs/DESIGN.md](docs/DESIGN.md)), `-- --screens` takes pictures of
the panel's looks as the screen shows them, and `-- --unfold` pictures of the panel opening and folding. Run
them before and after a change to motion or the glass.

The two apps must merge and sync identically, so Tack for Windows' `Sync` code is checked against
vectors computed by Tack Focus's own code. If you change `web/src/model` or `web/src/sync`, regenerate
them and port the change: `npm run vectors` (in `web/`) rewrites `tests/vectors/sync.json` and
`sync-engine.json`, then `dotnet run --project tests/Tack.Tests -c Release -- --update` rewrites
`desktop-export.json` and `desktop-device.json` (what the desktop writes, which the web tests read back).
`web/tests/e2e/interop.spec.ts` (Windows only) runs Tack Focus in a browser against Tack for Windows'
own sync code through a folder on disk; build `tests/Tack.Tests` first.

## Before you open a pull request

- `dotnet build src/Tack -c Release -warnaserror` passes, and so does `dotnet run --project tests/Tack.Tests -c Release`.
- You've tried the change at 100% and at least one other display scale (150% is a good test), and on a
  second monitor if it touches placement.
- You've tried it in both the **Light** and **Dark** themes, with **Frosted glass** on and off.
- If behaviour changed, `README.md` (and `docs/DESIGN.md` if relevant) say so.

## Releasing

Bump `<Version>` in `src/Tack/Tack.csproj`, add the version's section to `CHANGELOG.md` (as
`## 1.2.0 (date)`), merge that pull request, then push a tag such as `v1.2.0` on `main`. The
[release workflow](.github/workflows/release.yml) builds the downloads with `build.ps1` and publishes them
to a GitHub Release whose text is that CHANGELOG section (`tools/release-notes.ps1`). It refuses a tag on
any commit that isn't already on `main`, before building anything, so always tag after the merge.

The installer (`Tack-x.y.z-setup.exe`, listed in `SHA256SUMS.txt` with the zips) comes from
`installer/Tack.iss`. The workflow installs one pinned Inno Setup version, checked against its SHA-256;
locally `build.ps1` uses Inno Setup 6 if it's installed (`winget install --scope user JRSoftware.InnoSetup`
needs no administrator) and skips the installer with a warning if not. To try an installer on a PC that
runs Tack, build it with `-InstallerTest <name>`: that one has its own AppId, name and uninstall entry,
so it can't upgrade or uninstall a real install. Install it with `/CURRENTUSER /VERYSILENT /DIR=<temp folder>`,
and set `TACK_INSTANCE` in the shell you run it from, so a Tack it starts doesn't just open yours.
Closing a running Tack (Restart Manager, both in Setup and in the uninstaller) only ever looks at the
Tack.exe in the install folder, so it can't close a Tack running from anywhere else.

Until a version is released, its changes collect under `## Unreleased` at the top of `CHANGELOG.md`
(and `web/CHANGELOG.md`); rename that heading to the version when you bump it.

**Tack Focus** has no tags: bump `version` in `web/package.json`, add a section to `web/CHANGELOG.md`,
and merging to `main` deploys it to tackfocus.app ([web/DEPLOY.md](web/DEPLOY.md)).
