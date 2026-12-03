# The file contract this dashboard reads — v1

`pi-dashboard-tui` is a reader. It never publishes, never opens a socket, and never needs a
credential. It watches a directory and turns the JSON it finds into tiles.

The **canonical** definition lives with the writer:
[`pi-dashboard/src/protocol.ts`](../pi-dashboard/src/protocol.ts) and
[`pi-dashboard/PROTOCOL.md`](../pi-dashboard/PROTOCOL.md). `src/protocol.ts` in this repository is a
vendored read-side mirror: same constants, same shapes, plus the readers (`readAgentSnapshots`,
`readSwarmSnapshots`, `readRecentEvents`) that tolerate torn files. When the contract changes, both
copies and both documents change together and `PROTOCOL_VERSION` is bumped.

This page is the reader's summary; treat the reporter's document as normative.

## Directory

Default `~/.pi/agent/dashboard`, overridable with `PI_DASHBOARD_DIR` or `--dir`.

```
agents/<sessionKey>.json     one snapshot per live session       (AgentSnapshot)
swarms/<swarmKey>.json       one per declared swarm              (SwarmSnapshot)
events.jsonl                 append-only activity log            (EventRecord per line)
events.1.jsonl               previous log after rotation
```

`sessionKey` = first 10 hex chars of `sha256(sessionFile ?? sessionId)`;
`swarmKey` = `sha256(ownerSessionKey + "\0" + label)`.

The dashboard also keeps two directories of its own, unrelated to this contract:

```
chats/<chatId>/    conversations the dashboard drives (meta, stream, inbox)
clients/<id>.json  which dashboard instances are attached
host.json          the chat daemon's lock
```

Those are a **different** format with their own version (`CHAT_FORMAT_VERSION`),
documented in [docs/CHAT.md](docs/CHAT.md). Nothing above changes because chat
exists: a reporter still writes snapshots, and a dashboard that never opens the
Chat page never touches `chats/`.

## AgentSnapshot — what a card is drawn from

| field | used for |
| --- | --- |
| `sessionKey`, `sessionId`, `sessionFile`, `name`, `label` | tile identity, detail page, filter |
| `pid`, `host` | liveness: a dead pid on this host means the card is `NO SIGNAL` immediately |
| `provider`, `model`, `modelName`, `api`, `thinking` | the `provider · model (thinking)` line |
| `reporterVersion` | doctor only: mixed reporters across one fleet are a warning |
| `status`, `statusSince`, `phase` | the badge, the spinner, `BUSY 12s` / `idle 3m` |
| `summary` (≤240), `activity` (≤100) | the card body and the footer line |
| `goal` (≤96), `goalSource`, `task` (≤240) | the first body line, and the detail page's `goal`/`task` fields |
| `turn`, `tools`, `toolErrors`, `contextPct`, `tokens` | the counters row |
| `contextWindow` (optional) | the model's context limit; when absent, readers derive it from `tokens` + `contextPct` |
| `tokensPerSecond` (optional) | a measured output rate; readers fall back to the growth of `tokens` |
| `startedAt`, `updatedAt`, `endedAt`, `seq` | ages, staleness, the ended-grace window |
| `parentSessionKey` / `parentSessionFile` / `parentSessionId` | nesting under the manager |
| `cwd`, `mode` | detail page, filter |

Statuses: `starting`, `thinking`, `streaming`, `tool` (→ `BUSY`), `waiting` (→ `WAITING`), `idle`
(→ `IDLE`), `error` (→ `ERROR`), `ended` (→ `CLOSED`). Anything else is drawn as a plain label, so
a future status never crashes the reader.

The goal line is **optional**: a reporter older than 0.3.0 sends neither `goal` nor `task`, and the
card then simply has no description line. `goalSource: "model"` is drawn as written;
`goalSource: "prompt"` is a rule-derived fallback and is prefixed with `≈`, so a reader can see
which descriptions a human-grade model produced and which are just the first clause of the prompt.

## SwarmSnapshot — a declared group

`ownerSessionKey`, `ownerName`, `label`, `count`, `models[]`, `status`
(`planned | running | done | failed | cancelled`), optional `members[]`, `createdAt`, `updatedAt`,
`endedAt`.

Each member is `{ name?, model?, status?, sessionKey?, sessionFile?, sessionId? }`. The first three
are the declaration; the identifiers point at that member's own agent snapshot. `src/swarm.ts`
resolves a member by `sessionKey` → `sessionFile` → `sessionId` → unique `name` (the owner's
children win) → unique `model`, claiming each session at most once. Unresolved members stay
visible as declarations:

```jsonc
"members": [
  { "name": "scraper", "sessionKey": "b21f..." },   // → live status, tools, ctx
  { "name": "pending-reviewer", "model": "glm-5.3" } // → "no live session"
]
```

Rendered as a tile under the owner's card (`status · N agents · age`, `models: …`, and a live
`1 busy · 2 idle` row when members resolve). A swarm whose owner is not visible is listed on the
Swarms page but not nested anywhere — it has no card to hang from. The Swarms page (`3`) is the
fleet-wide index grouped by owner; `↵` opens one swarm with a member table, `f` filters by status.

## EventRecord — the activity log

`{ v, ts, sessionKey, name, kind, text }` with `kind` ∈ `prompt | tool | status | model | error |
end | swarm`. The reader tails `events.1.jsonl` then `events.jsonl`, drops a torn trailing line, and
shows the newest first. Missing log = empty page, never an error.

## Reader behaviour that the contract allows

* **Staleness.** `updatedAt` older than `--ttl` (default 12 000 ms) ⇒ `NO SIGNAL`, drawn dimmed,
  never counted as busy.
* **Liveness.** Same-host `pid` gone ⇒ stale regardless of timestamp (SIGKILL leaves no marker).
  Other hosts are never probed.
* **Ended grace.** `endedAt` within 30 s ⇒ `CLOSED` card; older ⇒ dropped from the view.
* **Reaping.** Unless `--read-only`, the reader unlinks snapshot files whose session is provably
  dead (clean `ended` past the grace window, or a dead same-host pid) — the same rule the writer
  applies, so a crashed fleet does not accumulate forever.
* **Tolerance.** Unknown `v`, unknown keys, unparseable files, missing directories: ignored. A
  future protocol generation must not break an old reader, and vice versa.

## Versioning in one line

Additive optional fields are fine; renaming/removing/re-meaning a field or changing the caps and the
status vocabulary bumps `PROTOCOL_VERSION` in both repositories, and old readers then ignore the new
snapshots (`v` mismatch) instead of drawing nonsense.
