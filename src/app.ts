/**
 * The application: frame layout, page routing, key handling, and the refresh
 * loop.
 *
 * Rendering is a pure function of state (`renderFrame`), which is what makes the
 * dashboard testable without a terminal: `--once` and the unit tests both call it
 * directly with a fixed size and fleet.
 */
import type { Key } from "./keys.ts";
import { isQuit, isTextInput } from "./keys.ts";
import type { KeepAwake } from "./keepawake.ts";
import { layoutFooter } from "./layout.ts";
import { ChatBoard, type TakeoverOptions } from "./chat/board.ts";
import type { ExternalSession, ResumableSession, SessionHistory } from "./chat/sessions.ts";
import type { ModelCatalog, ModelChoice } from "./chat/models.ts";
import { EDITABLE_FIELDS, compactConfig, cycleField, loadConfig, sameConfig, saveConfig, type ChatHost, type ConfigValues, type LoadedConfig } from "./config.ts";
import { createPages, pageById, pageByShortcut, TAB_PAGES } from "./pages/index.ts";
import { fleetSummaryBits } from "./pages/agents.ts";
import type { Dashboard, Page, PageRender } from "./pages/types.ts";
import { PROTOCOL_VERSION } from "./protocol.ts";
import type { Screen } from "./screen.ts";
import type { DashboardStore, Fleet, Group, SortMode, SwarmView } from "./store.ts";
import { visibleSwarms, type SwarmFilter } from "./swarm.ts";
import { createTheme, type Theme } from "./theme.ts";
import { formatClock, padToWidth, truncateToWidth, visibleWidth } from "./text.ts";
import { VERSION } from "./version.ts";

export interface AppOptions {
	dir: string;
	store: DashboardStore;
	theme: Theme;
	screen?: Screen;
	sort?: SortMode;
	filter?: string;
	selection?: string;
	ttlMs: number;
	intervalMs: number;
	readOnly?: boolean;
	keepAwake?: KeepAwake;
	/** Settings as resolved by the CLI (file values + path + parse warnings). */
	config?: LoadedConfig;
	/** Colour is available in this terminal; the palette can still turn it off. */
	color?: boolean;
	/** Refresh timers, default 250 ms for animations and 1000 ms for ages. */
	tickMs?: number;
	/** Injectable clock for tests. */
	clock?: () => number;
	/** Chat tabs: enabled, how the host starts, and where new chats run. */
	chat?: {
		enabled: boolean;
		host: ChatHost;
		cwd?: string;
		model?: string;
		role?: string;
		/** Restart a live chat host on start (--restart-host). */
		restartHost?: boolean;
		/** Discover pi sessions running in other terminals (default: interactive only). */
		external?: boolean;
		discover?: (now: number) => ExternalSession[];
		modelChoices?: ModelChoice[];
		modelLister?: (configured: string | undefined) => Promise<ModelCatalog>;
		takeover?: TakeoverOptions;
		resumeLister?: (excludeFiles: string[]) => ResumableSession[];
		resumeHistory?: (file: string) => SessionHistory | undefined;
	};
}

export interface Frame {
	lines: string[];
	width: number;
	height: number;
}

const HEADER_ROWS = 3;
const FOOTER_ROWS = 2;
const SORT_ORDER: SortMode[] = ["spawn", "busy", "name"];

export class App implements Dashboard {
	readonly dir: string;
	theme: Theme;
	readonly ttlMs: number;
	readonly intervalMs: number;
	readonly readOnly: boolean;
	readonly chatBoard: ChatBoard;

	fleet: Fleet;
	tick = 0;
	width = 100;
	/** Height available to the page body. Set by the frame layout. */
	bodyHeight = 20;
	sort: SortMode;
	filter: string;
	paused = false;
	selection: string | undefined;
	/** Swarms page state: the status filter and the swarm under the cursor. */
	swarmFilter: SwarmFilter = "all";
	swarmKey: string | undefined;

	/** Selected swarm key, as read by pages. */
	get swarmSelection(): string | undefined {
		return this.selectedSwarm()?.snap.swarmKey;
	}

	/** Settings file in use, even when it does not exist yet. */
	readonly configPath: string;
	/** Parse/validation problems reported by the last load or save. */
	configWarnings: string[];
	/** Values as last read from (or written to) disk — the "saved" baseline. */
	configSaved: ConfigValues;
	/** Values as edited on the Settings page (what a save would write). */
	configDraft: ConfigValues;
	/** Cursor row on the Settings page, an index into EDITABLE_FIELDS. */
	configCursor = 0;

	/** Has the draft drifted from the saved baseline? */
	get configDirty(): boolean {
		return !sameConfig(compactConfig(this.configDraft), compactConfig(this.configSaved));
	}

	/** The chat input line owns the keyboard. */
	get chatInput(): boolean {
		return this.chatBoard.input;
	}

	/** Where the page body is scrolled to, in lines from the top. */
	get scrollTop(): number {
		return this.scroll;
	}

	/** Which page is on screen, for tests and for the doctor's diagnostics. */
	get currentPageId(): string {
		return this.pageId;
	}

	private readonly opts: AppOptions;
	private readonly colorBase: boolean;
	private readonly screen: Screen | undefined;
	private readonly pages: Page[];
	private readonly clock: () => number;
	private readonly keepAwakeCtl: KeepAwake | undefined;

	private pageId = "agents";
	private detailKey: string | undefined;
	private scroll = 0;
	private filterInput = false;
	/** Caret in the filter, in UTF-16 units. `undefined` means "at the end". */
	private filterCaret: number | undefined = undefined;
	private lastBodyLength = 0;
	private message: { text: string; kind: "info" | "warn" | "error"; at: number } | undefined;
	private timers: Array<ReturnType<typeof setInterval>> = [];
	private unsub: Array<() => void> = [];
	private resolveRun: (() => void) | undefined;
	private stopped = false;
	private dirty = true;
	/** A repaint is already scheduled for the end of this event-loop turn. */
	private flushQueued = false;

	constructor(opts: AppOptions) {
		this.opts = opts;
		this.dir = opts.dir;
		this.theme = opts.theme;
		this.ttlMs = opts.ttlMs;
		this.intervalMs = opts.intervalMs;
		this.readOnly = opts.readOnly ?? false;
		this.sort = opts.sort ?? "spawn";
		this.filter = opts.filter ?? "";
		this.selection = opts.selection;
		this.screen = opts.screen;
		this.clock = opts.clock ?? (() => Date.now());
		this.keepAwakeCtl = opts.keepAwake;
		this.pages = createPages();
		this.configPath = opts.config?.path ?? "";
		this.configWarnings = [...(opts.config?.warnings ?? [])];
		this.configSaved = compactConfig(opts.config?.values ?? {});
		this.configDraft = { ...this.configSaved };
		this.colorBase = opts.color ?? opts.theme.color;
		this.chatBoard = new ChatBoard({
			dir: opts.dir,
			cwd: opts.chat?.cwd ?? process.cwd(),
			model: opts.chat?.model,
			// Only an interactive run announces itself and can start the host;
			// --once and the tests stay read-only observers.
			manage: Boolean(opts.screen),
			autoHost: (opts.chat?.host ?? "auto") === "auto",
			restartHost: opts.chat?.restartHost,
			readOnly: this.readOnly,
			disabled: opts.chat?.enabled === false,
			role: opts.chat?.role,
			external: opts.chat?.external,
			discover: opts.chat?.discover,
			modelChoices: opts.chat?.modelChoices,
			modelLister: opts.chat?.modelLister,
			takeover: opts.chat?.takeover,
			resumeLister: opts.chat?.resumeLister,
			resumeHistory: opts.chat?.resumeHistory,
			version: VERSION,
		});
		this.fleet = opts.store.load(this.sort);
		this.ensureSelection();
	}

	// --- Dashboard interface ------------------------------------------------

	/** Current keep-awake state, as shown in the top bar. */
	get keepAwake() {
		return this.keepAwakeCtl?.status() ?? { active: false, method: "none" as const, detail: "not managed by this run" };
	}

	selectedGroup(): Group | undefined {
		const key = this.detailKey ?? this.selection;
		if (!key) return undefined;
		return this.fleet.groups.find((g) => g.key === key);
	}

	selectedSwarm(): SwarmView | undefined {
		const visible = visibleSwarms(this.fleet.swarms, this.swarmFilter);
		const key = this.swarmKey;
		return (key ? visible.find((s) => s.snap.swarmKey === key) : undefined) ?? visible[0];
	}

	selectSwarm(key: string | undefined): void {
		if (key === this.swarmKey) return;
		this.swarmKey = key;
		this.redraw();
	}

	setSwarmFilter(filter: SwarmFilter): void {
		if (filter === this.swarmFilter) return;
		this.swarmFilter = filter;
		this.ensureSelection();
		const shown = visibleSwarms(this.fleet.swarms, filter).length;
		this.notify(
			filter === "all"
				? `swarms: showing all ${shown}`
				: `swarms: ${filter} only (${shown} of ${this.fleet.swarms.length})`,
		);
		this.redraw();
	}

	openSwarmDetail(key: string): void {
		this.swarmKey = key;
		this.pageId = "swarm";
		this.scroll = 0;
		this.redraw();
	}

	openDetail(key: string): void {
		this.selection = key;
		this.detailKey = key;
		this.pageId = "detail";
		this.scroll = 0;
		this.redraw();
	}

	closeDetail(): void {
		this.detailKey = undefined;
		this.pageId = "agents";
		this.scroll = 0;
		this.redraw();
	}

	select(key: string | undefined): void {
		if (key === this.selection) return;
		this.selection = key;
		this.redraw();
	}

		setPage(id: string): void {
		const page = pageById(this.pages, id);
		if (!page) {
			this.notify(`no such page: ${id}`, "warn");
			return;
		}
		if (id !== this.pageId) this.chatBoard.endInput();
		this.pageId = id;
		if (id !== "detail") this.detailKey = undefined;
		this.scroll = 0;
		this.redraw();
	}

	setFilter(query: string): void {
		this.filter = query;
		this.scroll = 0;
		this.ensureSelection();
		this.redraw();
	}

	setSort(sort: SortMode): void {
		this.sort = sort;
		this.reload();
		this.notify(`sorted by ${sort === "spawn" ? "spawn order" : sort === "busy" ? "busiest first" : "name"}`);
	}

	// --- settings -----------------------------------------------------------

	/** The field under the Settings cursor. */
	configField(): (typeof EDITABLE_FIELDS)[number] {
		const index = Math.min(Math.max(0, this.configCursor), EDITABLE_FIELDS.length - 1);
		return EDITABLE_FIELDS[index]!;
	}

	selectConfigRow(index: number): void {
		const next = Math.min(Math.max(0, index), EDITABLE_FIELDS.length - 1);
		if (next === this.configCursor) return;
		this.configCursor = next;
		this.redraw();
	}

	/**
	 * Change the field under the cursor and apply it where that is possible
	 * without a restart. Fields marked `nextRun` (ttl, interval) are only
	 * persisted: the store was built with the old values at startup.
	 */
	changeConfig(delta: number): void {
		const field = this.configField();
		const next = cycleField(field, this.configDraft[field.key], delta);
		this.configDraft = { ...this.configDraft, [field.key]: next };
		this.applyConfig(field.key, next);
		this.redraw();
	}

	/** Remove one key so the default (or the environment) wins again. */
	clearConfigField(): void {
		const field = this.configField();
		const draft = { ...this.configDraft };
		delete draft[field.key];
		this.configDraft = draft;
		this.applyConfig(field.key, undefined);
		this.notify(`${field.label}: back to the default (not saved yet)`);
	}

	/** Write the draft to disk, atomically. */
	saveConfigDraft(): void {
		if (!this.configPath) {
			this.notify("no config path: pass --config <path>", "warn");
			return;
		}
		const values = compactConfig(this.configDraft);
		try {
			saveConfig(values, this.configPath);
			this.configSaved = values;
			this.configWarnings = [];
			this.notify(`settings saved to ${this.configPath}`);
		} catch (err: any) {
			this.notify(`could not save settings: ${err?.message ?? err}`, "error");
		}
	}

	/** Throw away edits and go back to what is on disk. */
	revertConfigDraft(): void {
		this.configDraft = { ...this.configSaved };
		this.applyAllConfig();
		this.notify("unsaved changes discarded");
	}

	/** Re-read the file from disk (picks up edits made in another window). */
	reloadConfigDraft(): void {
		const loaded = loadConfig(this.configPath);
		this.configWarnings = [...loaded.warnings];
		this.configSaved = compactConfig(loaded.values);
		this.configDraft = { ...this.configSaved };
		this.applyAllConfig();
		this.notify(loaded.ok ? `re-read ${this.configPath}` : `re-read with warnings: ${loaded.warnings[0] ?? "unknown"}`);
	}

	/** Apply the whole draft: sort and theme now, keep-awake best-effort. */
	private applyAllConfig(): void {
		this.sort = this.configDraft.sort ?? "spawn";
		this.reload();
		this.applyTheme();
		this.applyConfig("keepAwake", this.configDraft.keepAwake);
	}

	/** Apply one setting to the live app, when it can be applied without a restart. */
	private applyConfig(key: keyof ConfigValues, value: unknown): void {
		switch (key) {
			case "sort":
				// setSort's footer notification would fight the Settings page for
				// the status line, so apply the order quietly here.
				this.sort = (value as SortMode) ?? "spawn";
				this.reload();
				return;
			case "palette":
			case "color":
				this.applyTheme();
				return;
			case "keepAwake": {
				const wanted = value !== false;
				const controller = this.keepAwakeCtl;
				if (!controller) return;
				if (wanted && !controller.status().active) {
					void controller.start().then((status) => {
						this.notify(
							status.active ? `keep-awake on (${status.method})` : `keep-awake unavailable: ${status.detail}`,
							status.active ? "info" : "warn",
						);
					});
				} else if (!wanted) {
					controller.stop();
					this.notify("keep-awake released");
				}
				return;
			}
			default:
				return;
		}
	}

	/** Rebuild the theme from the draft (palette and colour can change live). */
	private applyTheme(): void {
		const palette = this.configDraft.palette ?? "default";
		const color = this.colorBase && this.configDraft.color !== false;
		this.theme = createTheme({ color, palette });
		this.screen?.invalidate();
		this.redraw();
	}

	setPaused(paused: boolean): void {
		this.paused = paused;
		this.notify(paused ? "updates paused (p to resume)" : "updates resumed", paused ? "warn" : "info");
	}

	notify(text: string, kind: "info" | "warn" | "error" = "info"): void {
		this.message = { text, kind, at: this.clock() };
		this.redraw();
	}

	quit(): void {
		if (this.stopped) return;
		this.stopped = true;
		this.chatBoard.stop();
		for (const t of this.timers) clearInterval(t);
		this.timers = [];
		for (const off of this.unsub) off();
		this.unsub = [];
		this.screen?.stop();
		this.keepAwakeCtl?.stop();
		this.resolveRun?.();
		this.resolveRun = undefined;
	}

	redraw(): void {
		this.dirty = true;
	}

	// --- lifecycle ----------------------------------------------------------

	/** Start the interactive loop; resolves when the user quits. */
	async run(): Promise<void> {
		const screen = this.screen;
		if (!screen) throw new Error("App.run() needs a Screen");
		screen.start();
		this.chatBoard.start();
		// The first frame already knows about terminal sessions, instead of
		// showing an empty grid until the first reload tick.
		this.fleet = this.opts.store.load(
			this.sort,
			this.chatBoard.agentSnapshots(),
			(snap) => this.chatBoard.labelForAgent(snap),
		);
		this.ensureSelection();

		const size = screen.size();
		this.width = size.cols;
		this.render(size.cols, size.rows);

		this.unsub.push(screen.onKey((key) => this.handleKey(key)));
		this.unsub.push(
			screen.onResizeEvent(() => {
				const next = screen.size();
				this.invalidate(next.cols, next.rows);
			}),
		);
		this.unsub.push(
			this.opts.store.watch(() => {
				if (!this.paused) this.reload();
			}),
		);

		const tickMs = this.opts.tickMs ?? 250;
		this.timers.push(
			setInterval(() => {
				this.tick += 1;
				// relative ages change every second even when nothing else happens
				if (this.tick % 4 === 0) this.dirty = true;
				const busy = this.fleet.agents.some(
					(a) => a.snap.status === "tool" || a.snap.status === "thinking" || a.snap.status === "streaming",
				);
				if (this.pageId === "chat") this.tickChat();
				// Busy badges and dots animate even when no line arrives, so repaint
				// while any chat is working, not only the selected one.
				const chatBusy =
					this.pageId === "chat" &&
					this.chatBoard.views.some((view) => this.chatBoard.effectiveStatus(view) === "busy");
				if (busy || chatBusy || this.dirty) this.flush();
			}, tickMs),
		);
		this.timers.push(
			setInterval(() => {
				if (!this.paused) this.reload();
				else this.flush();
			}, Math.max(1000, this.opts.intervalMs)),
		);

		const onSignal = (): void => this.quit();
		process.once("SIGINT", onSignal);
		process.once("SIGTERM", onSignal);
		this.unsub.push(() => {
			process.removeListener("SIGINT", onSignal);
			process.removeListener("SIGTERM", onSignal);
		});

		return new Promise<void>((resolve) => {
			this.resolveRun = resolve;
		});
	}

	private flush(): void {		if (this.stopped || !this.screen) return;
		this.dirty = false;
		const size = this.screen.size();
		const frame = this.renderFrame(size.cols, size.rows);
		this.screen.render(frame.lines);
	}

	private invalidate(width: number, height: number): void {
		this.width = width;
		this.screen?.invalidate();
		this.render(width, height);
	}

	private render(width: number, height: number): void {
		this.dirty = false;
		const frame = this.renderFrame(width, height);
		this.screen?.render(frame.lines);
	}

	/** Reload snapshots from disk and re-render if the fleet changed. */
	reload(): void {
		const before = this.fingerprint();
		if (this.opts.chat?.enabled !== false) this.chatBoard.refresh();
		const external = this.opts.chat?.enabled !== false ? this.chatBoard.agentSnapshots() : [];
		this.fleet = this.opts.store.load(
			this.sort,
			external,
			this.opts.chat?.enabled !== false ? (snap) => this.chatBoard.labelForAgent(snap) : undefined,
		);
		this.ensureSelection();
		if (this.fingerprint() !== before || this.dirty) this.flush();
	}

	/**
	 * Chat is the one page that changes without a filesystem event we subscribed
	 * to (the transcript is appended, not replaced), so it polls itself. The
	 * fingerprint keeps an idle page from repainting four times a second.
	 */
	private tickChat(): void {
		const before = this.chatFingerprint();
		this.chatBoard.refresh();
		this.chatBoard.beat();
		this.chatBoard.maybeCheckHost();
		if (this.chatFingerprint() !== before) this.dirty = true;
	}

	private chatFingerprint(): string {
		const board = this.chatBoard;
		const view = board.selected();
		const records = view ? view.tail.records.length : 0;
		return [
			board.selection ?? "",
			board.views.length,
			board.externalCount,
			board.views.map((v) => (v.external ? v.meta.status : "")).join(""),
			board.clients.length,
			board.host?.pid ?? 0,
			view?.meta.seq ?? 0,
			view?.tail.offset ?? 0,
			view?.meta.status ?? "",
			view?.meta.live?.text.length ?? 0,
			view?.meta.live?.at ?? "",
			view?.meta.liveThinking?.text.length ?? 0,
			view?.meta.liveThinking?.at ?? "",
			view?.meta.pending ? `${view.meta.pending.steering.join("\u0001")}:${view.meta.pending.followUp.join("\u0001")}` : "",
			Object.entries(view?.meta.extensionStatuses ?? {})
				.map(([key, text]) => `${key}=${text}`)
				.join("|"),
			// A non-selected tab changing status or gaining a record is still a
			// reason to repaint: otherwise its orange badge can lag by a tick.
			board.views
				.map(
					(entry) =>
						`${entry.meta.id}:${entry.meta.status}:${entry.tail.offset}:${entry.tail.records.length}:${entry.meta.live?.at ?? ""}:${entry.meta.liveThinking?.at ?? ""}:${entry.meta.pending?.steering.length ?? 0}:${entry.meta.pending?.followUp.length ?? 0}`,
				)
				.join(","),
			records,
			board.draft.length,
			board.input ? 1 : 0,
			board.follow ? 1 : 0,
			board.composing ? 1 : 0,
			board.takeover ? `${board.takeover.stage}:${board.takeover.error ?? ""}` : "",
			board.resume ? `${board.resume.choices.length}:${board.resume.cursor}` : "",
			board.pluginsPicker
				? `${board.pluginsPicker.cursor}:${board.views
						.map((entry) => `${entry.meta.extensions?.length ?? 0}:${(entry.meta.extensions ?? []).map((ext) => ext.name).join(",")}`)
						.join(";")}`
				: "",
		].join(":");
	}

	private fingerprint(): string {
		return this.fleet.groups
			.map((g) => `${g.key}:${g.root.snap.seq}:${g.children.length}:${g.swarms.length}`)
			.join(",");
	}

	private ensureSelection(): void {
		if (this.detailKey && !this.fleet.groups.some((g) => g.key === this.detailKey)) {
			this.detailKey = undefined;
			if (this.pageId === "detail") this.pageId = "agents";
		}
		const visible = this.fleet.groups;
		if (!this.selection || !visible.some((g) => g.key === this.selection)) {
			const first = visible.find((g) => g.root.snap.status !== "ended") ?? visible[0];
			this.selection = first?.key;
		}

		// A vanished swarm must not leave the cursor (or the detail page) orphaned.
		const swarms = visibleSwarms(this.fleet.swarms, this.swarmFilter);
		const stillThere = this.swarmKey ? swarms.some((s) => s.snap.swarmKey === this.swarmKey) : false;
		if (!stillThere) {
			this.swarmKey = swarms[0]?.snap.swarmKey;
			if (this.pageId === "swarm" && swarms.length === 0) this.pageId = "swarms";
		}
	}

	// --- keys ---------------------------------------------------------------

	handleKey(key: Key): void {
		this.handleKeyNow(key);
		// Repaint before returning to the event loop. The 250 ms tick is fine for
		// polls and animations, but waiting for it made typed characters (and
		// filter input, label edits, selection moves) appear up to a quarter
		// second late. Coalescing via a microtask keeps a paste of many keys to
		// one repaint while single keystrokes feel immediate.
		this.requestFlush();
	}

	/** Queue one repaint for after the current input chunk; cheap and idempotent. */
	private requestFlush(): void {
		if (!this.screen || this.stopped || this.flushQueued) return;
		this.flushQueued = true;
		queueMicrotask(() => {
			this.flushQueued = false;
			if (this.stopped) return;
			this.flush();
		});
	}

	private handleKeyNow(key: Key): void {
		if (this.filterInput) {
			this.handleFilterKey(key);
			return;
		}

		const page = this.activePage();

		// The chat input line takes everything except a quit key, which has to keep
		// working while the user is mid-sentence.
		if (this.chatBoard.input) {
			if (page.handleInputKey?.(key, this)) return;
			this.chatBoard.endInput();
		}

		if (page.handleKey?.(key, this)) return;
		if (isQuit(key)) {
			this.quit();
			return;
		}

		const ch = key.name === "char" && !key.ctrl && !key.alt ? key.ch : undefined;

		if (key.name === "char" && key.ctrl && key.ch === "l") {
			this.screen?.invalidate();
			this.dirty = true;
			return;
		}

		switch (key.name) {
			case "tab": {
				const tabs = TAB_PAGES;
				const index = tabs.findIndex((p) => p.id === this.pageId);
				const delta = key.shift ? -1 : 1;
				const next = tabs[(index + delta + tabs.length) % tabs.length] ?? tabs[0];
				if (next) this.setPage(next.id);
				return;
			}
			case "up":
			case "down":
				this.scrollBy(key.name === "up" ? -1 : 1);
				return;
			case "pgup":
				this.scrollBy(-Math.max(1, this.bodyHeight - 1));
				return;
			case "pgdn":
				this.scrollBy(Math.max(1, this.bodyHeight - 1));
				return;
			case "esc":
				if (this.filter) {
					this.setFilter("");
					this.notify("filter cleared");
				} else if (this.pageId !== "agents") {
					this.setPage("agents");
				}
				return;
			default:
				break;
		}

		if (!ch) return;

		if (ch === "?") {
			this.setPage("help");
			return;
		}
		if (ch >= "1" && ch <= "9") {
			const target = pageByShortcut(this.pages, ch);
			if (target) this.setPage(target.id);
			return;
		}
		switch (ch) {
			case "/":
				this.filterInput = true;
				this.filter = "";
				this.filterCaret = undefined;
				this.notify("type to filter · enter to apply · esc to cancel", "info");
				return;
			case "s": {
				const index = SORT_ORDER.indexOf(this.sort);
				this.setSort(SORT_ORDER[(index + 1) % SORT_ORDER.length] ?? "spawn");
				return;
			}
			case "p":
				this.setPaused(!this.paused);
				return;
			case "r":
				this.reload();
				this.notify("reloaded from disk");
				return;
			case "e":
				this.setPage("events");
				return;
			case "c":
				this.setPage("chat");
				return;
			case "K":
				void this.toggleKeepAwake();
				return;
			case "g":
				this.scroll = 0;
				this.redraw();
				return;
			case "G":
				this.scroll = Number.MAX_SAFE_INTEGER;
				this.redraw();
				return;
			case "enter": {
				const group = this.selectedGroup();
				if (group) this.openDetail(group.key);
				return;
			}
			default:
				break;
		}
	}

	private handleFilterKey(key: Key): void {
		if (key.name === "enter") {
			this.filterInput = false;
			this.notify(this.filter ? `filter “${this.filter}”` : "filter cleared");
			return;
		}
		if (key.name === "esc") {
			this.filterInput = false;
			this.filter = "";
			this.filterCaret = undefined;
			this.ensureSelection();
			this.notify("filter cancelled", "warn");
			return;
		}

		// The filter is one line, so the caret moves inside the query instead of
		// forcing the user to delete back to the character they want to change.
		const pos = this.filterCaret === undefined ? this.filter.length : Math.max(0, Math.min(this.filterCaret, this.filter.length));
		const replace = (next: string, caret: number): void => {
			this.filterCaret = Math.max(0, Math.min(caret, next.length));
			this.setFilter(next);
		};
		switch (key.name) {
			case "left":
				this.filterCaret = Math.max(0, pos - 1);
				return;
			case "right":
				this.filterCaret = Math.min(this.filter.length, pos + 1);
				return;
			case "home":
			case "pgup":
				this.filterCaret = 0;
				return;
			case "end":
			case "pgdn":
				this.filterCaret = this.filter.length;
				return;
			case "up":
			case "down":
				return;
			case "backspace":
				if (pos > 0) replace(this.filter.slice(0, pos - 1) + this.filter.slice(pos), pos - 1);
				return;
			case "delete":
				if (pos < this.filter.length) replace(this.filter.slice(0, pos) + this.filter.slice(pos + 1), pos);
				return;
			default:
				break;
		}
		if (key.ctrl && key.ch === "a") {
			this.filterCaret = 0;
			return;
		}
		if (key.ctrl && key.ch === "e") {
			this.filterCaret = this.filter.length;
			return;
		}
		if (key.ctrl && key.ch === "u") {
			replace("", 0);
			return;
		}
		if (key.ctrl && key.ch === "w") {
			const before = this.filter.slice(0, pos).replace(/\s*\S+\s*$/, "");
			replace(before + this.filter.slice(pos), before.length);
			return;
		}
		const text = isTextInput(key);
		if (text) replace(this.filter.slice(0, pos) + text + this.filter.slice(pos), pos + text.length);
	}

	scrollBy(delta: number): void {
		this.scroll = Math.max(0, this.scroll + delta);
		this.redraw();
		this.requestFlush();
	}

	private async toggleKeepAwake(): Promise<void> {
		const controller = this.keepAwakeCtl;
		if (!controller) {
			this.notify("keep-awake is not managed by this run", "warn");
			return;
		}
		const status = controller.status();
		if (status.active) {
			controller.stop();
			this.notify("keep-awake released — the screen may now sleep", "warn");
		} else {
			const next = await controller.start();
			this.notify(
				next.active ? `keep-awake on (${next.method})` : `keep-awake unavailable: ${next.detail}`,
				next.active ? "info" : "error",
			);
		}
	}

	private activePage(): Page {
		return pageById(this.pages, this.pageId) ?? this.pages[0]!;
	}

	// --- rendering ----------------------------------------------------------

	/** Render a full frame at the given size. Pure: no terminal access. */
	renderFrame(width: number, height: number): Frame {
		// The rightmost column belongs to the scrollbar, always: laying the body out
		// to the full width and then overwriting its last column eats the right
		// border of the right-hand card, so a scrolled fleet looks like a broken box.
		// One column of gutter costs nothing and stops the content from reflowing
		// the moment a page becomes scrollable.
		const frameWidth = Math.max(20, width);
		this.width = Math.max(20, frameWidth - 1);
		const page = this.activePage();
		const estimate = Math.max(4, height - HEADER_ROWS - FOOTER_ROWS - 1);
		this.bodyHeight = estimate;

		let render: PageRender;
		try {
			render = page.render(this);
		} catch (err) {
			const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
			render = {
				lines: ["", this.theme.style("err", `  page “${page.id}” failed to render`), this.theme.style("dim", `  ${text}`)],
			};
		}

		const pinned = render.header ?? [];
		const pinnedFooter = render.footer ?? [];
		const bodyHeight = Math.max(
			3,
			height - HEADER_ROWS - FOOTER_ROWS - pinned.length - pinnedFooter.length,
		);
		this.bodyHeight = bodyHeight;

		const total = render.lines.length;
		const maxScroll = Math.max(0, total - bodyHeight);
		if (render.focus !== undefined) {
			if (render.focus < this.scroll) this.scroll = render.focus;
			else if (render.focus >= this.scroll + bodyHeight) this.scroll = render.focus - bodyHeight + 1;
		}
		this.scroll = Math.max(0, Math.min(maxScroll, this.scroll));

		const visible: string[] = [];
		for (let i = 0; i < bodyHeight; i++) visible.push(render.lines[this.scroll + i] ?? "");
		const withBar = this.addScrollbar(visible, this.scroll, total, bodyHeight, this.width);

		const lines: string[] = [];
		lines.push(...this.frameHeader(frameWidth, render.subtitle));
		lines.push(...pinned);
		lines.push(...withBar);
		lines.push(...pinnedFooter);
		lines.push(...this.frameFooter(frameWidth));

		while (lines.length < height) lines.push("");
		return { lines: lines.slice(0, height), width: frameWidth, height };
	}

	private frameHeader(width: number, subtitle?: string): string[] {
		const t = this.theme;
		const now = new Date(this.clock());
		const title = `${t.style("title", "◆ pi dashboard")} ${t.style("dim", `v${VERSION}`)}`;
		// Fit the right-hand side to whatever the title leaves, dropping whole
		// fragments (clock first, then "updated …") rather than truncating the app
		// name to "◆ pi …" on an 80-column terminal.
		const right = t.style("muted", this.fitRight(` ${title}`, [...fleetSummaryBits(this), formatClock(now)], width));
		const line0 = layoutFooter(` ${title}`, right, width);

		const tabs = TAB_PAGES.map((p) => {
			const label = `${p.shortcut ?? "·"} ${p.title}`;
			return p.id === this.pageId ? t.style("selected", ` ${label} `) : t.style("dim", ` ${label} `);
		}).join(t.style("dim", "│"));

		const rightBits: string[] = [];
		if (this.filterInput) {
			const at = this.filterCaret === undefined ? this.filter.length : Math.max(0, Math.min(this.filterCaret, this.filter.length));
			rightBits.push(t.style("warn", `filter: ${this.filter.slice(0, at)}▏${this.filter.slice(at)}`));
		} else if (this.filter) rightBits.push(t.style("muted", `filter: ${this.filter}`));
		rightBits.push(t.style("dim", `sort ${this.sort}`));
		if (this.paused) rightBits.push(t.style("badgeStale", " PAUSED "));
		const awake = this.keepAwake;
		rightBits.push(awake.active ? t.style("ok", "☀ awake") : t.style("dim", "☾ sleep ok"));
		const line1 = layoutFooter(` ${tabs}`, rightBits.join(" "), width);

		const label = subtitle ?? this.activePage().title.toLowerCase();
		const rule = `─ ${label} `;
		const line2 = t.style("box", `${rule}${"─".repeat(Math.max(0, width - rule.length))}`);

		return [line0, line1, truncateToWidth(line2, width, "")];
	}

	/**
	 * Right-align `bits` beside `left`, dropping trailing fragments until it fits.
	 * The left side (the app title) is never sacrificed to the clock.
	 */
	private fitRight(left: string, bits: string[], width: number): string {
		const list = bits.filter((b) => b.length > 0);
		const room = (): number => Math.max(0, width - visibleWidth(left) - 2);
		while (list.length > 0 && visibleWidth(list.join(" · ")) > room()) list.pop();
		return truncateToWidth(list.join(" · "), room(), "…");
	}

	private frameFooter(width: number): string[] {
		const t = this.theme;
		const page = this.activePage();
		const pairs: Array<[string, string]> =
			page.footer ?? [
				["q", "quit"],
				["?", "help"],
				["1-5", "pages"],
				["↑↓←→", "move"],
				["↵", "detail"],
				["/", "filter"],
				["s", "sort"],
				["p", "pause"],
				["r", "reload"],
			];
		const hints = pairs
			.map(([k, v]) => `${t.style("accent", k)} ${t.style("dim", v)}`)
			.join(t.style("dim", " · "));

		const status = this.statusLine(width);
		return [padToWidth(` ${hints}`, width), status];
	}

	private statusLine(width: number): string {
		const t = this.theme;
		const message = this.message;
		if (message && this.clock() - message.at < 6000) {
			const style = message.kind === "error" ? "err" : message.kind === "warn" ? "warn" : "ok";
			return padToWidth(` ${t.style(style, message.text)}`, width);
		}

		const bits: string[] = [t.style("dim", this.dir)];
		bits.push(t.style("dim", `protocol v${PROTOCOL_VERSION}`));
		bits.push(t.style("dim", this.readOnly ? "read-only" : "reaping dead snapshots"));
		if (this.paused) bits.push(t.style("warn", "paused"));
		if (this.fleet.staleCount > 0) bits.push(t.style("warn", `${this.fleet.staleCount} no-signal`));
		const scrollable = this.lastBodyLength > this.bodyHeight;
		if (scrollable) {
			bits.push(t.style("dim", `${Math.min(this.lastBodyLength, this.scroll + this.bodyHeight)}/${this.lastBodyLength}`));
		}
		return padToWidth(` ${bits.join(t.style("dim", " · "))}`, width);
	}

	private addScrollbar(lines: string[], scroll: number, total: number, height: number, width: number): string[] {
		this.lastBodyLength = total;
		if (total <= height) return lines;
		const thumb = Math.max(1, Math.round((height * height) / total));
		const span = Math.max(1, total - height);
		const top = Math.round((scroll / span) * (height - thumb));
			return lines.map((line, i) => {
			const inThumb = i >= top && i < top + thumb;
			const glyph = this.theme.style(inThumb ? "accent" : "box", inThumb ? "█" : "│");
			// `width` is the content width: the glyph goes in the gutter beside it.
			return padToWidth(line, width) + glyph;
		});
	}
}
