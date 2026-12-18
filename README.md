# pi-dashboard-tui

A terminal dashboard for a fleet of pi sessions on one machine: **one tile card per agent**, showing
the provider and model it is connected to, a ~240-character summary of what it is doing, and a badge
that says whether it is **busy or idle**. Sub-agents appear as a compact tile *below* the manager
that spawned them; declared swarms get their own tile under that.

```
 ◆ pi dashboard v0.5.5                              1 manager · 2 sessions · 1 busy · 1 idle · updated 0s ago 18:16:01
   c chat │ 1 Agents │ 2 Activity │ 3 Swarms │ 4 Settings │ 5 Help                                 sort spawn ☾ sleep ok
─ agents ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
╭────────────────────────────────────────────────────────╮
│ ⠋ orchestrator                                   BUSY  │
│ tokenfactory · glm-5.3 (medium)                        │
│ turn 1 · 1 tool · ctx 41% · pid 642268                 │
├────────────────────────────────────────────────────────┤
│ read(src/layout.ts) · Reading the store and layout     │
│ modules so every manager gets a card and each worker   │
│ gets a tile underneath it; next I will render the bad… │
├────────────────────────────────────────────────────────┤
│ ⚙ read(src/layout.ts) 2.0s                             │
╰────────────────────────────────────────────────────────╯
╭─ sub-agents ───────────────────────────────────────────╮
│ 1 agent · 1 idle                                       │
│ model: claude-haiku-4-5                                │
│ ☾ scraper · idle 2s                                    │
╰────────────────────────────────────────────────────────╯
╭─ ◆ swarm review knot ──────────────────────────────────╮
│ running · 3 agents · 2s                                │
│ models: glm-5.3, claude-haiku-4-5                      │
╰────────────────────────────────────────────────────────╯
 q quit · ? help · 1-5 pages · ↑↓←→ move · ↵ detail · / filter · s sort · p pause · r reload
 /home/u/.pi/agent/dashboard · protocol v1 · reaping dead snapshots
```

It is a **reader**: a standalone process that watches the state directory written by the
[`pi-dashboard`](../pi-dashboard) pi extension. No server, no port, no IPC between the reporter and
the dashboard — just files.

The one addition is chat: the **Chat** page can hold real pi conversations, one tab each, and a
small daemon owns the processes so several dashboards can share them. That is still files only (a
transcript, an inbox per chat, a lock for the daemon) — see [Chat tabs](#chat-tabs).

## Install the reporter first

The TUI shows nothing without the extension publishing:

```bash
pi install /absolute/path/to/pi-dashboard     # then start (or restart) any pi session
```

## Run the dashboard

```bash
# from this checkout: one command, no build step (Node >= 22.18 runs the TypeScript directly)
./pi-dashboard

# make it a real command on PATH, once (the script resolves symlinks)
ln -s "$PWD/pi-dashboard" ~/.local/bin/pi-dashboard

# developer-only, if node on PATH is already >= 22.18
node /absolute/path/to/pi-dashboard-tui/src/index.ts

# one frame for a README, a log, or a test
COLUMNS=118 LINES=40 node /absolute/path/to/pi-dashboard-tui/src/index.ts --once
```

The launcher looks for node instead of trusting PATH: `PI_DASHBOARD_NODE`, then `node` on PATH,
then pi's own runtime (`~/.local/lib/pi-node/bin/node`, any `node-*/bin/node` beside it, and the
older `~/.local/share/pi-node` layout), then nvm, volta, `/usr/local/bin`, `/usr/bin`, homebrew.

It also **checks the version before using a binary**. A node older than 22.18 cannot strip
TypeScript, so it would fail with `ERR_UNKNOWN_FILE_EXTENSION` on `src/index.ts`; the launcher
skips such a node and keeps looking, which matters when a plain login shell's PATH resolves to an
old system node while pi ships a current one. If only old nodes exist — or `PI_DASHBOARD_NODE`
names one — it prints the version and path it found plus how to point it at a newer runtime, and
exits 127 instead of crashing in the middle of a frame.

`npm start` and `npm run dashboard` go through `./pi-dashboard` for exactly this reason. Starting
`node src/index.ts` (an old shell alias, or the old npm scripts) bypasses the check: on Node 18/20
that command ends in `ERR_UNKNOWN_FILE_EXTENSION: Unknown file extension ".ts"`, even though the
same machine has a newer node elsewhere. If you see that, use `./pi-dashboard`, and check what the
name resolves to with `type -a pi-dashboard node`.

```
Usage: pi-dashboard-tui [options]

  -d, --dir <path>   state directory (default ~/.pi/agent/dashboard, or $PI_DASHBOARD_DIR)
      --once         print one frame and exit (works without a TTY, good for logs and diffs)
      --doctor       probe the state directory, settings and reporter, then exit
      --page <id>    open a page first: chat | agents | events | swarms | settings | help
      --no-chat      disable chat tabs entirely (tiles only)
      --chat-host <mode> auto | manual — start the chat host for you (default auto)
      --restart-host  restart a running pi-dashboardd on start (open chats briefly
                      suspend and resume from their session files)
      --chat-cwd <path>  working directory for chats started here
      --chat-model <p/m> provider/model for new chats
      --role <text>  label this instance ("screen", "tmux", …)
      --plain        no ANSI at all (implied by --no-color, TERM=dumb or NO_COLOR)
      --no-color     disable colour, keep the box drawing
      --mono         monochrome palette (grey borders, no hues) with colour still on
      --no-keepawake do not try to stop the screen from blanking
      --read-only    never delete snapshots, even provably dead ones
      --ttl <ms>     treat heartbeats older than this as "no signal" (default 12000)
      --interval <ms> reload cadence in ms (default 1000, floor 1000 while running)
      --sort <mode>  spawn | busy | name
      --filter <text> start with a filter applied
      --config <path> settings file (default $PI_DASHBOARD_CONFIG or ~/.config/pi-dashboard/config.json)
      --no-config    ignore the settings file for this run
  -h, --help         usage
  -v, --version      version
```

Environment: `PI_DASHBOARD_DIR`, `PI_DASHBOARD_TTL_MS`, `PI_DASHBOARD_INTERVAL_MS`,
`PI_DASHBOARD_CONFIG`, `PI_DASHBOARD_CHAT`, `PI_DASHBOARD_CHAT_HOST`, `PI_DASHBOARD_CHAT_CWD`,
`PI_DASHBOARD_CHAT_MODEL`, `PI_DASHBOARD_CHAT_ROLE`, `PI_DASHBOARD_PI`, `PI_DASHBOARD_NODE`,
`XDG_CONFIG_HOME`, `COLUMNS`, `LINES`, `NO_COLOR`, `TERM`.

Without a TTY it refuses to start (exit 1) unless you pass `--once`, which is what you want in a
cron job or a CI check.

## Keys

| key | action |
| --- | --- |
| `q`, `ctrl-c` | quit (restores the terminal, releases keep-awake) |
| `?` | help page: every key, every badge, build info |
| `1` … `9` | jump to page (1 Agents, 2 Activity, 3 Swarms, 4 Settings, 5 Help) |
| `c` | the chat page (real pi conversations, one tab each) |
| on Chat: `←` `→` `[` `]` | previous / next chat tab |
| on Chat: `↵`, `i` | type into the selected chat (`↵` sends, `esc` cancels) |
| on Chat: `n` | new chat — choose a model, then the first message names the tab |
| on Chat: `R` | resume an earlier pi session from pi's own session directory |
| on Chat: `m` | switch the selected chat's live session to another model |
| on Chat: `T` | set the selected Qwen4 chat's thinking level for this chat session (`default`, `off`, `low`, `high`, `xhigh`) |
| on Chat: `p` | inspect the plugins/extensions loaded in each open chat session |
| on Chat: `l` | set a short label for the selected tab (works for dashboard and `▣` terminal tabs) |
| on Chat: `t` | take over a `▣` terminal session: confirm, stop its pi, resume the session here |
| on Chat: `a` | abort the running turn without ending the conversation |
| on Chat: `x` | close a dashboard chat's tab and stop its pi process; on a `▣` terminal session, just hide it. Closed/hidden tabs stay gone on this host |
| on Chat: `f` / `G` | follow the newest line again (scrolling up turns following off) |
| `tab` / `shift-tab` | next / previous page |
| `←` `→` `↑` `↓` | move between tiles (grid-aware: up/down skip a row of tiles) |
| `↵` | open the selected agent: full card, every field, children, swarms, recent events |
| `esc` | back to the grid / clear the filter |
| `/` | filter: type, `↵` apply, `esc` cancel. Matches name, provider, model, status, summary, cwd |
| `s` | cycle sort: spawn order → busy first → name |
| `p` | pause live updates (the fleet keeps running; the view freezes) |
| `r` | reload from disk immediately |
| `e` | jump to the activity log |
| `K` | toggle keep-awake at runtime |
| on Swarms: `↵` | open the swarm: members, live status, how each was linked |
| on Swarms: `f` | cycle the status filter (all → running → planned → done → failed → cancelled) |
| on Swarms: `o` | open the session that declared the swarm |
| `g` / `G` | top / bottom |
| `pgup` / `pgdn` | page up / page down |
| `ctrl-l` | redraw everything |
| on Settings: `↑` `↓` | move between the editable settings (the page body scrolls with `pgup`/`pgdn`) |
| on Settings: `←` `→` | change the value: enums wrap, numbers step, toggles flip |
| on Settings: `↵` / `space` | cycle the value forward |
| on Settings: `⌫` | unset the row, so the default (or the environment) wins again |
| on Settings: `w` | write the settings file atomically |
| on Settings: `x` | revert unsaved edits |
| on Settings: `R` | re-read the settings file from disk |

## What a card means

```
╭────────────────────────────────────────────────────────╮
│ ⠋ orchestrator                                   BUSY  │  name + state badge
│ tokenfactory · glm-5.3 (medium)                        │  provider · model (thinking level)
│ turn 1 · 1 tool · ctx 41% · pid 642268                 │  counters, context use, pid
├────────────────────────────────────────────────────────┤
│ Ship the fleet dashboard                               │  goal: what the thread is FOR (1 line)
│ read(src/layout.ts) · Reading the store and layout …   │  ~240-char summary (remaining lines)
├────────────────────────────────────────────────────────┤
│ ⚙ read(src/layout.ts) 2.0s    ⚡ 273 tok/s · 12.3k/200k │  activity, speed and context use
╰────────────────────────────────────────────────────────╯
```

The first body line is the **goal**: one line saying what the session exists to do, taken from the
request that opened the thread rather than from whatever it happens to be doing now. Everything
below it is the live summary. A goal derived by rule instead of written by a model is prefixed
with `≈` — the detail page (`↵`) shows both the goal and the verbatim opening task, and `/`
searches the goal text too. Reporters older than 0.3.0 publish no goal, and then the card simply
has no description line.

Badges, in order of precedence:

| badge | meaning |
| --- | --- |
| `NO SIGNAL` | heartbeat is older than the TTL — the process died without a clean shutdown |
| `CLOSED` | the session shut down cleanly; the card fades out after the grace window |
| `ERROR` | the last turn ended in an error (the message is in the summary) |
| `IDLE` | **not working** — waiting for the next prompt (the footer says for how long) |
| `WAITING` | the run finished but pi is waiting on user input |
| `STARTING` | session is up, no turn yet |
| `BUSY` | spinner + phase while a turn streams text or runs a tool |

Idle is stated in three places so it cannot be missed: the badge, the card footer (`idle 2s`), and
the header counters (`1 idle`). The sub-agent tile also marks each child `idle`/`busy`/`gone`.

While a card is working, its footer shows a live **token speed** (`⚡ 273 tok/s`) when one is
available, followed by **context use** (`12.3k/200k`) — the current context size and the model's
limit, when the reporter supplies enough information. Chat sessions reuse `pi-tokens-per-second`'s
exact footer status; reporter sessions are measured from the growth of their published `tokens`
counter, and a missing `contextWindow` is recovered from `tokens` + `contextPct`. The speed reading
lingers for a few seconds after a reply, then the usual status/age returns. Chat tabs for working
sessions are drawn in the same orange as the busy badge.

## Pages

* **Chat** — real pi sessions in tabs. `n` starts one, `↵` sends, `a` aborts, `x` closes; the
  transcript, thinking traces, tool calls and status come from the session itself. See
  [Chat tabs](#chat-tabs).
* **Agents** — the grid. Responsive: as many 46-column cards as fit, uniform width, top-aligned, so
  borders always line up. Long fleets scroll; the selection is scrolled into view. Sessions found in
  other terminals are included as tiles even when they have no reporter extension (`mode:
  interactive (terminal)`), so the grid matches the `▣` chat tabs.
* **Activity** — newest-first merged event log from every session, with kind counts.
* **Swarms** — fleet-wide index of declared swarms, grouped by owner, one row per swarm with its
  status, count, live progress (`1 busy · 2 idle`) and, for the selection, one row per member.
  `↵` opens the swarm: a member table showing each member's state, tools, context and *how it was
  linked* to a live session, or an honest "declared · no live session". `f` filters by status, `o`
  jumps to the owner. The reader never aborts or retries — those belong to the declaring session.
* **Settings** — two halves. The top is an editor for the display settings (sort, palette, colour,
  keep-awake, heartbeat TTL, refresh interval, chat on/off, host mode) with `w` to save them to the
  config file;
  the bottom is the diagnosis: source counts, oldest heartbeat, display, reporting interval,
  keep-awake method, environment. Fields that cannot change without a restart (TTL, interval) are
  labelled `next run`; sort, palette, colour and keep-awake apply as you change them. `dir` and
  `readOnly` are file-only on purpose — re-pointing the reader or turning deletion on mid-scroll
  is a restart-shaped decision, not a display option.
* **Help** — keys, badge legend, build info, how to extend.

Adding a page is a small, documented change: see [docs/EXTENDING.md](docs/EXTENDING.md).

## Chat tabs

The chat page holds **real pi conversations**, not summaries. One tab per chat, a transcript with
role labels, full thinking traces and folded tool calls, a status line naming the model and the
working directory, and an input line at the bottom.

A dashboard never hosts a conversation itself. A small daemon — `pi-dashboardd`, started
automatically with the first message when `chatHost` is `auto` — owns the `pi --mode rpc` children,
and everything the dashboards exchange is a file under `<dir>/chats`:

```
<dir>/chats/<chatId>/meta.json          name, model, status, counters, live text
                 stream.jsonl           the transcript, appended
                 inbox/<seq>-<by>.json  commands from a dashboard (prompt, abort, close)
<dir>/clients/<instanceId>.json         who is watching this state dir
<dir>/host.json                         the daemon's lock: pid, started, version
```

Because the state is a directory and not a socket, **two dashboards can share one fleet**: run one
on the machine's own screen, and a second inside `tmux` reached over ssh, pointed at the same `--dir`.
Both see the same tabs, both can type, and each shows `N dashboards` when more than one is attached.
Nothing is broadcast; each dashboard appends to the chat's inbox and reads the transcript
incrementally, so neither has to be the leader.

```bash
# on the machine, on its own screen
./pi-dashboard

# and a second instance over ssh, in a tmux pane, watching the same state
ssh machine -t tmux new -As dash ./pi-dashboard --role tmux

# read-only observer: sees every chat, cannot type into one
./pi-dashboard --read-only --role watch
```

Practical notes:

* Starting a new chat (`n`, or `enter` on an empty page) **asks which model first**. The list
  comes from `pi --list-models`, so extension-registered providers (and `models.json`) are included;
  `chatModel` is preselected, and the first row is always "pi default" (pi's own configured model).
* **Sessions running in other terminals are shown too.** The dashboard finds live `pi` processes
  (via `/proc`) and recently-written session files, and lists them as `▣` tabs and Agents tiles. Its
  own chat-host children are excluded, so a dashboard chat cannot reappear as a ghost terminal tab.
  A recently-written session that could not be paired with `/proc` still appears while it is actively
  working, which covers resumed sessions and sessions on another host sharing the session directory.
  They stay owned by their terminal until you press `t`: after an explicit confirmation it stops that
  pi with `SIGTERM`, waits for the process to exit, then resumes the same session file under the chat
  host. The terminal returns to its shell; the session file is untouched and remains available with
  `pi -r`. `x` only hides the `▣` tab, and remembers that choice on this host for as long as the
  process lives. `enter` does not silently type into someone else's terminal.
* **Resume old sessions.** `R` lists **every** pi session file, newest first, with the first prompt,
  date, model and cwd — there is no 30-session cap. A session the dashboard already labelled shows
  that label instead of the first prompt — for closed chat tabs and for `▣` terminal sessions alike
  — and the label follows it into the resumed tab. The **whole** session is loaded into the tab
  (no 4 000-record or 32 MB cut), so a long conversation keeps its beginning. Choosing one opens it
  as a new chat tab and spawns
  `pi --mode rpc --session <file>` under the host, with the existing transcript already shown.
  Files a live dashboard chat or terminal pi is still writing are excluded, and the check is repeated
  when you press enter, so resuming cannot create a second writer. Closing a chat leaves its
  transcript on disk; it no longer occupies a tab. New chats keep a real pi session, so `R`
  resumes them with their memory. A closed chat from an older build that has no pi session is
  offered too: choosing it reopens the same tab from `stream.jsonl`, transcript intact.
* **Slash commands go to the harness.** Typing `/reload`, `/compact`, `/new`, `/session`, `/name`,
  `/export`, `/clone`, `/model provider/model`, `/qwen4-think <level>` or `/quit` in the input line
  performs the real pi action: the host sends the RPC operation, or (for `/reload` and
  `/qwen4-think`) the text is dispatched to an extension command in the chat's own pi child. None
  of them becomes model input. `/settings`, `/login`, `/tree`, `/share` and the other terminal
  panels answer with a note, and unknown `/…` text is still forwarded for prompt templates and
  `/skill:` commands.
* **Tokens/sec.** If the `pi-tokens-per-second` extension is loaded in the chat host, its live footer
  status is mirrored into the chat status line (`⚡ ~275 tok/s` while streaming, then the measured
  `⚡ 273 tok/s · 38 tok in 0.1s`). The host reads pi's RPC `setStatus` requests, strips colour, and
  stores the text in the chat's `meta.json`, so every attached dashboard sees the same number. No
  change to the plugin is needed. A dashboard talking to an older host, which does not forward
  `setStatus`, estimates the same live number from the growth of the streamed text instead.
* **Context usage.** The chat status line shows the current context occupancy as
  `ctx 42%/128k`, refreshed when the chat opens, after each turn, and after
  compaction. The host reads it from pi's `get_session_stats` and stores it in
  `meta.json`; after compaction pi reports the occupancy as unknown until the
  next assistant response, shown as `ctx ?/128k` rather than a stale number.
  Hosted chats also publish these values to the Agents page.
* **Per-prompt timing and speed.** A prompt sent to an idle chat starts a run. When `agent_end`
  arrives, the transcript gets a trailing line such as
  `⏱ inference 12.4s · tok/s slowest 210 · highest 288 · avg 247`, timed from prompt submission to
  the final response and sampled from the token-speed plugin's live/final readings. Follow-ups sent
  while pi is still working count toward the same run. A message typed mid-run is sent as a **steer**
  (Enter, joining the turn in flight, as in pi's TUI); Alt+Enter queues it as a **follow-up** instead.
  Queued prompts wait above the input box (`⏳ steer › …` / `⏳ after › …`) and are written into the
  transcript only when pi actually delivers them to the model, so the history keeps the real order.
* **A live host is never killed by the dashboard.** The daemon records its build version in
  `host.json`. If a running daemon predates the dashboard, the dashboard reuses it and says so; it
  does **not** send `SIGTERM`, because that would close every open conversation. The daemon is
  deliberately detached, so quitting or restarting the TUI does not touch it either. New host code
  takes effect only when the daemon exits on its own (for example after its last chat is closed),
  and the next dashboard start spawns the matching build. Pass `--restart-host` to opt in to
  stopping and relaunching a live daemon on startup; it closes the current pi children and the new
  host immediately reopens them from `open-chats.json` via their session files (history is kept,
  an in-flight turn is interrupted). While an old daemon is live, stale
  `working` flags are corrected from the transcript: a final assistant message (or the `⏱` timing
  note written after it) means idle, while a user prompt, a tool call/result, live reasoning, or a
  mid-turn note (compaction, retry) keeps the tab orange. A completed tool call is **not** the end
  of a turn.
* **Closing is remembered.** `x` hides the tab for this host in
  `<state>/chat-hidden-<host>.json`; closed dashboard chats (`status: closed`) are not tabs at all.
  Exit and start the dashboard again and they stay gone. The transcript remains on disk, and `R`
  can pick it up later (or reopen it in place when it predates persistent pi sessions). A hidden
  terminal tab becomes eligible again after that pi process exits.
* **Labels.** `l` sets a short shared label on any tab, including a `▣` terminal session that cannot
  be typed into. Labels live in `<state>/chat-labels.json`, so every attached dashboard sees the same
  names; the same label also names that session on the **Agents** page. Labels are carried across a
  takeover, and clearing one falls back to the chat's own name.
* **Switching models.** `m` opens the model chooser for the **selected chat**, not just for a new one:
  the host asks pi to `set_model` and the tab/status line follow the model pi actually reports. A `▣`
  terminal session must be taken over first, because its pi is driven from another window.
* **Per-chat Qwen4 thinking.** With the `pi-qwen4-thinking` package installed, `T` opens a level
  picker for the selected Qwen4 chat: `default`, `off`, `low`, `high`, `xhigh`.
  The host sends `/qwen4-think <level>` to that chat's pi child, and the extension stores it under
  the dashboard chat id, so two Qwen4 chats can use different levels. The status line shows the
  extension's `qwen4-think: <level>` status. `default` clears the override and lets Ollama use the
  model's own setting.
* **The transcript opens at its end.** A chat loads its newest 100 lines first; scrolling up to the
  top pages in 100 older lines at a time, so a long conversation never delays the first frame. A new
  line arriving always re-enables follow and keeps the viewport on the newest line.
* **The input box grows with the prompt.** The draft hard-wraps at the box's content width and gains
  one footer row for every line it needs, so the whole prompt stays visible instead of scrolling out
  of a single line. `←`/`→`, home/end, and `↑`/`↓` or pgup/pgdn move a caret through the draft (and
  the label editor), so an earlier word can be fixed without deleting everything after it. Prompts
  queued while pi is working stay above the draft until pi starts them. The transcript keeps
  following the newest line while the box grows, so the end
  of the conversation stays anchored above the input.
* While the selected chat's agent is running, the status line shows a fixed-width `....` progress
  bar. It fills one of five reserved spaces at a time, so the status text after it never shifts.
  `working` ends on pi's real `agent_end` event, not just transcript silence.
* The host survives the dashboard: closing the TUI does not end your conversations. It exits after
  30 minutes with no open chats — attached dashboards do not keep it alive, because a dashboard can
  always start it again — and takes its `pi` children with it.
* A chat whose host died is shown as `orphaned — host gone` rather than as idle. The transcript is
  still readable, which is the point of keeping it on disk.
* `--no-chat` (or `chatEnabled: false`) turns the page off; `--chat-host manual` means the daemon
  only runs when you start `./pi-dashboardd` yourself.
* `--chat-cwd` decides where a new chat starts; `--chat-model` is the model preselected in the
  chooser (the chooser itself is always shown, so nothing silently starts on an old model).

The full file contract — every field, status, command and locking rule — is in
[docs/CHAT.md](docs/CHAT.md).

## Configuration

Six display settings can be changed from the Settings page and saved with `w`. They live in
`~/.config/pi-dashboard/config.json` (or `$XDG_CONFIG_HOME/pi-dashboard/config.json`, or
`$PI_DASHBOARD_CONFIG`, or `--config <path>`):

```json
{
  "version": 1,
  "sort": "busy",
  "palette": "mono",
  "color": true,
  "keepAwake": true,
  "ttlMs": 12000,
  "intervalMs": 2000
}
```

`dir` and `readOnly` are also read from the file, but are not editable in the UI:

```json
{ "version": 1, "dir": "/srv/pi-dashboard", "readOnly": true }
```

The chat keys split by nature. `chatEnabled` and `chatHost` are display-shaped and live in the
Settings editor; `chatCwd`, `chatModel` and `chatRole` are file-only, like `dir`:

```json
{
  "version": 1,
  "chatEnabled": true,
  "chatHost": "auto",
  "chatCwd": "/home/me/project",
  "chatModel": "tokenfactory/glm-5.3",
  "chatRole": "screen"
}
```

**Precedence:** built-in defaults → config file → environment → flags. So a cron job can pin
`--dir` while the file keeps the colours; `PI_DASHBOARD_TTL_MS` beats the file but not `--ttl`.

**Forgiving on purpose.** Unknown keys are ignored, a wrong type is dropped with a warning, and a
corrupt file is reported in Settings (and by `--doctor`) while the dashboard starts on defaults. A
bad settings file never stops the fleet from being visible. Writes are atomic (temp file + rename),
so a crash cannot leave a half-written config.

`--no-config` ignores the file for one run; useful for reproducing a report.

## Doctor

`--doctor` answers "why is my dashboard empty?" without a UI. It only reads, prints plain text, and
exits non-zero when something is actually broken (so it can gate a cron job or a bug report):

```
  pi-dashboard-tui doctor
  12 checks · 0 error(s) · 1 warning(s)

  ok    node        v24.22.1
  ok    config      ~/.config/pi-dashboard/config.json (not created yet, using defaults)
  ok    state dir   ~/.pi/agent/dashboard (3 entries)
  ok    snapshots   5 agent, 2 swarm · newest heartbeat 0s ago
  ok    protocol    v1, agreed with every snapshot
  ok    versions    5 snapshot(s) from pi-dashboard v0.2.0
  ok    clock       snapshot timestamps agree with this host
  ok    filesystem  ext4 on /
  ok    events      22 line(s), last 0s ago
  warn  reporter    pi-dashboard is not in packages[] — install it with: pi install /path/to/pi-dashboard
  ok    display     color off, stdout is not a TTY (interactive mode needs one; --once works)
  ok    keep-awake  enabled, last method: not started (doctor)

  verdict: usable, with warnings
```

The checks, in order:

| Check | What it means |
| --- | --- |
| `node` | the TUI needs >= 22.18 for native TypeScript |
| `config` | the settings file; missing is fine, corrupt is a warning |
| `state dir` | missing is a **failure** — nothing can work without it |
| `snapshots` | how many, and how old the newest heartbeat is (older than the TTL = no signal) |
| `protocol` | a snapshot speaking another version is a **failure**: upgrade one side |
| `json` | unparseable files are a warning; mid-write is normal |
| `versions` | two reporter versions publishing into one fleet means one of them is missing fields |
| `host` | snapshots from other machines can only be judged by heartbeat |
| `clock` | a host whose clock is ahead writes future-dated snapshots, which never go stale |
| `filesystem` | a network filesystem (nfs, cifs, sshfs) makes file watching unreliable; the reload timer still polls |
| `events` | the activity log line count and last timestamp |
| `reporter` | whether `pi-dashboard` is in pi's `packages[]`, and its version when the source is readable |
| `display` | colour and TTY, because "no colours, no keys" starts here |
| `keep-awake` | whether the screen inhibitor is enabled and what it last used |

Note that `--once` and the interactive dashboard reap snapshots whose pid is provably gone; run the
doctor before `--once` if you are inspecting a dead session, or pass `--read-only`.

## Keep the screen awake

While the dashboard is open it asks the session not to blank the screen, best-effort, using two
independent mechanisms that are combined on Linux:

* **Inhibitor** — `systemd-inhibit --what=idle --mode=block` (logind idle inhibitor, honored by
  GNOME/KDE/MATE and by logind's own idle action) → D-Bus `org.freedesktop.ScreenSaver.Inhibit`
  (also `org.gnome`, `org.mate`, released with the matching `UnInhibit` cookie) → `caffeinate` on
  macOS.
* **X11 takeover** — on bare window managers (i3, awesome, plain startx) nothing consumes logind
  idle inhibitors, so an "active" inhibitor proves nothing about the screen and the X server is
  the only authority. The dashboard then disables DPMS blanking (`xset dpms 0 0 0`, restoring the
  previous timeouts on exit) — the DPMS timers reset only on real input, and neither
  `xset s reset` nor `xset dpms force on` stops the blank — and every 20 s resets the screensaver
  timer (`pkill -HUP -x xss-lock`, xss-lock's own reset path, plus `xdg-screensaver reset` /
  `xset s reset`) so xss-lock never fires the locker.

The takeover runs *alongside* the inhibitor, not only as its fallback. While a locker process
(i3lock, swaylock, slock, …) is running it stands down entirely: a locked screen should stay dark,
and a forced screensaver reset would make xss-lock kill the locker it started. One caveat: if the
dashboard is killed with SIGKILL the DPMS timeouts are not restored — `xset dpms 600 600 600`
(or your values) puts them back; every normal exit path restores them.

The header shows `☾ sleep ok` when it is holding, and `K` toggles it. `--no-keepawake` turns it off
entirely. On Wayland or a bare console nothing may work; the dashboard then says so in Settings
instead of pretending.

Keeping the screen on is a request, not a promise: a policy daemon, a lid switch or a session
lock can still blank it.

## Rendering notes

* **Pure render function.** `App.renderFrame(width, height)` is a function of the fleet, the tick
  and the theme, so `--once`, snapshots and unit tests never touch the terminal.
* **Line-diff renderer.** Only changed rows are rewritten (`Screen`), which keeps it usable over
  ssh and in tmux. Widths are computed from display width, not string length: CJK and emoji count as
  two cells, combining marks as zero, so a card border never shifts because a model name contains
  ⚡.
* **Graceful degradation.** `--plain`, `--no-color`, `--mono`, `NO_COLOR` and `TERM=dumb` all work;
  nothing is styled with a bare escape sequence, so redirected output stays grep-able.
* **It only writes what it must.** Snapshots are deleted only when their pid is provably gone on
  this host (which the reporter would have done anyway); `--read-only` disables that. Chat adds
  writes of its own, but only under `<dir>/chats`, `<dir>/clients` and `<dir>/chat-labels.json`: an
  inbox command, a presence file, your tab labels, and nothing that a session publishes. A takeover
  writes no session file itself; pi does that when the resumed child runs.

See [PROTOCOL.md](PROTOCOL.md) for the file contract and [docs/EXTENDING.md](docs/EXTENDING.md) for
adding pages, badges and keep-awake strategies.

## Development

```bash
npm test           # text, keys, protocol, store, layout, goals, app, settings, config,
                   # doctor, keep-awake, cli, launcher, chat (transcript, inbox, host, board,
                   # page, model catalogue, labels, takeover, sessions, Qwen4 thinking)
npm run typecheck  # tsc --noEmit
npm run snapshot   # render one wide frame from the default state dir
```

There is no build step: Node ≥ 22.18 strips the types on the fly. `bin/pi-dashboard-tui.mjs` is the
only JavaScript file in the repository; it checks the node version, then imports `src/index.ts`.

To develop without running real agents, use the reporter's synthetic fleet:

```bash
node ../pi-dashboard/smoke.ts --dir /tmp/dash-state --ticks 200 --delay 250 &
COLUMNS=118 LINES=44 node src/index.ts --dir /tmp/dash-state
```

Layout:

```
src/index.ts      entry point, direct-execution guard, --once/--doctor paths
src/cli.ts        argument parsing, usage, config/env/flag precedence
src/config.ts     config file: path, validate, load, atomic save, editable fields
src/doctor.ts     read-only probes behind --doctor (one verdict per line)
src/app.ts        App: pages, keys, header/footer, tick loop, pure renderFrame, settings state
src/screen.ts     alt screen, raw mode, key decoding loop, line-diff renderer
src/store.ts      state dir reader: fleet assembly, parent linking, staleness, reaping
src/layout.ts     tile cards, sub-agent and swarm tiles, responsive grid
src/status.ts     badges, spinners, model/child summaries
src/text.ts       display-width aware truncate/pad/wrap, ages, clocks
src/theme.ts      colour themes (256-colour, mono, plain)
src/keepawake.ts  logind / D-Bus / xset / caffeinate strategies
src/pages/        one module per page + the registry
test/             node:test suites
```

## License

MIT
