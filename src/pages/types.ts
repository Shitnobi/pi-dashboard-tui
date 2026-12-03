/**
 * Page contract.
 *
 * A page is a pure-ish renderer: given the current fleet, theme and geometry it
 * returns lines. Navigation (scrolling, selection, the frame around the body) is
 * owned by the App, so adding a page never means re-implementing a viewport.
 *
 * To add a page: create `src/pages/<name>.ts` exporting a `Page`, then register
 * it in `src/pages/index.ts`. See docs/EXTENDING.md.
 */
import type { Key } from "../keys.ts";
import type { KeepAwakeStatus } from "../keepawake.ts";
import type { ChatBoard } from "../chat/board.ts";
import type { ConfigField, ConfigValues } from "../config.ts";
import type { Fleet, Group, SortMode, SwarmView } from "../store.ts";
import type { SwarmFilter } from "../swarm.ts";
import type { Theme } from "../theme.ts";

/** What a page may ask the App to do. Implemented by App. */
export interface Dashboard {
	readonly dir: string;
	readonly theme: Theme;
	readonly fleet: Fleet;
	readonly tick: number;
	readonly width: number;
	/** Height available to the page body (frame already subtracted). */
	readonly bodyHeight: number;
	readonly selection: string | undefined;
	readonly filter: string;
	readonly sort: SortMode;
	readonly keepAwake: KeepAwakeStatus;
	readonly paused: boolean;
	readonly ttlMs: number;
	readonly intervalMs: number;
	readonly readOnly: boolean;
	/** Status filter applied on the Swarms page. */
	readonly swarmFilter: SwarmFilter;
	/** Settings file in use. */
	readonly configPath: string;
	/** Problems from the last config load/save. */
	readonly configWarnings: readonly string[];
	/** Values on disk (the baseline for "unsaved changes"). */
	readonly configSaved: ConfigValues;
	/** Values as edited on the Settings page. */
	readonly configDraft: ConfigValues;
	readonly configDirty: boolean;
	readonly configCursor: number;
	/** Chats: tabs, transcript, input line. */
	readonly chatBoard: ChatBoard;
	/** The chat input line has the keyboard (text keys go to the page). */
	readonly chatInput: boolean;
	/** Where the page body is scrolled to, in lines from the top. */
	readonly scrollTop: number;
	/** Move the page body viewport (negative = up). */
	scrollBy(delta: number): void;
	/** The field under the Settings cursor. */
	configField(): ConfigField;
	selectConfigRow(index: number): void;
	/** Cycle the current field (+1/-1) and apply it where possible. */
	changeConfig(delta: number): void;
	/** Drop the current key so the default wins again. */
	clearConfigField(): void;
	saveConfigDraft(): void;
	revertConfigDraft(): void;
	reloadConfigDraft(): void;
	/** Selected swarm (swarmKey), shared by the Swarms page and its detail page. */
	readonly swarmSelection: string | undefined;
	/** Currently selected group, if any. */
	selectedGroup(): Group | undefined;
	/** Swarm under the cursor, honouring the status filter. */
	selectedSwarm(): SwarmView | undefined;
	selectSwarm(key: string | undefined): void;
	setSwarmFilter(filter: SwarmFilter): void;
	/** Open the hidden swarm detail page for `key`. */
	openSwarmDetail(key: string): void;
	openDetail(key: string): void;
	closeDetail(): void;
	select(key: string | undefined): void;
	setPage(id: string): void;
	setFilter(q: string): void;
	setSort(sort: SortMode): void;
	setPaused(paused: boolean): void;
	/** Show a one-line status message in the footer. */
	notify(message: string, kind?: "info" | "warn" | "error"): void;
	quit(): void;
	redraw(): void;
}

export interface PageRender {
	/** Scrollable body lines. */
	lines: string[];
	/** Line index that must stay visible (selection in a list/grid). */
	focus?: number;
	/** Lines pinned above the scroll area (column headers, summaries). */
	header?: string[];
	/** Lines pinned below the scroll area (an input line, a legend). */
	footer?: string[];
	/** Breadcrumb shown in the top bar in place of the page title, e.g. "detail · orchestrator". */
	subtitle?: string;
}

export interface HelpEntry {
	keys: string;
	description: string;
}

export interface Page {
	id: string;
	title: string;
	/** Show in the tab bar. */
	tab: boolean;
	/** Number key that jumps here (only when `tab`). */
	shortcut?: string;
	/** One-key hint. */
	hint?: string;
	/** Footer key hints for this page; falls back to the global set. */
	footer?: Array<[string, string]>;
	help?: HelpEntry[];
	render(app: Dashboard): PageRender;
	/** Return true if the key was consumed. */
	handleKey?(key: Key, app: Dashboard): boolean;
	/** Text entry: called instead of handleKey while this page owns the input line. */
	handleInputKey?(key: Key, app: Dashboard): boolean;
}
