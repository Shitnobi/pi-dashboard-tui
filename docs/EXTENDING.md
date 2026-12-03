# Extending pi-dashboard-tui

Everything in the dashboard is built out of a handful of seams: **pages**, **tiles**, **badges**,
**keep-awake strategies**, **swarm membership**, and **settings** (config file + `--doctor`). Each one
is a single small module plus a registration line, and each one is exercised by the test suite, so
you can add to the dashboard without learning the renderer.

Read [PROTOCOL.md](../PROTOCOL.md) first — a page can only show what the reporter publishes.

## 1. Pages

A page is a pure-ish renderer. It is handed a `Dashboard` (view state + navigation verbs) and returns
lines; the App owns the frame, the viewport, scrolling and the footer, so a new page is usually 40
lines of formatting, not a widget tree.

### The contract (`src/pages/types.ts`)

```ts
export interface Page {
  id: string;                 // "metrics"
  title: string;              // tab label
  tab: boolean;               // false = hidden page, opened by other pages
  shortcut?: string;          // "6" — number key jump
  hint?: string;              // one-word footer hint
  footer?: Array<[string, string]>;  // per-page footer key hints (defaults to the global set)
  help?: HelpEntry[];         // shown on the Help page
  render(app: Dashboard): PageRender;
  handleKey?(key: Key, app: Dashboard): boolean;   // true = consumed
}

export interface PageRender {
  lines: string[];     // scrollable body
  focus?: number;      // line that must stay visible
  header?: string[];   // pinned above the scroll area
  subtitle?: string;   // breadcrumb in the top bar ("detail: orchestrator")
}
```

`Dashboard` gives you `fleet`, `theme`, `tick`, `width`, `bodyHeight`, `selection`, `filter`, `sort`,
`keepAwake`, `paused`, `ttlMs`, `intervalMs`, `readOnly`, the settings state (`configPath`,
`configDraft`, `configSaved`, `configDirty`, `configCursor`, `configWarnings`), plus the verbs
`selectedGroup()`, `openDetail()`, `closeDetail()`, `select()`, `setPage()`, `setFilter()`,
`setSort()`, `setPaused()`, `notify()`, `quit()`, `redraw()` and the settings verbs (`configField()`,
`selectConfigRow()`, `changeConfig()`, `clearConfigField()`, `saveConfigDraft()`,
`revertConfigDraft()`, `reloadConfigDraft()`).

### Worked example: a "Metrics" page

`src/pages/metrics.ts`:

```ts
import { isBusy } from "../store.ts";
import { formatAge, padToWidth, truncateToWidth } from "../text.ts";
import type { Dashboard, Page, PageRender } from "./types.ts";

export const metricsPage: Page = {
  id: "metrics",
  title: "Metrics",
  tab: true,
  shortcut: "6",
  hint: "fleet counters",
  help: [{ keys: "r", description: "reload from disk" }],

  render(app: Dashboard): PageRender {
    const t = app.theme;
    const agents = app.fleet.agents;
    const busy = agents.filter((a) => isBusy(a.snap.status)).length;
    const tools = agents.reduce((n, a) => n + a.snap.tools, 0);
    const errors = agents.reduce((n, a) => n + a.snap.toolErrors, 0);
    const ctx = agents.map((a) => a.snap.contextPct).filter((n): n is number => typeof n === "number");
    const avgCtx = ctx.length ? Math.round(ctx.reduce((a, b) => a + b, 0) / ctx.length) : 0;

    const row = (label: string, value: string) =>
      truncateToWidth(`  ${padToWidth(t.style("muted", label), 22)}${t.style("value", value)}`, app.width, "…");

    return {
      header: [t.style("dim", `  ${agents.length} sessions · ${busy} busy · ${app.fleet.staleCount} no-signal`)],
      lines: [
        "",
        row("sessions", String(agents.length)),
        row("busy / idle", `${busy} / ${agents.length - busy}`),
        row("tool calls", String(tools)),
        row("tool errors", String(errors)),
        row("mean context use", `${avgCtx}%`),
        row("swarms", String(app.fleet.swarms.length)),
        "",
        ...agents.map((a) =>
          row(a.name, `${a.snap.provider ?? "?"} · ${a.snap.model ?? "?"} · ${formatAge(a.ageMs)}`),
        ),
      ],
    };
  },
};
```

Register it in `src/pages/index.ts`:

```ts
import { metricsPage } from "./metrics.ts";

export const PAGES: Page[] = [
  agentsPage, eventsPage, swarmsPage, settingsPage, helpPage,
  metricsPage,          // <- new tab, shortcut 6
  detailPage,           // hidden
];
```

That is the whole change: the tab bar, the `6` shortcut, `tab`/`shift-tab` cycling and the Help page
all derive from `PAGES`. The App already calls `reload()` on a timer, so `render` runs again on the
next tick — no subscriptions, no cleanup.

### Conventions that keep it working

* Use `truncateToWidth` / `padToWidth` from `src/text.ts` on **every** line you emit — they count
  display cells (CJK = 2, combining = 0), which is what stops borders from shifting.
* Use `app.theme.style(role, text)` rather than raw escapes; roles are `title`, `header`, `value`,
  `accent`, `busy`, `idle`, `warn`, `err`, `ok`, `muted`, `dim`, `child`, `swarm`, `selected` and the
  mono/plain themes then work for free.
* Set `focus` to the selected row's index so `App` scrolls it into view, instead of computing scroll
  offsets yourself.
* Keep `render` free of I/O. Everything it needs is already in `fleet`; add a field to `Fleet` in
  `src/store.ts` if it is not.
* Page keys are only consulted for keys the App does not own; return `false` for anything you did
  not handle.
* Lay out to `app.width`, never to `process.stdout.columns`: it is the *content* width, one column
  narrower than the terminal. The last column belongs to the scrollbar, which is what keeps the
  right-hand card's border closed while the body scrolls.

## 2. Tiles (cards)

`src/layout.ts` owns the tile vocabulary:

* `renderAgentCard(view, { width, theme, tick, selected? })` — the manager card;
* `renderChildrenTile(views, { width, theme, tick })` — the `sub-agents` tile;
* `renderSwarmTile(swarm, { width, theme, tick })` — the `◆ swarm <label>` tile, including a live
  `1 busy · 2 idle` progress row when `swarm.members` resolve;
* `computeLayout(groups, width, ...)` — wraps them into a responsive grid and returns a `Tile`
  (with `top`/`height`, used for scroll-into-view).

Tiles take **views** (`AgentView`, `SwarmView` from `src/store.ts`), not raw snapshots: a view is the
snapshot plus derived facts (`ageMs`, `busy`, `stale`, `children`, `swarms`). To add a row to the card,
edit `renderAgentCard`; the card is a closed box of fixed width, so if the new row can grow, wrap it
and let the box height follow (`renderAgentCard` sizes from the lines it produced).

Ordering inside a group is deliberate and pinned by `test/layout.test.ts`: manager card → one
`sub-agents` tile (only if there are children) → one tile per swarm. Change that test's expectations
when you change the vocabulary.

## 3. Badges and status words

`src/status.ts` is the only place that decides what a state is called:

```ts
badgeFor(status, { stale, ended })  // "BUSY" | "IDLE" | "NO SIGNAL" | …
statusWord(status)                  // lowercase word for prose ("idle")
paintBadge(text, theme, kind)       // themed, padded
isIdle(status)                      // one predicate, used by cards, header counters and tiles
```

If the reporter (or your own producer) adds a status, extend the union in `src/protocol.ts` and add a
case here — an unknown status currently degrades to its raw label, which is safe but ugly. Keep `idle`
and `waiting` distinct: "not busy right now" and "waiting for you" are different facts, and the header
counters count them separately.

## 4. Keep-awake strategies

`src/keepawake.ts` tries strategies in order and reports which one won:

| strategy id | how it works |
| --- | --- |
| `systemd-inhibit` | spawn `systemd-inhibit --what=idle --mode=block sleep infinity`, SIGTERM on stop |
| `dbus-screensaver` | `org.freedesktop.ScreenSaver.Inhibit` / `UnInhibit` with the returned cookie |
| `gnome-screensaver` | the same on `org.gnome.ScreenSaver` |
| `xdg-screensaver` | `xdg-screensaver reset` on a timer, after an `xset s reset` probe |
| `caffeinate` | `caffeinate -w <pid>` (macOS) |
| `none` | nothing worked; the UI says so instead of pretending |

To add one: append a candidate probe to the ordered list in `startKeepAwake()`, give it a
`KeepAwakeStatus` (`{ active, method, detail, ... }`) and make `stop()` idempotent — it is called both
by the `K` toggle and by the exit path. Nothing else needs to know: the header and the Settings page
display whatever `status()` returns. `test/keepawake.test.ts` drives the whole thing with a fake
`spawn`, so a new strategy is testable without touching the real session.

## 5. Swarm membership (`src/swarm.ts`)

A swarm snapshot only carries a declaration: `count`, `models`, and optionally `members[]` with
`name`, `model`, `status` and — when the declaring agent knows them — `sessionKey`,
`sessionFile`, `sessionId`. `resolveSwarmMembers(snap, agents)` turns that into `MemberView[]`:

each session is claimed at most once, in the order `sessionKey` → `sessionFile` → `sessionId` →
unique `name` (children of the owner first) → unique `model`. A member that resolves to nothing
keeps its declaration and is rendered as "declared · no live session" — the reader never invents
status. The result is computed once in `buildFleet` and stored on `SwarmView.members`, so the tile,
the index and the detail page all see the same links.

The same module owns the index's ordering (`visibleSwarms`: owner-alphabetical, oldest first, then
the status filter) so the cursor and the drawn rows cannot drift apart, plus `swarmProgress` /
`progressText` (`1 busy · 2 idle · 1 unlinked`) shared by every surface.

`src/pages/swarms.ts` is the fleet-wide index and `src/pages/swarm-detail.ts` the per-swarm member
table; they share `src/pages/fields.ts` for aligned `label  value` rows. Both are readers: abort and
retry are deliberately not implemented, because the dashboard has no channel back to a session —
that belongs to the agent that declared the swarm.

## 6. Settings (`src/config.ts` + `src/pages/settings.ts`)

Settings are a flat JSON bag, `ConfigValues`. Two lists decide what the app does with them:

* `src/config.ts` owns the file: `configPath()` (env precedence), `validateConfig()` (forgiving:
  unknown keys ignored, wrong types dropped with a warning), `loadConfig()`, `saveConfig()` (temp
  file + rename), `serializeConfig()` and `sameConfig()` for the "unsaved changes" marker.
* `EDITABLE_FIELDS` is the single source of truth for the editor: key, label, kind
  (`enum`/`boolean`/`number`), options or step, and — for settings that cannot change without a
  restart — `nextRun: true`. `cycleField()` computes the next value; the page only formats it.

The App holds the state, not the page: `configSaved` (what is on disk), `configDraft` (what `w`
would write), `configCursor`, and `applyConfig(key, value)` which pushes a change into the running
app. Live-appliable today: `sort` (reorder + reload), `palette`/`color` (rebuild the `Theme`),
`keepAwake` (start/stop the inhibitor). `ttlMs`/`intervalMs` are persisted as `next run` because the
`DashboardStore` was constructed with the old values and the reload timer already exists — applying
them live would mean rebuilding both.

To add a setting:

1. add the key to `ConfigValues` and to the validator in `validateConfig()`
2. add a `ConfigField` to `EDITABLE_FIELDS` (or skip it for restart-shaped keys such as `dir`)
3. handle it in `App.applyConfig()` if it can change live; otherwise mark it `nextRun`
4. add a case to `test/config.test.ts` and, if it is live, `test/settings.test.ts`

The Settings page swallows `s` and `p` on purpose: the global sort and pause keys would change
state behind the editor's back, leaving the rows and the run disagreeing. Every other global key
still works there, including the number shortcuts and `tab`.

## 7. Doctor (`src/doctor.ts`)

`--doctor` is a set of independent read-only probes. Each one returns a `Check { name, verdict,
detail }` where the verdict is `ok`, `warn` or `error`; `runDoctor()` prints them in order and
exits non-zero only on an `error` (something that makes the dashboard impossible, such as a missing
state directory or a protocol version mismatch).

Adding a probe is deliberately boring: build one `check(...)`, push it, and keep the detail one
short sentence. Do not throw — a probe that cannot read something reports `warn` with the reason.

Three probes read the world outside the state directory, so they take their input through
`DoctorInput` and stay testable without the real machine:

* `mounts` — the `/proc/mounts`-shaped table behind `mountFor()`, which picks the longest mount
  containing the state dir and warns on `nfs`, `cifs`, `sshfs`, `9p` and friends: writes made on the
  other end of the network do not always fire `fs.watch`, so the reload timer is the real source of
  truth there.
* `now` — the clock used for the skew probe. A writer whose clock is ahead produces snapshots dated
  in the future, and a future timestamp is *never* older than the TTL, so those sessions can never
  go `NO SIGNAL`. The probe warns with the worst delta instead of pretending the fleet is fresh.
* `env.HOME` — where `settings.json` lives, so the reporter probe can report the version it finds in
  the `package.json` next to a local install path (`(v1.4.2)`), or fall back to silence when the
  source is a git URL.

The `versions` probe needs no injection: `reporterVersion` rides along in every snapshot, so a fleet
running two reporters is visible from the files alone. That is an additive optional field in
`src/protocol.ts` — snapshots from before it exist simply lack the key, and the probe then stays
silent instead of guessing.

The remaining seam is per-agent accounting (token totals, cost) which the protocol does not carry

yet — that belongs in `pi-dashboard` first.

## 8. What is deliberately not implemented

* **Abort/retry from the dashboard.** The reader has no channel back to a session; that belongs to
  the agent that declared the swarm (`pi-dashboard` could add a command file, but then the TUI is no
  longer read-only).
* **`dir`/`readOnly` in the settings editor.** Restart-shaped, so the page documents them instead of
  offering a key that would silently re-point the reader mid-scroll.
* **A `--print-config` mode.** The file is six keys; `cat` is the right tool.
