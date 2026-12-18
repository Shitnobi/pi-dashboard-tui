/**
 * Help page — keys, concepts, and where to extend.
 *
 * This page is also the map for whoever picks the project up next: it lists the
 * page registry, the wire protocol version, and the documented seams for adding
 * pages, menus and commands.
 */
import { PROTOCOL_VERSION } from "../protocol.ts";
import { VERSION } from "../version.ts";
import type { Dashboard, Page, PageRender } from "./types.ts";

const KEYS: Array<[string, string]> = [
	["q / ctrl-c", "quit the dashboard (the reporter keeps running)"],
	["? / F1", "this help page"],
	["1 – 5", "jump to Agents, Activity, Swarms, Settings, Help"],
	["c", "the chat page: real pi conversations, one tab each"],
	["on Chat", "←→ or [ ] tabs · ↵ type/send · esc cancel · n new · p plugins · a abort · x close · f follow"],
	["tab / shift-tab", "cycle pages"],
	["↑ ↓ ← →", "move between tiles; on list pages, scroll"],
	["enter", "open the selected agent"],
	["esc", "back to the grid / clear the filter"],
	["/", "filter agents by name, model, provider, summary or cwd"],
	["s", "cycle sort: spawn order → busiest first → name"],
	["p", "pause / resume live updates (freezes the view)"],
	["r", "force a reload from disk"],
	["g / G", "jump to the top / bottom"],
	["pgup / pgdn", "page through a long list"],
	["K", "toggle the keep-awake inhibitor"],
	["ctrl-l", "redraw the screen"],
	["on Settings", "↑↓ row · ←→ change · ↵ cycle · ⌫ unset"],
	["w / x / R", "save settings / revert edits / re-read the file (Settings only)"],
	["--doctor", "probe the state dir, config and reporter, then exit (CLI)"],
];

export const helpPage: Page = {
	id: "help",
	title: "Help",
	tab: true,
	shortcut: "5",
	hint: "keys & docs",
	help: [{ keys: "1", description: "back to the tile grid" }],
	render(app: Dashboard): PageRender {
		const t = app.theme;
		const lines: string[] = ["", t.style("header", "  Keys")];
		const keyWidth = Math.min(18, Math.max(...KEYS.map(([k]) => k.length)) + 2);
		for (const [keys, description] of KEYS) {
			lines.push(`  ${t.style("accent", keys.padEnd(keyWidth))}${t.style("muted", description)}`);
		}

		lines.push(
			"",
			t.style("header", "  Reading the tiles"),
			t.style("muted", "  Each card is one pi session: provider · model on the second line, counters on the third,"),
			t.style("muted", "  then a one-line goal (what the thread is for, ≈ when it was derived by rule rather"),
			t.style("muted", "  than written by a model), a ~240-character summary of what it is doing now, and a"),
			t.style("muted", "  footer with its latest action and heartbeat age."),
			"",
			`  ${t.style("badgeBusy", " BUSY ")}   working: thinking, streaming, or running a tool`,
			`  ${t.style("badgeIdle", " IDLE ")}   process alive and connected, but nothing in flight`,
			`  ${t.style("badgeWait", " WAITING ")} waiting for a human or an external event`,
			`  ${t.style("badgeErr", " ERROR ")}  last turn failed — see the detail page for the message`,
			`  ${t.style("badgeStale", " NO SIGNAL ")} no heartbeat within the TTL: frozen or killed without a clean exit`,
			`  ${t.style("badgeEnd", " CLOSED ")}  shut down cleanly; lingers for the grace window, then disappears`,
			"",
			t.style("muted", "  A tile with sub-agents grows a “sub-agents” block underneath listing how many there are"),
			t.style("muted", "  and which models they use. Declared swarms get their own tile below that."),
			"",
			t.style("header", "  Chat tabs"),
			t.style("muted", "  The chat page holds real pi sessions, not snapshots. A small daemon (pi-dashboardd) owns"),
			t.style("muted", "  the pi processes and writes every conversation to disk, so a second dashboard — on this"),
			t.style("muted", "  screen or in a tmux pane reached over ssh — sees and drives the same tabs. Closing the"),
			t.style("muted", "  dashboard does not end a conversation; --read-only can watch without typing."),
			t.style("muted", "  Format and rules: docs/CHAT.md"),
			"",
			t.style("header", "  This build"),
			`  ${t.style("label", "version".padEnd(18))}${VERSION}`,
			`  ${t.style("label", "protocol".padEnd(18))}v${PROTOCOL_VERSION} (JSON snapshots written by the pi-dashboard extension)`,
			`  ${t.style("label", "state dir".padEnd(18))}${app.dir}`,
			`  ${t.style("label", "settings".padEnd(18))}${app.configPath || t.style("dim", "(none)")}`,
			"",
			t.style("header", "  Extending"),
			t.style("muted", "  Pages:    add src/pages/<name>.ts and register it in src/pages/index.ts"),
			t.style("muted", "  Menus:    the tab bar is built from the page registry (tab: true, shortcut: \"n\")"),
			t.style("muted", "  Settings: add a field to EDITABLE_FIELDS in src/config.ts"),
			t.style("muted", "  Doctor:   add a check in src/doctor.ts (one verdict, one line)"),
			t.style("muted", "  Keys:     handleKey() on a page wins before the global map"),
			t.style("muted", "  See docs/EXTENDING.md for a worked example."),
		);

		return { lines };
	},
};
