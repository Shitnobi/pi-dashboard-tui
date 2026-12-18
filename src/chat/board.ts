/**
 * The dashboard's view of the chats: which tabs exist, which one is selected,
 * what is in the input line, and how to act on any of it.
 *
 * Kept out of the page so the page stays a renderer and so the App can drive
 * chats from key bindings that are not page-specific (`c` to switch pages).
 */
import fs from "node:fs";
import os from "node:os";
import { type Attachment, attachClient, abortChat, closeChat, ensureHost, openChat, reopenChat, restartHost, sendPrompt, setChatModel, setChatThinking } from "./client.ts";
import { ChatReader, type ChatView } from "./read.ts";
import {
	CHAT_FORMAT_VERSION,
	type ChatMeta,
	type ChatRecord,
	type ClientPresence,
	type PromptBehavior,
	LABEL_MAX,
	readChatLabels,
	readHiddenChats,
	writeChatLabel,
	writeHiddenChat,
	type HostPresence,
	hostIsLive,
	processAlive,
	readClients,
	streamPath,
} from "./protocol.ts";
import { readAgentSnapshots, type AgentSnapshot } from "../protocol.ts";
import { type ModelCatalog, type ModelChoice, fallbackChoices, listModels } from "./models.ts";
import { externalAgentSnapshots } from "./agents.ts";
import {
	isQwen4Model,
	qwen4ThinkingFromStatus,
	QWEN4_THINKING_CHOICES,
	QWEN4_THINK_STATUS_KEY,
	type Qwen4ThinkingChoice,
	type Qwen4ThinkingSetting,
} from "./thinking.ts";
import {
	type ExternalSession,
	ExternalSessionWatcher,
	type ResumableSession,
	type SessionHistory,
	type StopResult,
	listResumableSessions,
	processMatches,
	readSessionHistory,
	terminatePi,
} from "./sessions.ts";

export type ChatNoticeKind = "info" | "warn" | "error";

/** A terminal session being taken over: stop its pi, then resume its file here. */
export interface TakeoverState {
	target: {
		id: string;
		name: string;
		pid: number;
		startedMs?: number;
		tty?: string;
		sessionFile: string;
		cwd: string;
		provider?: string;
		model?: string;
	};
	stage: "confirm" | "stopping" | "error";
	/** History captured before the stop, used if the file cannot be re-read. */
	history?: SessionHistory;
	signaledAt?: number;
	error?: string;
}

/** Injectable process/session operations, so takeover is testable without signals. */
export interface TakeoverOptions {
	alive?: (pid: number, startedMs?: number) => boolean;
	signal?: (pid: number, startedMs?: number) => StopResult;
	history?: (file: string) => SessionHistory | undefined;
	/** How long to wait for pi to exit after SIGTERM. */
	timeoutMs?: number;
}

/** One open model chooser. Rendering lives in the page; the cursor lives here. */
export interface ModelPicker {
	/** "new" picks the model for a chat that does not exist yet; "switch" changes the selected one. */
	mode: "new" | "switch";
	/** The chat whose live session a "switch" picker will change. */
	chatId?: string;
	choices: ModelChoice[];
	cursor: number;
	loading: boolean;
	error?: string;
}

/** The Qwen4 level chooser opened by `T` for one dashboard chat. */
export interface ThinkingPicker {
	chatId: string;
	choices: Qwen4ThinkingChoice[];
	cursor: number;
}

/** The plugin inspector opened by `p`: browse open chats and their extensions. */
export interface PluginsPicker {
	cursor: number;
}

export interface ChatBoardOptions {
	dir: string;
	/** Working directory new chats start in. */
	cwd?: string;
	/** "provider/model" as one string, as humans type it. */
	model?: string;
	/** Chat is turned off in settings: the page explains instead of accepting keys. */
	disabled?: boolean;
	/** Announce this instance and start the host: false in tests and --once. */
	manage?: boolean;
	readOnly?: boolean;
	instanceId?: string;
	role?: string;
	version?: string;
	/** Spawn the host when it is not running. */
	autoHost?: boolean;
	/** Restart a live host on start (--restart-host), rather than reusing it. */
	restartHost?: boolean;
	/**
	 * Discover pi sessions running outside the chat host (their own terminal).
	 * On by default for an interactive dashboard; off for `--once` and tests,
	 * where reaching into the machine's process table would be surprising.
	 */
	external?: boolean;
	/** Injected discovery, for tests. Defaults to the /proc + session-file watcher. */
	discover?: (now: number) => ExternalSession[];
	/** A known model catalogue; otherwise loaded with `pi --list-models` on start. */
	modelChoices?: ModelChoice[];
	/** Injected catalogue loader, for tests. */
	modelLister?: (configured: string | undefined) => Promise<ModelCatalog>;
	/** Process/session operations used by takeover. */
	takeover?: TakeoverOptions;
	/** Injected old-session catalogue, for tests. */
	resumeLister?: (excludeFiles: string[]) => ResumableSession[];
	/** Injected old-session reader, for tests. */
	resumeHistory?: (file: string) => SessionHistory | undefined;
}

/** The old-session picker opened by `R`. */
export interface ResumePicker {
	choices: ResumableSession[];
	cursor: number;
}

export class ChatBoard {
	readonly dir: string;
	readonly cwd: string;
	readonly model: string | undefined;
	readonly readOnly: boolean;
	readonly disabled: boolean;
	readonly instanceId: string;

	views: ChatView[] = [];
	clients: ClientPresence[] = [];
	host: HostPresence | undefined;

	selection: string | undefined;
	input = false;
	/** True when the input will create a chat rather than continue one. */
	composing = false;
	draft = "";
	/** Caret in `draft`, in UTF-16 units. `undefined` means "at the end". */
	draftCaret: number | undefined = undefined;
	turns = 0;
	follow = true;
	notice: { text: string; kind: ChatNoticeKind; at: number } | undefined;
	/** The host did not start and no chat can run until it does. */
	hostProblem: string | undefined;
	/** Open model chooser for a new chat, if any. */
	picker: ModelPicker | undefined;
	/** Open Qwen4 thinking-level chooser, if any. */
	thinkingPicker: ThinkingPicker | undefined;
	/** Open plugin inspector, if any. */
	pluginsPicker: PluginsPicker | undefined;
	/** Old pi sessions offered by the resume picker, if any. */
	resume: ResumePicker | undefined;
	/** A pending takeover of a terminal session. */
	takeover: TakeoverState | undefined;
	/** Editing a tab label, if any. */
	labeling: { id: string; draft: string; caret?: number } | undefined;
	/** User-set labels, shared through chat-labels.json. */
	labels: Record<string, string> = {};
	/** The catalogue the picker shows (pi default first). */
	modelChoices: ModelChoice[];

	private readonly reader = new ChatReader();
	/** Tabs closed on this host: still on disk, no longer in the strip. */
	private hidden: Record<string, string> = {};
	private readonly manage: boolean;
	private readonly autoHost: boolean;
	private readonly restartHostOnStart: boolean;
	private readonly role: string | undefined;
	private readonly version: string;
	private readonly externalEnabled: boolean;
	private readonly discoverOverride: ((now: number) => ExternalSession[]) | undefined;
	private readonly modelLister: (configured: string | undefined) => Promise<ModelCatalog>;
	private readonly takeoverAlive: (pid: number, startedMs?: number) => boolean;
	private readonly takeoverSignal: (pid: number, startedMs?: number) => StopResult;
	private readonly takeoverHistory: (file: string) => SessionHistory | undefined;
	private readonly takeoverTimeoutMs: number;
	private readonly resumeLister: (excludeFiles: string[]) => ResumableSession[];
	private readonly resumeHistory: (file: string) => SessionHistory | undefined;
	private readonly watcher = new ExternalSessionWatcher();
	/** Chats owned by the host, and read-only pi sessions found elsewhere. */
	private chatViews: ChatView[] = [];
	private externalViews: ChatView[] = [];
	private externalAt = 0;
	private modelsLoaded: boolean;
	private modelsLoading = false;
	/** Previous live-text sample per chat, for the old-host speed fallback. */
	private readonly liveSamples = new Map<string, { text: string; at: number; tps?: number }>();
	private modelError: string | undefined;
	/** Model chosen for the next new chat. `{}` means "pi default". */
	private pendingModel: { provider?: string; model?: string } | undefined;
	private modelChosen = false;
	private attachment: Attachment | undefined;
	private touchedAt = 0;
	private hostCheckAt = 0;
	/** In-flight host restart, so polls do not race to spawn a second daemon. */
	private hostRestart: Promise<void> | undefined;

	constructor(options: ChatBoardOptions) {
		this.dir = options.dir;
		this.cwd = options.cwd ?? process.cwd();
		this.model = options.model;
		this.readOnly = options.readOnly ?? false;
		this.disabled = options.disabled ?? false;
		this.manage = options.manage ?? false;
		this.autoHost = options.autoHost ?? true;
		this.restartHostOnStart = options.restartHost ?? false;
		this.role = options.role;
		this.version = options.version ?? "?";
		this.instanceId = options.instanceId ?? `dashboard-${process.pid}`;
		this.externalEnabled = options.external ?? (this.manage && !this.disabled);
		this.discoverOverride = options.discover;
		this.modelChoices = options.modelChoices ?? fallbackChoices(options.model);
		this.modelsLoaded = options.modelChoices !== undefined;
		this.modelLister = options.modelLister ?? ((configured) => listModels({ configured }));
		this.takeoverAlive = options.takeover?.alive ?? processMatches;
		this.takeoverSignal = options.takeover?.signal ?? terminatePi;
		this.takeoverHistory = options.takeover?.history ?? ((file) => readSessionHistory(file));
		this.takeoverTimeoutMs = options.takeover?.timeoutMs ?? 6000;
		this.resumeLister =
			options.resumeLister ?? ((excludeFiles) => listResumableSessions({ excludeFiles }));
		this.resumeHistory = options.resumeHistory ?? options.takeover?.history ?? ((file) => readSessionHistory(file));
		this.hidden = readHiddenChats(this.dir);
	}

	get enabled(): boolean {
		return !this.disabled;
	}

	get hostLive(): boolean {
		return this.host !== undefined;
	}

	/** The running daemon is from an older build: it may not know new RPC events. */
	get hostOutdated(): boolean {
		return this.host !== undefined && this.host.version !== this.version;
	}

	get appVersion(): string {
		return this.version;
	}

	/**
	 * Status to display. A daemon from before the `agent_end` fix never leaves
	 * `busy`, even after the agent has finished. While that old daemon is live,
	 * derive the answer from the transcript: a trailing assistant/note record
	 * with no live stream for a few seconds means the run ended.
	 *
	 * A current daemon is authoritative and is never second-guessed.
	 */
	effectiveStatus(view: ChatView, now = Date.now()): ChatMeta["status"] {
		if (!this.hostOutdated || view.external || view.meta.status !== "busy") return view.meta.status;
		const recent = (at: string | undefined): boolean => {
			if (!at) return false;
			const parsed = Date.parse(at);
			return Number.isFinite(parsed) && now - parsed <= 5000;
		};
		// Either kind of live stream is activity: text and reasoning arrive at
		// different times, and a long reasoning block must not look idle.
		if (view.meta.live?.text && recent(view.meta.live.at)) return "busy";
		if (view.meta.liveThinking?.text && recent(view.meta.liveThinking.at)) return "busy";
		const last = view.tail.records[view.tail.records.length - 1];
		if (!last) return "busy";
		const at = Date.parse(last.ts);
		if (!Number.isFinite(at) || now - at <= 5000) return "busy";
		// A tool result is not the end of the run: the model still has to read it
		// and answer. Treating `tool end` as idle made the tab flip orange → grey
		// → orange between every tool call. A trailing user prompt or tool call is
		// likewise still work in flight.
		if (last.k === "tool" || last.k === "user") return "busy";
		// The host writes its timing summary after the final assistant message.
		// That note (and only that note) marks a finished run; compaction, retry
		// and extension notes can appear mid-turn and must keep the tab orange.
		if (last.k === "note") return (last.text ?? "").startsWith("⏱") ? "idle" : "busy";
		return last.k === "assistant" ? "idle" : "busy";
	}

	/**
	 * Live speed for the selected chat when the running host is too old to
	 * forward `ctx.ui.setStatus`. It measures growth of `meta.live.text` between
	 * polls, using the same ~4 characters per token estimate as pi's plugin.
	 */
	liveSpeed(now = Date.now()): string | undefined {
		const view = this.selected();
		if (!view) return undefined;
		const fromExtension = view.meta.extensionStatuses?.["tokens-per-second"];
		if (fromExtension) return fromExtension;
		const live = view.meta.live;
		if (!live?.text) return undefined;
		const at = Date.parse(live.at);
		if (!Number.isFinite(at) || now - at > 3000) return undefined;

		const text = live.text;
		const prior = this.liveSamples.get(view.meta.id);
		if (!prior) {
			this.liveSamples.set(view.meta.id, { text, at: now });
			return undefined;
		}
		const dt = now - prior.at;
		if (dt < 100) return prior.tps ? `⚡ ~${Math.round(prior.tps)} tok/s` : undefined;

		// The host keeps only the tail of a streamed message (`slice(-2000)`), so
		// after a while the string length stops growing. Find the suffix of the
		// previous sample that is still the start of this one; the rest is new.
		let added = 0;
		if (text.startsWith(prior.text)) {
			added = text.length - prior.text.length;
		} else {
			let overlap = Math.min(prior.text.length, text.length);
			while (overlap > 0 && !prior.text.endsWith(text.slice(0, overlap))) overlap--;
			// No shared prefix means a different message, not an enormous burst.
			if (overlap === 0) {
				this.liveSamples.set(view.meta.id, { text, at: now });
				return undefined;
			}
			added = text.length - overlap;
		}
		const sample = (added / 4) * (1000 / dt);
		// Smooth so the four-per-second refresh does not make the number jump.
		const tps = prior.tps === undefined ? sample : prior.tps * 0.4 + sample * 0.6;
		this.liveSamples.set(view.meta.id, { text, at: now, tps });
		return tps >= 1 ? `⚡ ~${Math.round(tps)} tok/s` : undefined;
	}

	get attached(): number {
		return this.clients.length;
	}

	/** How many sessions from other terminals are on the chat page. */
	get externalCount(): number {
		return this.externalViews.filter((view) => !this.isHidden(view.meta.id)).length;
	}

	/** External sessions as in-memory agent snapshots for the Agents page. */
	agentSnapshots(now = Date.now()): AgentSnapshot[] {
		const external = this.externalViews;
		// Chats the host owns do not report themselves; surface them with the rest so
		// their user labels are visible on the Agents page too. A live pi pid is the
		// proof that the session is worth showing (and lets the store dedupe it
		// against a reporter snapshot for the same process).
		const host = this.chatViews.filter(
			(view) =>
				view.meta.status !== "closed" &&
				!view.orphaned &&
				typeof view.meta.piPid === "number" &&
				view.meta.piPid > 0 &&
				processAlive(view.meta.piPid),
		);
		// The Agents page must not repeat an old host's stale busy flag either.
		const adjusted = [...host, ...external].map((view) => {
			const status = this.effectiveStatus(view, now);
			return status === view.meta.status ? view : { ...view, meta: { ...view.meta, status } };
		});
		return externalAgentSnapshots(adjusted, now, this.labels);
	}

	/**
	 * The user label for a reporter snapshot that belongs to one of the open tabs.
	 * The store uses this to rename its richer reporter snapshot instead of
	 * dropping the discovered one (and the label with it).
	 */
	labelForAgent(snap: AgentSnapshot): string | undefined {
		for (const view of this.views) {
			const label = this.labels[view.meta.id];
			if (!label) continue;
			const meta = view.meta;
			if (meta.piPid && meta.piPid > 0 && meta.piPid === snap.pid) return label;
			const file = view.external?.sessionFile ?? meta.resumeFile;
			if (file && snap.sessionFile && file === snap.sessionFile) return label;
		}
		return undefined;
	}

	/** Called once by the App when it starts running. */
	start(): void {
		if (this.disabled) return;
		if (!this.manage) {
			this.refresh();
			return;
		}
		this.attachment = attachClient({
			dir: this.dir,
			id: this.instanceId,
			role: this.role,
			cwd: this.cwd,
			version: this.version,
		});
		this.refresh();
		void this.loadModels();
		if (this.restartHostOnStart) {
			void this.restartChatHost();
		} else if (this.autoHost) {
			void this.ensureHost();
		}
	}

	stop(): void {
		this.attachment?.detach();
		this.attachment = undefined;
	}

	/** Heartbeat, throttled to once every 3 s by the caller's tick. */
	beat(now = Date.now()): void {
		if (!this.manage) return;
		if (now - this.touchedAt < 3000) return;
		this.touchedAt = now;
		this.attachment?.touch();
	}

	refresh(now = Date.now()): void {
		const previous = this.selected();
		const previousCount = previous?.tail.records.length ?? 0;
		const previousOffset = previous?.tail.offset ?? 0;
		this.labels = readChatLabels(this.dir);
		this.hidden = readHiddenChats(this.dir);
		const allChats = this.reader.views(this.dir);
		// A closed chat has no live session. It is not a tab; its transcript is
		// still on disk and can be resumed from the old-session picker.
		this.chatViews = allChats.filter(
			(view) => view.meta.status !== "closed" && !this.isHidden(view.meta.id),
		);
		if (this.externalEnabled) {
			let scanned: ChatView[] | undefined;
			if (this.externalAt === 0 || now - this.externalAt >= EXTERNAL_SCAN_MS) {
				this.externalAt = now;
				scanned = this.scanExternal(now, allChats);
				this.externalViews = scanned;
			}
			if (scanned) {
				// A hide for a terminal session lasts as long as that pi does. Once
				// the process is gone, forget the id so resuming the session later
				// makes it visible again. Dashboard chats keep their id on disk.
				const present = new Set<string>([
					...allChats.map((view) => view.meta.id),
					...scanned.map((view) => view.meta.id),
				]);
				for (const id of Object.keys(this.hidden)) {
					if (present.has(id)) continue;
					delete this.hidden[id];
					try {
						writeHiddenChat(this.dir, id, false);
					} catch {
						/* keep the in-memory decision */
					}
				}
			}
			// Hiding a tab has to take effect immediately, even while the /proc
			// scan itself is still inside its 2.5 s throttle.
			this.externalViews = this.externalViews.filter(
				(view) => view.meta.status !== "closed" && !this.isHidden(view.meta.id),
			);
		} else {
			this.externalViews = [];
		}
		// Host chats first, then sessions running in other terminals. Stable order
		// keeps a tab from jumping under the cursor when a message arrives.
		this.views = [...this.chatViews, ...this.externalViews];
		if (this.pluginsPicker) {
			if (this.views.length === 0) this.pluginsPicker = undefined;
			else if (this.pluginsPicker.cursor >= this.views.length) this.pluginsPicker.cursor = this.views.length - 1;
		}
		this.clients = readClients(this.dir);
		this.host = hostIsLive(this.dir);
		this.syncSelection();
		this.tickTakeover(now);
		// A new line arrived in the chat the user is reading: follow the newest
		// line, even if they had scrolled up into the history.
		const current = this.selected();
		if (
			previous &&
			current &&
			current.meta.id === previous.meta.id &&
			(current.tail.records.length > previousCount || current.tail.offset > previousOffset)
		) {
			this.follow = true;
		}
	}

	/** Is this id hidden on this host? */
	private isHidden(id: string): boolean {
		return this.hidden[id] !== undefined;
	}

	/** Hide a tab now and across restarts of dashboards on this host. */
	private hide(id: string): void {
		this.hidden[id] = new Date().toISOString();
		try {
			writeHiddenChat(this.dir, id, true);
		} catch {
			/* a read-only state directory must not break closing a tab */
		}
	}

	private scanExternal(now: number, chats: ChatView[] = this.chatViews): ChatView[] {
		// Exclude the host's own pi children: they are CHAT tabs. Otherwise they
		// are rediscovered as terminal sessions and can be paired with an old
		// session file from the same cwd, producing ghost tabs.
		const excludePids: number[] = [];
		const excludeFiles: string[] = [];
		for (const view of chats) {
			const meta = view.meta;
			// Every dashboard chat owns its conversation, even when closed: its
			// session file must not reappear as a ghost terminal tab.
			if (meta.resumeFile) excludeFiles.push(meta.resumeFile);
			if (typeof meta.piPid === "number" && meta.piPid > 0 && processAlive(meta.piPid)) {
				excludePids.push(meta.piPid);
			}
		}
		try {
			const sessions = this.discoverOverride
				? this.discoverOverride(now)
				: this.watcher.discover({
						now,
						snapshots: readAgentSnapshots(this.dir),
						excludePids,
						excludeFiles,
					});
			return sessions.map(externalView);
		} catch {
			// A process table or session file can vanish mid-scan; keeping the
			// previous tabs is better than flickering the whole strip away.
			return this.externalViews;
		}
	}

	private syncSelection(): void {
		if (this.selection && this.views.some((v) => v.meta.id === this.selection)) return;
		const newestChat = this.chatViews[this.chatViews.length - 1];
		const newestExternal = this.externalViews[this.externalViews.length - 1];
		this.selection = (newestChat ?? newestExternal)?.meta.id;
		if (!this.selection) this.composing = true;
	}

	selected(): ChatView | undefined {
		return this.views.find((v) => v.meta.id === this.selection) ?? this.views[this.views.length - 1];
	}

	/** What a tab and its notices call this chat: the user label, else its name. */
	labelFor(view: ChatView): string {
		return this.labels[view.meta.id] ?? view.meta.name;
	}

	/**
	 * Page in the next 100 older lines of the selected chat. The Chat page calls
	 * this only when the viewport is at the top and the user keeps scrolling up.
	 * Returns how many records were added (0 when nothing more is on disk).
	 */
	loadEarlier(): number {
		const view = this.selected();
		if (!view || view.external || view.tail.start <= 0) return 0;
		const before = view.tail.records.length;
		const next = this.reader.loadEarlier(this.dir, view.meta.id);
		if (!next) return 0;
		view.tail = next;
		return Math.max(0, next.records.length - before);
	}

	select(id: string | undefined): void {
		if (id === this.selection) return;
		this.selection = id;
		this.composing = id === undefined;
		this.follow = true;
		this.picker = undefined;
		this.thinkingPicker = undefined;
		this.pluginsPicker = undefined;
		this.resume = undefined;
		this.pendingModel = undefined;
		this.modelChosen = false;
		this.labeling = undefined;
	}

	selectByDelta(delta: number): void {
		if (this.views.length === 0) return;
		const index = this.views.findIndex((v) => v.meta.id === this.selection);
		const next = this.views[(Math.max(0, index) + delta + this.views.length) % this.views.length];
		if (next) this.select(next.meta.id);
	}

	// --- actions ------------------------------------------------------------

	note(text: string, kind: ChatNoticeKind = "info"): void {
		this.notice = { text, kind, at: Date.now() };
	}

	/** Start composing a new chat (`n`). */
	newChat(): void {
		if (this.disabled) {
			this.note("chat is off — turn on chatEnabled in settings", "warn");
			return;
		}
		if (this.readOnly) {
			this.note("read-only: chats cannot be started from this instance", "warn");
			return;
		}
		this.openModelPicker();
	}

	/** Open the model chooser that must come before a new chat's first message. */
	openModelPicker(): void {
		if (this.disabled) {
			this.note("chat is off — turn on chatEnabled in settings", "warn");
			return;
		}
		if (this.readOnly) {
			this.note("read-only: chats cannot be started from this instance", "warn");
			return;
		}
		const choices = this.modelChoices.length > 0 ? this.modelChoices : fallbackChoices(this.model);
		this.picker = {
			mode: "new",
			choices,
			cursor: this.preferredModelIndex(choices),
			loading: this.modelsLoading || (!this.modelsLoaded && this.manage),
			error: this.modelError,
		};
		this.composing = true;
		this.selection = this.selection ?? this.views[this.views.length - 1]?.meta.id;
		this.input = false;
		this.draft = "";
		this.draftCaret = undefined;
		this.follow = true;
		this.labeling = undefined;
		this.resume = undefined;
		this.thinkingPicker = undefined;
		this.pluginsPicker = undefined;
		this.pendingModel = undefined;
		this.modelChosen = false;
		if (!this.modelsLoaded && this.manage) void this.loadModels();
	}

	/**
	 * Switch the selected chat's live session to another model (`m`). External
	 * terminal sessions are read-only here, like every other driver operation.
	 */
	beginChangeModel(): void {
		if (this.disabled) {
			this.note("chat is off — turn on chatEnabled in settings", "warn");
			return;
		}
		if (this.readOnly) {
			this.note("read-only: models cannot be changed from this instance", "warn");
			return;
		}
		const view = this.selected();
		if (!view) {
			this.note("no chat to switch", "warn");
			return;
		}
		if (view.external) {
			this.note("this pi session lives in another terminal — press t to take it over first", "warn");
			return;
		}
		if (view.meta.status === "closed" || view.orphaned) {
			this.note("this chat has no live session to switch", "warn");
			return;
		}
		// "pi default" is a way to start; an existing session needs a concrete model.
		const choices = (this.modelChoices.length > 0 ? this.modelChoices : fallbackChoices(this.model)).filter(
			(choice) => Boolean(choice.provider && choice.model),
		);
		if (choices.length === 0) {
			if (!this.modelsLoaded && this.manage) {
				void this.loadModels();
				this.note("loading the model catalogue — press m again in a moment");
			} else {
				this.note("no switchable models in the catalogue", "warn");
			}
			return;
		}
		const index = choices.findIndex(
			(choice) => choice.model === view.meta.model && (!view.meta.provider || choice.provider === view.meta.provider),
		);
		this.picker = {
			mode: "switch",
			chatId: view.meta.id,
			choices,
			cursor: index < 0 ? 0 : index,
			loading: this.modelsLoading,
			error: this.modelError,
		};
		this.composing = false;
		this.input = false;
		this.draft = "";
		this.draftCaret = undefined;
		this.follow = true;
		this.labeling = undefined;
		this.resume = undefined;
		this.takeover = undefined;
		this.thinkingPicker = undefined;
		this.pluginsPicker = undefined;
		this.pendingModel = undefined;
		this.modelChosen = false;
		if (!this.modelsLoaded && this.manage) void this.loadModels();
	}

	private preferredModelIndex(choices: ModelChoice[]): number {
		const [provider, model] = splitModel(this.model);
		if (!model) return 0;
		const index = choices.findIndex((c) => c.model === model && (!provider || !c.provider || c.provider === provider));
		return index < 0 ? 0 : index;
	}

	/** Move the model cursor, wrapping at both ends. */
	pickModel(delta: number): void {
		const picker = this.picker;
		if (!picker || picker.choices.length === 0) return;
		const size = picker.choices.length;
		picker.cursor = (picker.cursor + delta + size) % size;
	}

	/** Apply the highlighted model: start a new chat, or switch the live one. */
	confirmModel(): void {
		const picker = this.picker;
		if (!picker) return;
		const choice = picker.choices[picker.cursor];
		if (!choice) {
			this.cancelPicker();
			return;
		}
		if (picker.mode === "switch") {
			const view = this.views.find((entry) => entry.meta.id === picker.chatId);
			if (!view || !choice.provider || !choice.model) {
				this.note("choose a concrete model to switch to", "warn");
				return;
			}
			this.picker = undefined;
			setChatModel(this.dir, view.meta.id, choice.provider, choice.model, this.instanceId);
			this.note(`switching “${this.labelFor(view)}” to ${choice.label}`);
			this.follow = true;
			this.refresh();
			return;
		}
		this.picker = undefined;
		this.pendingModel = choice.provider || choice.model ? { provider: choice.provider, model: choice.model } : {};
		this.modelChosen = true;
		this.composing = true;
		this.input = true;
		this.follow = true;
		this.note(`new chat · ${choice.label}`);
	}

	cancelPicker(): void {
		const wasSwitch = this.picker?.mode === "switch";
		this.picker = undefined;
		this.pendingModel = undefined;
		this.modelChosen = false;
		this.input = false;
		this.composing = this.views.length === 0;
		this.note(wasSwitch ? "model switch cancelled" : "new chat cancelled");
	}

	/** The Qwen4 level currently reported by the extension for this chat. */
	thinkingFor(view: ChatView): Qwen4ThinkingSetting {
		return qwen4ThinkingFromStatus(view.meta.extensionStatuses?.[QWEN4_THINK_STATUS_KEY]);
	}

	/** Open the per-chat Qwen4 thinking chooser (`T`). */
	beginThinkingLevel(): void {
		if (this.disabled) {
			this.note("chat is off — turn on chatEnabled in settings", "warn");
			return;
		}
		if (this.readOnly) {
			this.note("read-only: thinking levels cannot be changed from this instance", "warn");
			return;
		}
		const view = this.selected();
		if (!view) {
			this.note("no chat selected", "warn");
			return;
		}
		if (view.external) {
			this.note("this pi session lives in another terminal — press t to take it over first", "warn");
			return;
		}
		if (view.meta.status === "closed" || view.orphaned) {
			this.note("this chat has no live session to configure", "warn");
			return;
		}
		if (!isQwen4Model(view.meta.model)) {
			this.note("Qwen4 thinking levels are only available for Qwen4 chats", "warn");
			return;
		}
		const current = this.thinkingFor(view);
		const choices = [...QWEN4_THINKING_CHOICES];
		const cursor = Math.max(0, choices.findIndex((choice) => choice.value === current));
		this.picker = undefined;
		this.resume = undefined;
		this.takeover = undefined;
		this.labeling = undefined;
		this.pendingModel = undefined;
		this.modelChosen = false;
		this.pluginsPicker = undefined;
		this.thinkingPicker = { chatId: view.meta.id, choices, cursor };
		this.composing = false;
		this.input = false;
		this.follow = true;
	}

	pickThinkingLevel(delta: number): void {
		const picker = this.thinkingPicker;
		if (!picker || picker.choices.length === 0) return;
		const size = picker.choices.length;
		picker.cursor = (picker.cursor + delta + size) % size;
	}

	/** Send the picked level to the selected chat's extension command. */
	confirmThinkingLevel(): void {
		const picker = this.thinkingPicker;
		if (!picker) return;
		const choice = picker.choices[picker.cursor];
		this.thinkingPicker = undefined;
		if (!choice) return;
		setChatThinking(this.dir, picker.chatId, choice.value, this.instanceId);
		this.note(`qwen4 thinking → ${choice.label}`);
		this.follow = true;
		this.refresh();
	}

	cancelThinkingLevel(): void {
		if (!this.thinkingPicker) return;
		this.thinkingPicker = undefined;
		this.note("qwen4 thinking change cancelled");
	}

	/** Open the plugin inspector (`p`): each open chat and its loaded plugins. */
	beginPlugins(): void {
		if (this.views.length === 0) {
			this.note("no open chats to inspect", "warn");
			return;
		}
		const index = Math.max(0, this.views.findIndex((view) => view.meta.id === this.selection));
		this.picker = undefined;
		this.thinkingPicker = undefined;
		this.resume = undefined;
		this.takeover = undefined;
		this.labeling = undefined;
		this.pendingModel = undefined;
		this.modelChosen = false;
		this.pluginsPicker = { cursor: index };
		this.composing = false;
		this.input = false;
		this.follow = true;
	}

	pickPlugins(delta: number): void {
		const picker = this.pluginsPicker;
		if (!picker || this.views.length === 0) return;
		picker.cursor = (picker.cursor + delta + this.views.length) % this.views.length;
	}

	confirmPlugins(): void {
		const picker = this.pluginsPicker;
		if (!picker) return;
		const view = this.views[picker.cursor];
		this.pluginsPicker = undefined;
		if (!view) return;
		this.select(view.meta.id);
		this.note(`selected “${this.labelFor(view)}”`);
	}

	cancelPlugins(): void {
		if (!this.pluginsPicker) return;
		this.pluginsPicker = undefined;
	}

	/**
	 * Open the old-session picker (`R`). The list comes from pi's session
	 * directory, newest first; files whose pi is still writing are excluded so
	 * resuming cannot create a second writer.
	 */
	beginResume(): void {
		if (this.disabled) {
			this.note("chat is off — turn on chatEnabled in settings", "warn");
			return;
		}
		if (this.readOnly) {
			this.note("read-only: sessions cannot be resumed from this instance", "warn");
			return;
		}
		this.picker = undefined;
		this.thinkingPicker = undefined;
		this.pluginsPicker = undefined;
		this.takeover = undefined;
		this.labeling = undefined;
		this.input = false;
		this.draft = "";
		this.draftCaret = undefined;
		this.pendingModel = undefined;
		this.modelChosen = false;
		const exclude = [...this.liveSessionFiles()];
		let choices: ResumableSession[];
		try {
			choices = this.resumeLister(exclude);
		} catch (err: any) {
			this.resume = undefined;
			this.note(`could not read pi's sessions: ${err?.message ?? err}`, "error");
			return;
		}
		this.labelResumableChoices(choices);
		const fallbacks = this.closedChatChoices(new Set(exclude));
		if (fallbacks.length > 0) {
			// A closed dashboard chat keeps its full stream when reopened in place.
			// Do not also offer the same pi file as a new tab with a shorter history.
			const reopened = new Set(fallbacks.map((choice) => choice.reopenFile).filter(Boolean));
			choices = [
				...choices.filter((choice) => !reopened.has(choice.file)),
				...fallbacks,
			].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
		}
		if (choices.length === 0) {
			this.resume = undefined;
			this.note("no earlier pi sessions found — start one with n", "warn");
			return;
		}
		this.resume = { choices, cursor: 0 };
		this.follow = true;
	}

	/**
	 * Put the dashboard's own label on every old session that has one. Labels are
	 * keyed by tab id: the chat that last resumed a file, or `pi:<sessionId>` for a
	 * session that ran in a terminal. Without this, the picker would fall back to
	 * the first prompt for a session the user had already named.
	 */
	private labelResumableChoices(choices: ResumableSession[]): void {
		const labels = readChatLabels(this.dir);
		this.labels = labels;
		// The newest chat that owned a file is its current name. Keeping only the
		// newest owner means a label the user cleared is not resurrected by an
		// older closed tab for the same session.
		const owners = new Map<string, string>();
		for (const view of this.reader.views(this.dir)) {
			const file = view.meta.resumeFile ?? view.external?.sessionFile;
			if (file) owners.set(file, view.meta.id);
		}
		for (const choice of choices) {
			const owner = owners.get(choice.file);
			const label =
				(owner ? labels[owner] : undefined) ??
				labels[`pi:${choice.sessionId}`] ??
				labels[`pi:${choice.file}`];
			if (label) choice.label = label;
		}
	}

	/**
	 * Closed dashboard chats that the pi-session catalogue cannot offer. Older
	 * chats were started with `--no-session`, so they have no pi file to list;
	 * their transcript is still in `stream.jsonl` and can be reopened in place.
	 * If the chat *does* still have a pi session file (just outside the
	 * catalogue's age/limit), prefer it so the resumed pi keeps its memory.
	 */
	private closedChatChoices(live: Set<string>): ResumableSession[] {
		// Several closed chat dirs can point at one pi session (each resume used to
		// create a new dir). Offer only the newest one; its stream is the fullest.
		const byFile = new Map<string, ResumableSession>();
		const streamOnly: ResumableSession[] = [];
		for (const view of this.reader.views(this.dir)) {
			const meta = view.meta;
			if (meta.status !== "closed") continue;
			// Never point a second pi at a file another live chat or terminal owns.
			const reopenFile =
				meta.resumeFile && !live.has(meta.resumeFile) && fs.existsSync(meta.resumeFile)
					? meta.resumeFile
					: undefined;
			const stream = streamPath(this.dir, meta.id);
			// Without a stream there is no transcript to show in place; leave the
			// chat to the pi-session catalogue, which resumes it as a new tab.
			if (!fs.existsSync(stream)) continue;
			const choice: ResumableSession = {
				file: reopenFile ?? stream,
				chatId: meta.id,
				reopenFile,
				sessionId: meta.id,
				name: meta.name,
				label: this.labels[meta.id],
				cwd: meta.cwd,
				createdAt: meta.createdAt,
				updatedAt: meta.updatedAt,
				provider: meta.provider,
				model: meta.model,
			};
			// views() is oldest first, so the last write is the newest chat.
			if (reopenFile) byFile.set(reopenFile, choice);
			else streamOnly.push(choice);
		}
		return [...byFile.values(), ...streamOnly];
	}

	/** Move the old-session cursor, wrapping at both ends. */
	pickResume(delta: number): void {
		const picker = this.resume;
		if (!picker || picker.choices.length === 0) return;
		const size = picker.choices.length;
		picker.cursor = (picker.cursor + delta + size) % size;
	}

	/** Open the highlighted pi session file as a new dashboard chat. */
	confirmResume(): void {
		const picker = this.resume;
		if (!picker) return;
		const choice = picker.choices[picker.cursor];
		if (!choice) {
			this.cancelResume();
			return;
		}
		const shown = choice.label ?? choice.name;
		// A closed dashboard chat is reopened under its own id, so its existing
		// stream (the full transcript) is already there. This is the fallback for
		// chats that were started before the host persisted pi sessions.
		if (choice.chatId) {
			this.resume = undefined;
			// `x` hides a closed chat. Choosing it in the picker is an explicit
			// request to bring it back, so clear that host-local decision.
			writeHiddenChat(this.dir, choice.chatId, false);
			delete this.hidden[choice.chatId];
			const reopened = reopenChat(this.dir, choice.chatId, {
				resumeFile: choice.reopenFile,
				by: this.instanceId,
			});
			if (!reopened) {
				this.note(`could not reopen “${shown}”: its transcript is gone`, "error");
				return;
			}
			this.selection = reopened.id;
			this.composing = false;
			this.input = false;
			this.picker = undefined;
			this.takeover = undefined;
			this.follow = true;
			this.note(
				reopened.resumeFile
					? `reopened “${shown}” with its pi session`
					: `reopened “${shown}” from its local transcript`,
			);
			void this.ensureHost();
			this.refresh();
			return;
		}
		// The picker may have been open while another terminal started writing
		// this file. Re-check immediately before creating a second writer.
		if (this.liveSessionFiles().has(choice.file)) {
			this.resume = undefined;
			this.note(`not resuming “${shown}”: that session is still live in another pi`, "warn");
			return;
		}
		const history = this.resumeHistory(choice.file);
		if (!history) {
			this.resume = undefined;
			this.note(`not resuming “${shown}”: the session file is not readable`, "error");
			return;
		}
		this.resume = undefined;
		let meta: ChatMeta;
		try {
			meta = openChat(this.dir, {
				cwd: history.cwd || choice.cwd || this.cwd,
				name: choice.name,
				provider: choice.provider,
				model: choice.model,
				history: history.records,
				prompts: history.prompts,
				turns: history.turns,
				resumeFile: choice.file,
				resumedFrom: `pi session ${choice.sessionId.slice(0, 8)}`,
				by: this.instanceId,
			});
		} catch (err: any) {
			this.note(`could not resume the session: ${err?.message ?? err}`, "error");
			return;
		}
		// Carry the label the dashboard already gave this session, whether it came
		// from a closed chat tab or from `l` on a terminal tab. The resumed chat
		// owns the session file from now on, so drop the terminal-scoped copy too.
		const carried = choice.label;
		if (carried) {
			writeChatLabel(this.dir, meta.id, carried);
			if (this.labels[`pi:${choice.sessionId}`] === carried) {
				writeChatLabel(this.dir, `pi:${choice.sessionId}`, undefined);
			}
			this.labels = readChatLabels(this.dir);
		}
		this.selection = meta.id;
		this.composing = false;
		this.input = false;
		this.picker = undefined;
		this.takeover = undefined;
		this.follow = true;
		this.note(`resumed “${shown}” from ${choice.updatedAt.slice(0, 10)}`);
		void this.ensureHost();
		this.refresh();
	}

	cancelResume(): void {
		this.resume = undefined;
		this.note("resume cancelled");
	}

	/** Files that a live dashboard chat or terminal pi is still writing. */
	private liveSessionFiles(now = Date.now()): Set<string> {
		const allChats = this.reader.views(this.dir);
		const out = new Set<string>();
		for (const view of allChats) {
			const meta = view.meta;
			if (meta.resumeFile && typeof meta.piPid === "number" && meta.piPid > 0 && processAlive(meta.piPid)) {
				out.add(meta.resumeFile);
			}
		}
		if (this.externalEnabled || this.discoverOverride) {
			for (const view of this.scanExternal(now, allChats)) {
				const file = view.external?.sessionFile;
				if (file) out.add(file);
			}
		}
		return out;
	}

	/** Load the model catalogue once, in the background. */
	async loadModels(): Promise<void> {
		if (this.modelsLoaded || this.modelsLoading) return;
		this.modelsLoading = true;
		try {
			const catalog = await this.modelLister(this.model);
			this.modelChoices = catalog.choices.length > 0 ? catalog.choices : fallbackChoices(this.model);
			this.modelError = catalog.error;
			this.modelsLoaded = true;
			if (this.picker) {
				const previous = this.picker.choices[this.picker.cursor];
				// A switch picker needs concrete models: "pi default" only makes
				// sense when starting a new chat.
				const choices =
					this.picker.mode === "switch"
						? this.modelChoices.filter((choice) => Boolean(choice.provider && choice.model))
						: this.modelChoices;
				let cursor = 0;
				if (previous?.provider || previous?.model) {
					const found = choices.findIndex(
						(c) => c.model === previous?.model && (!previous.provider || c.provider === previous.provider),
					);
					if (found >= 0) cursor = found;
				} else {
					cursor = this.preferredModelIndex(choices);
				}
				this.picker = { mode: this.picker.mode, chatId: this.picker.chatId, choices, cursor, loading: false, error: catalog.error };
			}
		} catch (err: any) {
			this.modelError = `models: ${err?.message ?? "could not list models"}`;
			this.modelsLoaded = true;
			if (this.picker) this.picker = { ...this.picker, loading: false, error: this.modelError };
		} finally {
			this.modelsLoading = false;
		}
	}

	/** Enter the input line for the selected chat (`enter`/`i`). */
	beginInput(): void {
		if (this.disabled) {
			this.note("chat is off — turn on chatEnabled in settings", "warn");
			return;
		}
		if (this.readOnly) {
			this.note("read-only: chats cannot be driven from this instance", "warn");
			return;
		}
		const view = this.selected();
		if (view?.external) {
			this.note("this pi session lives in another terminal — press t to take it over", "warn");
			return;
		}
		if (!view || this.composing) {
			// A new chat starts on a chosen model. If one was already chosen and
			// the user only left the input line, do not ask twice.
			if (this.composing && this.modelChosen) {
				this.resume = undefined;
				this.input = true;
				return;
			}
			this.openModelPicker();
			return;
		}
		this.resume = undefined;
		this.input = true;
		this.composing = false;
		// Typing into the box can make it grow. Keep the transcript pinned to its
		// newest line so the growing footer never pushes the end out of view.
		this.follow = true;
	}

	endInput(): void {
		this.input = false;
		this.labeling = undefined;
	}

	/** Edit a local tab label; works for terminal tabs too, without touching pi. */
	beginLabel(): void {
		if (this.disabled) {
			this.note("chat is off — turn on chatEnabled in settings", "warn");
			return;
		}
		if (this.readOnly) {
			this.note("read-only: labels cannot be changed", "warn");
			return;
		}
		const view = this.selected();
		if (!view) {
			this.note("no chat to label", "warn");
			return;
		}
		this.picker = undefined;
		this.thinkingPicker = undefined;
		this.pluginsPicker = undefined;
		this.resume = undefined;
		this.takeover = undefined;
		this.labeling = { id: view.meta.id, draft: this.labels[view.meta.id] ?? "" };
		this.input = true;
		this.follow = true;
	}

	/** Save the label draft: empty clears it and falls back to the chat's name. */
	commitLabel(): void {
		const edit = this.labeling;
		if (!edit) return;
		const text = edit.draft.replace(/\s+/g, " ").trim().slice(0, LABEL_MAX);
		writeChatLabel(this.dir, edit.id, text || undefined);
		this.labels = readChatLabels(this.dir);
		this.labeling = undefined;
		this.input = false;
		const view = this.views.find((entry) => entry.meta.id === edit.id);
		const shown = text || (view ? view.meta.name : edit.id);
		this.note(text ? `label: “${text}”` : `label cleared; using “${shown}”`);
		this.refresh();
	}

	cancelLabel(): void {
		if (!this.labeling) return;
		this.labeling = undefined;
		this.input = false;
		this.note("label edit cancelled");
	}

	/**
	 * Ask to take over a terminal session. This is the only operation that stops
	 * a process the dashboard did not start, so it is always confirmed first.
	 */
	beginTakeover(id?: string): void {
		if (this.disabled) {
			this.note("chat is off — turn on chatEnabled in settings", "warn");
			return;
		}
		if (this.readOnly) {
			this.note("read-only: cannot take over a session", "warn");
			return;
		}
		this.resume = undefined;
		const view = id ? this.views.find((entry) => entry.meta.id === id) : this.selected();
		const ext = view?.external;
		if (!view || !ext) {
			this.note("select a terminal session (▣) to take over", "warn");
			return;
		}
		if (!ext.sessionFile) {
			this.note("this pi has not written a session file yet; wait for its first message", "warn");
			return;
		}
		if (!ext.pid || ext.pid <= 0) {
			this.note("cannot verify that session's process; takeover needs a pid", "warn");
			return;
		}
		let history: SessionHistory | undefined;
		try {
			history = this.takeoverHistory(ext.sessionFile);
		} catch (err: any) {
			this.note(`cannot read the session file: ${err?.message ?? err}`, "warn");
			return;
		}
		if (!history) {
			this.note("cannot read a valid pi session file; refusing to stop that terminal", "warn");
			return;
		}
		let alive = false;
		try {
			alive = this.takeoverAlive(ext.pid, ext.startedMs);
		} catch {
			alive = false;
		}
		if (!alive) {
			this.note("that terminal pi has already exited; the session file is still available with pi -r", "warn");
			this.refresh();
			return;
		}
		this.takeover = {
			target: {
				id: view.meta.id,
				name: view.meta.name,
				pid: ext.pid,
				startedMs: ext.startedMs,
				tty: ext.tty,
				sessionFile: ext.sessionFile,
				cwd: view.meta.cwd,
				provider: view.meta.provider,
				model: view.meta.model,
			},
			stage: "confirm",
			history,
		};
		this.input = false;
		this.picker = undefined;
		this.thinkingPicker = undefined;
		this.pluginsPicker = undefined;
		this.notice = undefined;
	}

	cancelTakeover(): void {
		const pending = this.takeover;
		if (!pending) return;
		if (pending.stage === "stopping") {
			this.note("pi is already shutting down — wait for it to exit", "warn");
			return;
		}
		this.takeover = undefined;
		this.note("takeover cancelled");
	}

	/** Confirm the stop: SIGTERM, then wait for the process to exit before resuming. */
	confirmTakeover(): void {
		const pending = this.takeover;
		if (!pending || pending.stage !== "confirm") return;
		pending.stage = "stopping";
		pending.signaledAt = Date.now();
		let result: StopResult;
		try {
			result = this.takeoverSignal(pending.target.pid, pending.target.startedMs);
		} catch {
			result = "failed";
		}
		if (result === "gone") {
			this.resumeTakeover(Date.now());
			return;
		}
		if (result === "signaled") {
			this.note(`stopping terminal pi (pid ${pending.target.pid})…`);
			return;
		}
		pending.stage = "error";
		pending.error =
			result === "denied"
				? "permission denied: this dashboard cannot signal that process"
				: "could not stop that pi process; nothing was resumed";
	}

	private tickTakeover(now: number): void {
		const pending = this.takeover;
		if (!pending || pending.stage !== "stopping") return;
		let alive = true;
		try {
			alive = this.takeoverAlive(pending.target.pid, pending.target.startedMs);
		} catch {
			alive = true;
		}
		if (!alive) {
			this.resumeTakeover(now);
			return;
		}
		if (pending.signaledAt !== undefined && now - pending.signaledAt > this.takeoverTimeoutMs) {
			pending.stage = "error";
			pending.error = `pi (pid ${pending.target.pid}) is still running after ${Math.round(
				this.takeoverTimeoutMs / 1000,
			)}s; stop it in its terminal, then press t again. Nothing was resumed.`;
		}
	}

	/** The process is gone; open the same pi session under the chat host. */
	private resumeTakeover(now: number): void {
		const pending = this.takeover;
		if (!pending) return;
		let alive = false;
		try {
			alive = this.takeoverAlive(pending.target.pid, pending.target.startedMs);
		} catch {
			alive = false;
		}
		if (alive) {
			pending.stage = "error";
			pending.error = "refusing to resume while the terminal pi is still running (two writers would share the session)";
			return;
		}
		let history = pending.history;
		try {
			const fresh = this.takeoverHistory(pending.target.sessionFile);
			if (fresh) history = fresh;
		} catch {
			/* fall back to the copy read before the stop */
		}
		const records: ChatRecord[] = history ? [...history.records] : [];
		const tty = pending.target.tty ? ` on ${pending.target.tty}` : "";
		records.push({
			v: CHAT_FORMAT_VERSION,
			seq: records.length + 1,
			ts: new Date(now).toISOString(),
			k: "note",
			level: "info",
			text: `taken over from terminal pi (pid ${pending.target.pid}${tty}); session resumed here`,
		});
		let meta: ChatMeta;
		try {
			meta = openChat(this.dir, {
				cwd: pending.target.cwd || this.cwd,
				name: pending.target.name,
				provider: history?.provider ?? pending.target.provider,
				model: history?.model ?? pending.target.model,
				resumeFile: pending.target.sessionFile,
				resumedFrom: `terminal pid ${pending.target.pid}${tty}`,
				history: records,
				prompts: history?.prompts ?? 0,
				turns: history?.turns ?? 0,
				by: this.instanceId,
			});
		} catch (err: any) {
			pending.stage = "error";
			pending.error = `could not create the resumed tab: ${err?.message ?? err}. The session file is untouched; use pi -r.`;
			return;
		}
		const carried = this.labels[pending.target.id];
		if (carried) {
			writeChatLabel(this.dir, meta.id, carried);
			writeChatLabel(this.dir, pending.target.id, undefined);
			this.labels = readChatLabels(this.dir);
		}
		this.hide(pending.target.id);
		this.takeover = undefined;
		this.selection = meta.id;
		this.composing = false;
		this.input = false;
		this.picker = undefined;
		this.thinkingPicker = undefined;
		this.follow = true;
		this.note(`took over “${this.labels[meta.id] ?? meta.name}” — terminal pi stopped, session resumed here`);
		void this.ensureHost();
		this.refresh(now);
	}

	/**
	 * Send the draft. With no chat selected (or after `n`) this creates one; the
	 * tab is addressable immediately because the client writes its meta.
	 *
	 * `behavior` only matters when the target pi is already working: `steer`
	 * (the default there) joins the running turn, `followUp` queues it for after.
	 */
	send(behavior?: PromptBehavior): void {
		if (this.labeling) return;
		const text = this.draft.trim();
		if (this.disabled) {
			this.note("chat is off — turn on chatEnabled in settings", "warn");
			this.input = false;
			return;
		}
		if (!text) {
			this.input = false;
			return;
		}
		if (this.readOnly) {
			this.note("read-only: not sending", "warn");
			this.input = false;
			return;
		}

		const current = this.selected();
		if (!this.composing && current?.external) {
			this.note("not sent: this pi session is driven from its own terminal (press t to take it over)", "warn");
			this.input = false;
			return;
		}
		const target = this.composing ? undefined : current;
		if (target && target.meta.status !== "closed") {
			const queued = target.meta.status === "busy" || Boolean(target.meta.pending);
			sendPrompt(this.dir, target.meta.id, text, this.instanceId, behavior);
			this.note(
				queued
					? `queued ${behavior === "followUp" ? "after the run" : "to steer"} “${this.labelFor(target)}”`
					: `sent to “${this.labelFor(target)}”`,
			);
		} else {
			const [provider, model] = this.modelChosen
				? [this.pendingModel?.provider, this.pendingModel?.model]
				: splitModel(this.model);
			const meta = openChat(this.dir, {
				cwd: this.cwd,
				prompt: text,
				provider,
				model,
				by: this.instanceId,
			});
			this.selection = meta.id;
			this.note(`started “${this.labels[meta.id] ?? meta.name}”`);
			void this.ensureHost();
		}
		this.draft = "";
		this.draftCaret = undefined;
		this.input = false;
		this.composing = false;
		this.picker = undefined;
		this.thinkingPicker = undefined;
		this.pluginsPicker = undefined;
		this.pendingModel = undefined;
		this.modelChosen = false;
		this.follow = true;
		this.refresh();
	}

	abort(): void {
		const target = this.selected();
		if (!target) {
			this.note("no chat to abort", "warn");
			return;
		}
		if (target.external) {
			this.note("read-only: abort it from its own terminal", "warn");
			return;
		}
		if (this.readOnly) {
			this.note("read-only: not aborting", "warn");
			return;
		}
		abortChat(this.dir, target.meta.id, this.instanceId);
		this.note(`abort requested for “${this.labelFor(target)}”`, "warn");
	}

	/**
	 * Close a tab: ask the host to stop the session, then take the tab out of the
	 * strip. The directory stays on disk — the transcript is still readable, and
	 * the host is the one that decides when the process is gone.
	 */
	close(id?: string): void {
		const target = id ?? this.selected()?.meta.id;
		if (!target) return;
		const view = this.views.find((v) => v.meta.id === target);
		if (view?.external) {
			if (this.readOnly) {
				this.note("read-only: not closing", "warn");
				return;
			}
			// Hiding a terminal session only takes it out of this strip; its pi
			// process and its transcript are untouched.
			this.hide(target);
			this.selection = undefined;
			this.refresh();
			this.note(`hid “${this.labelFor(view)}” (it keeps running)`);
			return;
		}
		if (this.readOnly) {
			this.note("read-only: not closing", "warn");
			return;
		}
		if (view?.meta.status !== "closed") closeChat(this.dir, target, this.instanceId);
		this.hide(target);
		this.reader.forget(target);
		this.selection = undefined;
		this.refresh();
		this.note(`closed “${view ? this.labelFor(view) : target}”`);
	}

	/**
	 * Make sure a host exists. Called on start and whenever a chat is created, so
	 * the first message does not have to wait for a manual daemon start.
	 */
	async ensureHost(): Promise<void> {
		if (this.readOnly || this.disabled) return;
		if (this.hostRestart) {
			await this.hostRestart;
			return;
		}
		const state = await ensureHost(this.dir, {
			start: this.autoHost,
			version: this.version,
		});
		if (state === "failed") {
			this.hostProblem = "no chat host — run pi-dashboardd";
			this.note(this.hostProblem, "warn");
		} else {
			this.hostProblem = undefined;
		}
		this.host = hostIsLive(this.dir);
	}

	/** Stop and relaunch the chat daemon (`--restart-host`). */
	async restartChatHost(): Promise<void> {
		if (this.readOnly || this.disabled) return;
		if (this.hostRestart) return this.hostRestart;
		const task = (async () => {
			const state = await restartHost(this.dir, {
				start: true,
				version: this.version,
			});
			if (state === "failed") {
				this.hostProblem = "could not restart the chat host — run pi-dashboardd";
				this.note(this.hostProblem, "warn");
			} else {
				this.hostProblem = undefined;
				this.note(state === "restarted" ? "restarted the chat host" : "chat host ready");
			}
			this.host = hostIsLive(this.dir);
			this.refresh();
		})();
		this.hostRestart = task;
		try {
			await task;
		} finally {
			if (this.hostRestart === task) this.hostRestart = undefined;
		}
	}

	/** Re-check the host occasionally (it may have exited or been started). */
	maybeCheckHost(now = Date.now()): void {
		if (this.hostRestart) return;
		if (now - this.hostCheckAt < 5000) return;
		this.hostCheckAt = now;
		this.host = hostIsLive(this.dir);
		if (!this.host && !this.readOnly && this.autoHost) void this.ensureHost();
	}
}

/** How often /proc and pi's session directory are re-read. */
const EXTERNAL_SCAN_MS = 2500;

/** A pi session from another terminal, dressed as a ChatView. */
function externalView(session: ExternalSession): ChatView {
	const last = session.records[session.records.length - 1];
	const meta: ChatMeta = {
		v: CHAT_FORMAT_VERSION,
		id: session.id,
		name: session.name,
		cwd: session.cwd,
		provider: session.provider,
		model: session.model,
		status: session.status,
		statusSince: session.createdAt,
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		host: os.hostname(),
		hostPid: session.pid ?? 0,
		turns: session.turns,
		prompts: session.prompts,
		seq: last?.seq ?? 0,
		endedAt: session.status === "closed" ? session.updatedAt : undefined,
	};
	return {
		meta,
		tail: { offset: session.offset, start: 0, records: session.records, gap: false, hasEarlier: false },
		orphaned: false,
		ended: session.status === "closed",
		external: {
			kind: session.kind,
			pid: session.pid,
			tty: session.tty,
			sessionFile: session.sessionFile,
			startedMs: session.startedMs,
		},
	};
}

export function splitModel(spec: string | undefined): [string | undefined, string | undefined] {
	if (!spec) return [undefined, undefined];
	const trimmed = spec.trim();
	if (!trimmed) return [undefined, undefined];
	const slash = trimmed.indexOf("/");
	if (slash <= 0) return [undefined, trimmed];
	return [trimmed.slice(0, slash), trimmed.slice(slash + 1)];
}
