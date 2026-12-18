/**
 * The host daemon: one process that owns every open chat's `pi --mode rpc` child
 * and writes the conversation to disk as it happens.
 *
 * The dashboard never hosts a session itself, which is what makes several
 * dashboards — the machine's own screen, a tmux pane, an ssh window — able to
 * look at and drive the same conversations. They all read the same files and
 * write commands into the same inboxes; this process serialises them.
 *
 * Everything is injectable (spawn, clock, paths) so the whole lifecycle can be
 * tested with a fake child that emits scripted RPC events.
 */
import fs from "node:fs";
import os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import {
	type ChatCommand,
	type ChatExtension,
	type ChatMeta,
	type ChatRecord,
	type PromptBehavior,
	CHAT_FORMAT_VERSION,
	addOpenChat,
	appendRecord,
	ensureChatDir,
	hostIsLive,
	listChatIds,
	openChatsPath,
	readHiddenChats,
	readOpenChats,
	removeOpenChat,
	writeOpenChats,
	processAlive,
	parseContextUsage,
	readMeta,
	takeCommands,
	writeHostPresence,
	writeMeta,
	hostPath,
} from "./protocol.ts";
import { locatePi } from "./locate.ts";
import { formatSessionStats, harnessCommandsPath, routeSlashCommand, type SlashRoute } from "./commands.ts";
import {
	isQwen4Model,
	isQwen4ThinkingSetting,
	QWEN4_THINK_COMMAND,
	type Qwen4ThinkingSetting,
} from "./thinking.ts";
import { formatTokenSpeed, parseTokenSpeedStatus } from "../tokenspeed.ts";
import { stripAnsi } from "../text.ts";

export interface ChatHostOptions {
	dir: string;
	/** How often to look for inbox commands. */
	pollMs?: number;
	/** Exit when nothing has happened for this long. 0 disables. */
	idleExitMs?: number;
	/** Injectable for tests. */
	spawnImpl?: typeof spawn;
	piCommand?: string;
	version?: string;
	log?: (message: string) => void;
	/** Stop after this long whatever happens (tests, `--max-run`). */
	maxRunMs?: number;
	/** Working directory for chats that were created without one. */
	defaultCwd?: string;
	/** How often streaming text is flushed into meta.json. 0 = every delta. */
	metaFlushMs?: number;
}

interface Session {
	id: string;
	child: ChildProcess;
	meta: ChatMeta;
	buffer: string;
	streaming: boolean;
	/** Assistant text of the message currently being streamed. */
	live: string;
	thinking: string;
	/** The current assistant message already produced a record. */
	emitted: boolean;
	startedCalls: Map<string, number>;
	/** Commands to write once stdin is writable. */
	outbox: string[];
	metaDirtyAt: number;
	closed: boolean;
	/** Monotonic id source for RPC commands the host originates. */
	rpcSeq: number;
	/** Timing and sampled rates for the prompt currently being answered. */
	inference?: InferenceRun;
	/**
	 * Snapshot of the most recently completed run, kept AFTER `inference` is
	 * consumed. The live `inference` is cleared on the first `agent_end`, so
	 * without this the session's definitive end (close) could never report the
	 * run's stats — only a mid-run `agent_end` could. This makes the final
	 * stats line possible at close.
	 */
	lastRun?: InferenceRun;
	/**
	 * Slash commands the child's extensions registered, from RPC `get_commands`.
	 * `undefined` until pi answers, so a command typed during startup is passed
	 * through optimistically instead of being refused.
	 */
	harnessCommands?: Set<string>;
	/** Background `get_session_stats` requests whose responses must stay out of the transcript. */
	contextRequests: Set<string>;
	/**
	 * An idle prompt was written to `stream.jsonl` immediately; its pi
	 * `message_start` is still due, and must not create a second user record.
	 */
	recordedPrompt?: { text: string; at: number };
	/** Who sent queued prompts, so their later user record keeps the attribution. */
	promptOrigins: Array<{ text: string; by: string; at: number }>;
}

interface InferenceRun {
	startedAt: number;
	samples: number;
	sum: number;
	slowest: number;
	highest: number;
}

const LOG_MAX = 400;
/** Upper bound on the live reasoning preview written into meta.json. */
const LIVE_THINKING_MAX = 4000;
const TOOL_PREVIEW = 200;
const META_FLUSH_MS = 250;
const CLOSE_GRACE_MS = 3000;

function extensionNameFrom(info: Record<string, unknown>): string {
	const pathValue = typeof info.path === "string" ? info.path.trim() : "";
	const sourceValue = typeof info.source === "string" ? info.source.trim() : "";
	const origin = typeof info.origin === "string" ? info.origin : "";
	const raw = origin === "package" && sourceValue && sourceValue !== "auto" ? sourceValue : pathValue || sourceValue;
	if (!raw) return "extension";
	const parts = raw.replace(/[\\/]+$/, "").split(/[\\/]/);
	const base = parts.pop() ?? raw;
	let clean = base.replace(/\.(?:[cm]?[jt]sx?)$/i, "");
	// Package entrypoints are usually <package>/index.ts; name the package.
	if (clean === "index" && parts.length > 0) clean = parts.pop() ?? clean;
	return clean || "extension";
}

/** Turn pi's get_commands payload into the deduplicated plugin list per chat. */
export function extensionsFromGetCommands(data: unknown): ChatExtension[] {
	if (!data || typeof data !== "object") return [];
	const record = data as Record<string, unknown>;
	const out: ChatExtension[] = [];
	const find = (pathValue?: string, sourceValue?: string, name?: string): ChatExtension | undefined =>
		out.find(
			(entry) =>
				(pathValue !== undefined && entry.path === pathValue) ||
				(sourceValue !== undefined && sourceValue !== "auto" && entry.source === sourceValue) ||
				(name !== undefined && entry.name === name),
		);
	const add = (info: Record<string, unknown>, commandName?: string): void => {
		const pathValue = typeof info.path === "string" && info.path.trim() ? info.path.trim().slice(0, 500) : undefined;
		const sourceValue = typeof info.source === "string" && info.source.trim() ? info.source.trim().slice(0, 500) : undefined;
		const name = extensionNameFrom(info);
		let entry = find(pathValue, sourceValue, undefined);
		if (!entry) {
			entry = { name };
			out.push(entry);
		}
		if (pathValue && !entry.path) entry.path = pathValue;
		if (sourceValue && !entry.source) entry.source = sourceValue;
		const scope = typeof info.scope === "string" && info.scope.trim() ? info.scope.trim().slice(0, 40) : undefined;
		const origin = typeof info.origin === "string" && info.origin.trim() ? info.origin.trim().slice(0, 40) : undefined;
		if (scope && !entry.scope) entry.scope = scope;
		if (origin && !entry.origin) entry.origin = origin;
		if (commandName) {
			const commands = entry.commands ?? (entry.commands = []);
			if (!commands.includes(commandName) && commands.length < 50) commands.push(commandName);
		}
	};
	// Commands carry source metadata (package/source/scope) for the extension.
	if (Array.isArray(record.commands)) {
		for (const command of record.commands) {
			if (!command || typeof command !== "object") continue;
			const entry = command as Record<string, unknown>;
			if (entry.source !== "extension") continue;
			const info = entry.sourceInfo && typeof entry.sourceInfo === "object" ? (entry.sourceInfo as Record<string, unknown>) : {};
			const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim().slice(0, 80) : undefined;
			add(info, name);
		}
	}
	// Newer pi also returns every loaded extension path, including ones that
	// register no commands at all.
	if (Array.isArray(record.extensions)) {
		for (const item of record.extensions) {
			if (typeof item === "string" && item.trim()) add({ path: item.trim() });
			else if (item && typeof item === "object") add(item as Record<string, unknown>);
		}
	}
	out.sort((a, b) => a.name.localeCompare(b.name));
	return out;
}

/** Flatten a pi content value (string | block array) into plain text. */
export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const any = block as Record<string, unknown>;
		if (any.type === "text" && typeof any.text === "string") parts.push(any.text);
	}
	return parts.join("\n");
}

/** Flatten only the thinking blocks, for providers that do not stream them. */
export function contentThinking(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const any = block as Record<string, unknown>;
		if (any.type === "thinking" && typeof any.thinking === "string") parts.push(any.thinking);
	}
	return parts.join("\n");
}

/** One line that says what a tool call is doing, not its whole argument JSON. */
export function describeTool(name: string, args: unknown): string {
	const flat = (value: unknown, max = 120): string => {
		const text = typeof value === "string" ? value : JSON.stringify(value);
		const one = (text ?? "").replace(/\s+/g, " ").trim();
		return one.length > max ? `${one.slice(0, max - 1)}…` : one;
	};
	if (args && typeof args === "object") {
		const any = args as Record<string, unknown>;
		for (const key of ["command", "file_path", "path", "pattern", "url", "query", "prompt", "description"]) {
			if (typeof any[key] === "string") return flat(any[key]);
		}
	}
	if (args === undefined || args === null) return "";
	return flat(args);
}

export function previewText(text: string, max = TOOL_PREVIEW): string {
	const flat = text.replace(/\r/g, "").replace(/\n+/g, " ⏎ ").replace(/\s+/g, " ").trim();
	if (!flat) return "";
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** "12.4s" or "1m 12s", for the per-prompt inference summary. */
function formatInferenceDuration(ms: number): string {
	const seconds = Math.max(0, ms) / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m ${Math.round(seconds - minutes * 60)}s`;
}

/** A bare rate for the summary line: "1.2k", "300". */
function rateValue(tps: number): string {
	return formatTokenSpeed(tps)?.replace(/ tok\/s$/, "") ?? String(Math.round(tps));
}

/**
 * The "⏱ inference … · tok/s …" summary line for a completed run.
 *
 * Shared by the mid-run report (`agent_end`) and the final line emitted when
 * the session closes, so both stay byte-identical.
 */
function inferenceSummary(run: InferenceRun, now: number): string {
	const elapsed = formatInferenceDuration(now - run.startedAt);
	const bits = [`⏱ inference ${elapsed}`];
	if (run.samples > 0) {
		bits.push(
			`tok/s slowest ${rateValue(run.slowest)} · highest ${rateValue(run.highest)} · avg ${rateValue(run.sum / run.samples)}`,
		);
	} else {
		bits.push("tok/s not reported");
	}
	return bits.join(" · ");
}

interface ResolvedOptions {
	dir: string;
	pollMs: number;
	idleExitMs: number;
	spawnImpl: typeof spawn;
	piCommand: string;
	version: string;
	log: (message: string) => void;
	maxRunMs: number;
	defaultCwd: string;
	metaFlushMs: number;
}

export class ChatHost {
	private readonly opts: ResolvedOptions;
	private readonly sessions = new Map<string, Session>();
	private timer: ReturnType<typeof setInterval> | undefined;
	private presenceTimer: ReturnType<typeof setInterval> | undefined;
	private startedAt = Date.now();
	private lastActivity = Date.now();
	private stopped = false;
	private exitCode = 0;
	private resolveRun: ((code: number) => void) | undefined;
	/** Chats we have been asked to open but whose meta was not readable yet. */
	private readonly known = new Set<string>();

	constructor(options: ChatHostOptions) {
		this.opts = {
			dir: options.dir,
			pollMs: options.pollMs ?? 100,
			idleExitMs: options.idleExitMs ?? 30 * 60 * 1000,
			spawnImpl: options.spawnImpl ?? spawn,
			piCommand: options.piCommand ?? locatePi().command,
			version: options.version ?? "?",
			log: options.log ?? (() => {}),
			maxRunMs: options.maxRunMs ?? 0,
			defaultCwd: options.defaultCwd ?? process.cwd(),
			metaFlushMs: options.metaFlushMs ?? META_FLUSH_MS,
		};
	}

	get dir(): string {
		return this.opts.dir;
	}

	/** Number of live pi children, for tests and the shutdown message. */
	get childCount(): number {
		return this.sessions.size;
	}

	// --- lifecycle ----------------------------------------------------------

	/**
	 * Take the lock and serve until stopped. Returns an exit code: 0 for a clean
	 * stop or "another host is already running", 1 for a failure to start.
	 */
	async run(): Promise<number> {
		const other = hostIsLive(this.opts.dir);
		if (other && other.pid !== process.pid) {
			this.opts.log(`host already running (pid ${other.pid})`);
			return 0;
		}

		fs.mkdirSync(this.opts.dir, { recursive: true, mode: 0o700 });
		this.writePresence();
		// Deliberately not unref'd: staying alive is the daemon's job. With only
		// unref'd timers the event loop empties between polls and Node exits the
		// process ("unsettled top-level await") a few milliseconds after start.
		this.presenceTimer = setInterval(() => this.writePresence(), 3000);

		// Adopt chats whose host died: their status is a lie until we own them.
		for (const id of listChatIds(this.opts.dir)) this.known.add(id);

		// Reopen every chat that was open when the previous host stopped or died.
		this.restoreOpenChats();

		this.timer = setInterval(() => this.poll(), this.opts.pollMs);

		const onSignal = (): void => this.stop("signal");
		process.once("SIGINT", onSignal);
		process.once("SIGTERM", onSignal);

		if (this.opts.maxRunMs > 0) {
			const t = setTimeout(() => this.stop("max-run"), this.opts.maxRunMs);
			t.unref?.();
		}

		// The resolver must exist before the first poll: polling can stop the host
		// (idle exit, a dead lock owner), and a promise created afterwards would
		// never settle — the process would sit there with only unref'd timers.
		const done = new Promise<number>((resolve) => {
			this.resolveRun = resolve;
		});

		this.poll();
		if (this.stopped) return this.exitCode;

		const code = await done;

		process.removeListener("SIGINT", onSignal);
		process.removeListener("SIGTERM", onSignal);
		return code;
	}

	stop(reason = "stop"): void {
		if (this.stopped) return;
		this.stopped = true;
		for (const timer of [this.timer, this.presenceTimer]) if (timer) clearInterval(timer);
		this.timer = undefined;
		this.presenceTimer = undefined;

		for (const session of this.sessions.values()) {
			session.meta.pending = undefined;
			session.promptOrigins = [];
			this.note(session, "warn", `host ${reason}: chat suspended (the conversation is kept)`);
			session.meta.status = "closed";
			session.meta.statusSince = new Date().toISOString();
			session.meta.endedAt = session.meta.statusSince;
			session.live = "";
			session.thinking = "";
			this.flushMeta(session, true);
			this.closeSession(session, `host ${reason}`, true);
		}
		this.sessions.clear();

		try {
			const presence = JSON.parse(fs.readFileSync(hostPath(this.opts.dir), "utf8"));
			if (presence?.pid === process.pid) fs.unlinkSync(hostPath(this.opts.dir));
		} catch {
			/* the lock is already gone */
		}

		this.resolveRun?.(this.exitCode);
		this.resolveRun = undefined;
	}

	private writePresence(): void {
		try {
			writeHostPresence(this.opts.dir, {
				pid: process.pid,
				startedAt: new Date(this.startedAt).toISOString(),
				version: this.opts.version,
				chats: [...this.sessions.keys()],
			});
		} catch (err: any) {
			this.opts.log(`cannot write host lock: ${err?.message ?? err}`);
		}
	}

	// --- inbox --------------------------------------------------------------

	/** One pass: consume every command, then flush throttled meta writes. */
	poll(): void {
		if (this.stopped) return;
		for (const id of listChatIds(this.opts.dir)) {
			const commands = takeCommands(this.opts.dir, id);
			for (const command of commands) {
				this.lastActivity = Date.now();
				try {
					this.handleCommand(command);
				} catch (err: any) {
					this.opts.log(`command ${command.cmd} for ${id} failed: ${err?.message ?? err}`);
				}
			}
			const session = this.sessions.get(id);
			if (session) this.flushMeta(session, false);
		}
		this.reapDeadChats();
		if (this.opts.idleExitMs > 0 && this.sessions.size === 0 && Date.now() - this.lastActivity > this.opts.idleExitMs) {
			this.opts.log("idle: no chats, exiting");
			this.stop("idle");
		}
	}

	private handleCommand(command: ChatCommand): void {
		switch (command.cmd) {
			case "open":
				this.openChat(command);
				return;
			case "prompt":
				this.prompt(command.chatId, command.text, command.by, command.behavior);
				return;
			case "abort":
				this.abort(command.chatId, command.by);
				return;
			case "model":
				this.changeModel(command.chatId, command.provider, command.model, command.by);
				return;
			case "thinking":
				this.changeThinking(command.chatId, command.level, command.by);
				return;
			case "close":
				this.closeChat(command.chatId, command.by);
				return;
			case "rename": {
				const session = this.sessions.get(command.chatId);
				const meta = session?.meta ?? readMeta(this.opts.dir, command.chatId);
				if (meta) {
					meta.name = command.name.slice(0, 60);
					meta.updatedAt = new Date().toISOString();
					if (session) this.flushMeta(session, true);
					else writeMeta(this.opts.dir, meta);
				}
				return;
			}
			default:
				return;
		}
	}

	private restoreOpenChats(): void {
		let cached = readOpenChats(this.opts.dir);
		const hidden = readHiddenChats(this.opts.dir);
		if (!fs.existsSync(openChatsPath(this.opts.dir))) {
			// Upgrade path: hosts before the cache existed did not write it. Seed
			// from the chats that still look open (not closed, not hidden).
			cached = [];
			for (const id of listChatIds(this.opts.dir)) {
				if (hidden[id] !== undefined) continue;
				const meta = readMeta(this.opts.dir, id);
				if (meta && meta.status !== "closed") cached.push(id);
			}
			if (cached.length > 0) writeOpenChats(this.opts.dir, cached);
		}
		if (cached.length === 0) return;
		for (const id of cached) {
			if (this.sessions.has(id)) continue;
			if (hidden[id] !== undefined) {
				// A hidden tab was closed outside the normal close path; do not resurrect it.
				removeOpenChat(this.opts.dir, id);
				continue;
			}
			const meta = readMeta(this.opts.dir, id);
			if (!meta) {
				removeOpenChat(this.opts.dir, id);
				continue;
			}
			const now = new Date().toISOString();
			meta.status = "starting";
			meta.statusSince = now;
			meta.updatedAt = now;
			meta.hostPid = process.pid;
			meta.piPid = undefined;
			meta.endedAt = undefined;
			meta.pending = undefined;
			meta.lastError = undefined;
			if (meta.resumeFile && !fs.existsSync(meta.resumeFile)) meta.resumeFile = undefined;
			if (!fs.existsSync(meta.cwd)) meta.cwd = this.opts.defaultCwd;
			this.spawnSession(meta);
		}
	}

	private openChat(command: Extract<ChatCommand, { cmd: "open" }>): void {
		if (this.sessions.has(command.chatId)) return;
		let meta = readMeta(this.opts.dir, command.chatId);
		if (!meta) {
			const now = new Date().toISOString();
			meta = {
				v: CHAT_FORMAT_VERSION,
				id: command.chatId,
				name: command.name ?? command.chatId,
				cwd: command.cwd || this.opts.defaultCwd,
				status: "starting",
				statusSince: now,
				createdAt: now,
				updatedAt: now,
				host: os.hostname(),
				hostPid: process.pid,
				turns: 0,
				prompts: 0,
				seq: 0,
			};
			ensureChatDir(this.opts.dir, command.chatId);
			writeMeta(this.opts.dir, meta);
		}
		meta.provider = command.provider ?? meta.provider;
		meta.model = command.model ?? meta.model;
		meta.thinking = command.thinking ?? meta.thinking;
		meta.resumeFile = command.resumeFile ?? meta.resumeFile;
		meta.resumedFrom = command.resumedFrom ?? meta.resumedFrom;
		// A new child has no queued messages: pending entries from a dead host are stale.
		meta.pending = undefined;
		meta.hostPid = process.pid;
		if (!fs.existsSync(meta.cwd)) meta.cwd = this.opts.defaultCwd;
		addOpenChat(this.opts.dir, command.chatId);
		this.spawnSession(meta);
	}

	private spawnSession(meta: ChatMeta): void {
		let args: string[];
		if (meta.resumeFile) {
			// Resuming pi's own session file keeps a single writer and the full
			// history. The session restores its model/thinking itself, so do not
			// override them with whatever the tab was displaying.
			if (!fs.existsSync(meta.resumeFile)) {
				this.setStatus(undefined, meta.id, "error", `cannot resume: session file is gone: ${meta.resumeFile}`);
				return;
			}
			args = ["--mode", "rpc", "--session", meta.resumeFile];
		} else {
			// Let pi persist a real session file. `--no-session` made the chat
			// ephemeral: closing it (or replacing the host) left nothing to resume,
			// even though the dashboard transcript survived. `get_state` reports
			// the resulting `sessionFile`, which becomes meta.resumeFile.
			args = ["--mode", "rpc"];
			if (meta.provider && meta.model) args.push("--provider", meta.provider, "--model", meta.model);
			if (meta.thinking) args.push("--thinking", meta.thinking);
		}
		// RPC has no built-in slash-command dispatch (`/reload` and friends are
		// TUI-only). This extension registers them as extension commands, which
		// RPC `prompt` does execute, so they never reach the model.
		args.push("--extension", harnessCommandsPath());

		let child: ChildProcess;
		try {
			child = this.opts.spawnImpl(this.opts.piCommand, args, {
				cwd: meta.cwd,
				stdio: ["pipe", "pipe", "pipe"],
				env: { ...process.env, PI_DASHBOARD_CHAT: meta.id },
			});
		} catch (err: any) {
			this.setStatus(undefined, meta.id, "error", `cannot start ${this.opts.piCommand}: ${err?.message ?? err}`);
			return;
		}

		const session: Session = {
			id: meta.id,
			child,
			meta: {
				...meta,
				hostPid: process.pid,
				piPid: child.pid,
				status: "starting",
				statusSince: new Date().toISOString(),
			},
			buffer: "",
			streaming: false,
			live: "",
			thinking: "",
			emitted: false,
			startedCalls: new Map(),
			recordedPrompt: undefined,
			promptOrigins: [],
			outbox: [],
			metaDirtyAt: 0,
			closed: false,
			rpcSeq: 0,
			contextRequests: new Set(),
		};
		this.sessions.set(meta.id, session);
		this.known.add(meta.id);
		this.note(session, "info", `started pi (pid ${child.pid ?? "?"}) in ${meta.cwd}`);

		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => this.onStdout(session, chunk));
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			const text = previewText(chunk, 200);
			if (text) this.opts.log(`pi ${session.id} stderr: ${text}`);
		});
		child.on("error", (err) => {
			this.note(session, "error", `pi failed: ${err.message}`);
			this.setStatus(session, session.id, "error", err.message);
		});
		child.on("exit", (code, signal) => this.onExit(session, code, signal));

		// Learn the model the chat actually runs, rather than the one we asked for,
		// and which slash commands its extensions expose.
		this.send(session, { id: "state-1", type: "get_state" });
		this.send(session, { id: "commands-1", type: "get_commands" });
		for (const line of session.outbox.splice(0)) this.write(session, line);
		this.flushMeta(session, true);
	}

	private onExit(session: Session, code: number | null, signal: string | null): void {
		if (session.closed) return;
		session.closed = true;
		this.sessions.delete(session.id);
		// The child ended on its own: the chat is no longer open.
		removeOpenChat(this.opts.dir, session.id);
		const how = signal ? `signal ${signal}` : `code ${code ?? "?"}`;
		this.note(session, code === 0 ? "info" : "error", `pi exited (${how})`);
		// The definitive end of the session: print the final stats line from the
		// retained run snapshot, as the last record, so inference time + tok/s are
		// always visible at close (not only at the mid-run agent_end).
		this.emitFinalStats(session);
		this.setStatus(session, session.id, "closed", undefined);
		session.meta.endedAt = new Date().toISOString();
		this.flushMeta(session, true);
	}

	/**
	 * Print the final inference-stats line when the session closes.
	 *
	 * `agent_end` already reports the run when it completes, but the session can
	 * end (pi exits) long after that, with the stats line buried under later
	 * records. This re-reports from the retained `lastRun` snapshot at close so
	 * the numbers are the last thing in the transcript. No-op when no run ever
	 * completed.
	 */
	private emitFinalStats(session: Session): void {
		if (!session.lastRun) return;
		this.note(session, "info", inferenceSummary(session.lastRun, Date.now()));
	}

	// --- commands -----------------------------------------------------------

	private prompt(id: string, text: string, by: string, behavior?: PromptBehavior): void {
		const session = this.sessions.get(id);
		if (!session) {
			this.noteToFile(id, "warn", "prompt ignored: this chat has no live session (open it again)");
			return;
		}
		// Built-in slash commands are not prompts: route them to the RPC operation
		// that performs the action, or to the harness extension that has it.
		const route = routeSlashCommand(text);
		if (route && this.applySlashRoute(session, route)) return;
		// A prompt sent while pi is working is queued in pi and must not enter the
		// transcript yet. It is shown in `meta.pending` and becomes a user record
		// only when pi emits the `message_start` that actually delivers it.
		const processing =
			session.streaming || session.meta.status === "busy" || Boolean(session.meta.pending);
		if (!processing) {
			session.inference = { startedAt: Date.now(), samples: 0, sum: 0, slowest: Infinity, highest: 0 };
			this.pushRecord(session, { k: "user", text, by });
			session.meta.prompts += 1;
			session.recordedPrompt = { text, at: Date.now() };
		} else {
			// Keep `recordedPrompt`: an idle prompt written a moment ago may still be
			// waiting for its message_start even though this second prompt is queued.
			session.promptOrigins.push({ text, by, at: Date.now() });
			if (session.promptOrigins.length > 32) session.promptOrigins.shift();
		}
		const command: Record<string, unknown> = {
			id: this.rpcId(session, "prompt"),
			type: "prompt",
			message: text,
		};
		// A prompt sent while pi is working has to say how it joins the run:
		// `steer` for the same keystroke pi's TUI uses (Enter while streaming),
		// `followUp` for the queued Alt+Enter variant. pi rejects a prompt during
		// streaming that omits this, so the decision must not depend only on the
		// message events we happen to have seen: a chat that is busy but has not
		// emitted its first message yet is already streaming inside pi.
		if (processing) command.streamingBehavior = behavior ?? "steer";
		this.send(session, command);
		this.setStatus(session, id, "busy", undefined);
		this.flushMeta(session, true);
	}

	/** Mirror pi's pending steering/follow-up queues into meta for every dashboard. */
	private setPending(session: Session, steering: string[], followUp: string[]): void {
		const clean = (list: string[]): string[] =>
			list.map((text) => text.replace(/\r/g, "").trim()).filter(Boolean).slice(0, 16);
		const nextSteering = clean(steering);
		const nextFollowUp = clean(followUp);
		const prior = session.meta.pending;
		if (nextSteering.length === 0 && nextFollowUp.length === 0) {
			if (!prior) return;
			session.meta.pending = undefined;
		} else if (
			prior &&
			prior.steering.length === nextSteering.length &&
			prior.followUp.length === nextFollowUp.length &&
			prior.steering.every((text, i) => text === nextSteering[i]) &&
			prior.followUp.every((text, i) => text === nextFollowUp[i])
		) {
			return;
		} else {
			session.meta.pending = { steering: nextSteering, followUp: nextFollowUp, updatedAt: new Date().toISOString() };
		}
		this.flushMeta(session, true);
	}

	/** Consume the sender recorded for a queued prompt that pi just delivered. */
	private takePromptOrigin(session: Session, text: string): string | undefined {
		const cutoff = Date.now() - 5 * 60_000;
		session.promptOrigins = session.promptOrigins.filter((entry) => entry.at >= cutoff);
		const exact = session.promptOrigins.findIndex((entry) => entry.text === text);
		if (exact >= 0) return session.promptOrigins.splice(exact, 1)[0]!.by;
		// Prompt templates may expand between the command and pi's queue.
		if (session.promptOrigins.length === 1) return session.promptOrigins.shift()!.by;
		return undefined;
	}

	/** The delivery event can race the queue_update; remove the text defensively. */
	private removePendingText(session: Session, text: string): void {
		const pending = session.meta.pending;
		if (!pending) return;
		// Remove one occurrence, not every duplicate: two identical queued prompts
		// are two separate queue entries.
		let removed = false;
		const once = (list: string[]): string[] => {
			if (removed) return list;
			const index = list.indexOf(text);
			if (index < 0) return list;
			removed = true;
			return [...list.slice(0, index), ...list.slice(index + 1)];
		};
		const steering = once(pending.steering);
		const followUp = once(pending.followUp);
		if (!removed) return;
		session.meta.pending =
			steering.length === 0 && followUp.length === 0
				? undefined
				: { steering, followUp, updatedAt: new Date().toISOString() };
	}

	/**
	 * Perform one routed slash command. Returns true when the line was consumed
	 * and must not become a user prompt. Anything else goes to pi unchanged.
	 */
	private applySlashRoute(session: Session, route: SlashRoute): boolean {
		switch (route.kind) {
			case "note":
				this.note(session, route.level, route.text);
				return true;

			case "close":
				this.note(session, "info", route.note);
				this.closeChat(session.id, "dashboard");
				return true;

			case "harness": {
				// Once pi has listed its commands, refuse rather than send a command
				// the child cannot execute (an old child, or a failed extension load).
				if (session.harnessCommands && !session.harnessCommands.has(route.name)) {
					this.note(session, "warn", `/${route.name} is not available: this chat's pi did not load the dashboard command extension`);
					return true;
				}
				this.note(session, "info", route.note);
				// RPC `prompt` executes registered extension commands before any model
				// call, so the text is handled by the harness, not fed to the LLM.
				this.send(session, { id: this.rpcId(session, "command"), type: "prompt", message: route.raw });
				this.flushMeta(session, true);
				return true;
			}

			case "rpc":
				if (route.note) this.note(session, "info", route.note);
				this.send(session, { id: this.rpcId(session, String(route.command.type ?? "command")), ...route.command });
				this.flushMeta(session, true);
				return true;
		}
	}

	private rpcId(session: Session, prefix: string): string {
		session.rpcSeq += 1;
		return `${prefix}-${session.rpcSeq}`;
	}

	/** Ask pi for context occupancy without adding a transcript note. */
	private requestContextUsage(session: Session): void {
		if (session.closed) return;
		// A dead child should not grow the pending set forever.
		if (session.contextRequests.size > 16) session.contextRequests.clear();
		const id = this.rpcId(session, "context");
		session.contextRequests.add(id);
		this.send(session, { id, type: "get_session_stats" });
	}

	/** Keep the static window visible even before the first usage response. */
	private updateContextWindow(session: Session, raw: unknown): void {
		if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return;
		const prior = session.meta.contextUsage;
		const sameWindow = prior?.contextWindow === raw;
		session.meta.contextUsage = {
			tokens: sameWindow ? (prior?.tokens ?? null) : null,
			contextWindow: raw,
			percent: sameWindow ? (prior?.percent ?? null) : null,
		};
	}

	/**
	 * Send the Qwen4 level to the extension command in this chat's own pi child.
	 * Extension commands execute immediately (even mid-stream) and never become
	 * a user prompt, so this is safe to send without adding transcript noise.
	 */
	private changeThinking(id: string, setting: Qwen4ThinkingSetting, by: string): void {
		const session = this.sessions.get(id);
		if (!session) {
			this.noteToFile(id, "warn", "thinking change ignored: this chat has no live session (open it again)");
			return;
		}
		if (!isQwen4ThinkingSetting(setting)) {
			this.note(session, "warn", "thinking change ignored: unknown Qwen4 level");
			return;
		}
		if (!isQwen4Model(session.meta.model)) {
			this.note(session, "warn", "qwen4-think: the active model is not Qwen4");
			return;
		}
		if (!session.harnessCommands) {
			this.note(session, "warn", "qwen4-think: pi has not reported its commands yet; try again in a moment");
			return;
		}
		if (!session.harnessCommands.has(QWEN4_THINK_COMMAND)) {
			this.note(
				session,
				"warn",
				"qwen4-think: the pi-qwen4-thinking extension is not loaded in this chat (restart the chat after installing it)",
			);
			return;
		}
		this.opts.log(`${id}: ${by || "someone"} set qwen4 thinking to ${setting}`);
		this.send(session, {
			id: this.rpcId(session, "thinking"),
			type: "prompt",
			message: `/${QWEN4_THINK_COMMAND} ${setting}`,
		});
	}

	/** Ask pi itself to switch model; meta follows the response, not the request. */
	private changeModel(id: string, provider: string, model: string, by: string): void {
		const session = this.sessions.get(id);
		if (!session) {
			this.noteToFile(id, "warn", "model change ignored: this chat has no live session (open it again)");
			return;
		}
		if (!provider || !model) return;
		this.send(session, { id: `model-${session.meta.seq}`, type: "set_model", provider, modelId: model });
		this.note(session, "info", `${by || "someone"} switched the model to ${provider}/${model}`);
	}

	private abort(id: string, by: string): void {
		const session = this.sessions.get(id);
		if (!session) {
			this.noteToFile(id, "warn", `abort ignored: no live session for ${id}`);
			return;
		}
		this.send(session, { id: `abort-${session.meta.seq}`, type: "abort" });
		this.note(session, "warn", `aborted by ${by || "someone"}`);
		session.live = "";
		session.thinking = "";
		this.flushMeta(session, true);
	}

	private closeChat(id: string, by: string): void {
		removeOpenChat(this.opts.dir, id);
		const session = this.sessions.get(id);
		if (!session) {
			const meta = readMeta(this.opts.dir, id);
			if (meta && meta.status !== "closed") {
				meta.status = "closed";
				meta.statusSince = new Date().toISOString();
				meta.endedAt = meta.statusSince;
				meta.updatedAt = meta.statusSince;
				writeMeta(this.opts.dir, meta);
			}
			return;
		}
		this.note(session, "info", `closed by ${by || "someone"}`);
		this.closeSession(session, "closed", false);
		this.sessions.delete(id);
		session.meta.pending = undefined;
		session.promptOrigins = [];
		this.setStatus(session, id, "closed", undefined);
		session.meta.endedAt = new Date().toISOString();
		this.flushMeta(session, true);
	}

	private closeSession(session: Session, why: string, immediate: boolean): void {
		if (session.closed) return;
		session.closed = true;
		try {
			session.child.stdin?.end();
		} catch {
			/* already gone */
		}
		const child = session.child;
		if (immediate) {
			try {
				child.kill("SIGTERM");
			} catch {
				/* already gone */
			}
			return;
		}
		const timer = setTimeout(() => {
			try {
				child.kill("SIGTERM");
			} catch {
				/* already gone */
			}
		}, CLOSE_GRACE_MS);
		timer.unref?.();
		this.opts.log(`${session.id}: ${why}, closing after grace`);
	}

	// --- pi stdout ----------------------------------------------------------

	private onStdout(session: Session, chunk: string): void {
		session.buffer += chunk;
		// JSONL: split on LF only. A stray CRLF is tolerated; U+2028 inside a
		// string is data, not a boundary, which is why readline is not used here.
		let index: number;
		while ((index = session.buffer.indexOf("\n")) >= 0) {
			const line = session.buffer.slice(0, index).replace(/\r$/, "");
			session.buffer = session.buffer.slice(index + 1);
			if (!line.trim()) continue;
			let record: any;
			try {
				record = JSON.parse(line);
			} catch {
				this.opts.log(`pi ${session.id}: unparsable line`);
				continue;
			}
			try {
				this.onEvent(session, record);
			} catch (err: any) {
				this.opts.log(`pi ${session.id}: event failed: ${err?.message ?? err}`);
			}
		}
	}

	private onEvent(session: Session, event: any): void {
		const type = String(event?.type ?? "");
		switch (type) {
			case "agent_start":
				this.setStatus(session, session.id, "busy", undefined);
				return;

			case "agent_end": {
				// RPC mode names this `agent_end` (not the extension-level
				// `agent_settled`). Missing it left every chat "working" forever after
				// its first run, even while the session sat idle at its prompt.
				const text = session.live.trim();
				const thinking = session.thinking.trim();
				// Clear the live copy before the record is appended: pushRecord flushes
				// meta, and a stale liveThinking would make the dashboard show the same
				// trace twice.
				session.live = "";
				session.thinking = "";
				if (text || thinking) {
					this.pushRecord(session, {
						k: "assistant",
						text: text || undefined,
						thinking: thinking || undefined,
					});
				}
				// The final response is on disk; report the run's wall time and the
				// rates sampled from the tokens-per-second extension during it.
				const run = session.inference;
				if (run) {
					// Retain a snapshot so the session's close can still print a final
					// line even though the live `inference` is about to be consumed.
					session.lastRun = run;
					session.inference = undefined;
					this.note(session, "info", inferenceSummary(run, Date.now()));
				}
				session.streaming = false;
				session.meta.turns += 1;
				const aborted = Boolean(event?.aborted) || session.meta.status === "aborted";
				const status = aborted ? "aborted" : session.meta.status === "error" ? "error" : "idle";
				this.setStatus(session, session.id, status, undefined);
				this.requestContextUsage(session);
				return;
			}

			case "message_start": {
				if (event?.message?.role === "assistant") {
					session.emitted = false;
					session.live = "";
					session.thinking = "";
					session.streaming = true;
					return;
				}
				if (event?.message?.role === "user") {
					const text = contentText(event.message.content).trim();
					if (!text) return;
					// An idle prompt was already written when it was sent. This event is
					// that message finally starting, not a second prompt.
					const recorded = session.recordedPrompt;
					if (recorded && Date.now() - recorded.at <= 15_000) {
						session.recordedPrompt = undefined;
						return;
					}
					session.recordedPrompt = undefined;
					const by = this.takePromptOrigin(session, text) ?? "dashboard";
					this.pushRecord(session, { k: "user", text, by });
					session.meta.prompts += 1;
					this.removePendingText(session, text);
					this.flushMeta(session, true);
				}
				return;
			}

			case "message_update": {
				const update = event?.assistantMessageEvent;
				const kind = String(update?.type ?? "");
				if (kind === "text_delta" && typeof update.delta === "string") {
					session.live += update.delta;
					session.streaming = true;
					this.flushMeta(session, false);
					return;
				}
				if (kind === "text_end") {
					const text = (
						typeof update.content === "string" ? update.content : contentText(update.content) || session.live
					).trim();
					const thinking = (session.thinking || contentThinking(update.content)).trim();
					// The reasoning now lives in the record; clear the live fields first so
					// pushRecord's flush does not write the same trace back into meta.
					session.live = "";
					session.thinking = "";
					this.pushRecord(session, {
						k: "assistant",
						text,
						thinking: thinking || undefined,
					});
					session.emitted = true;
					return;
				}
				if (kind === "thinking_delta" && typeof update.delta === "string") {
					session.thinking += update.delta;
					this.flushMeta(session, false);
					return;
				}
				if (kind === "thinking_end") {
					session.thinking =
						typeof update.content === "string"
							? update.content
							: contentThinking(update.content) || session.thinking;
					this.flushMeta(session, false);
					return;
				}
				return;
			}

			case "message_end": {
				const message = event?.message;
				if (message?.role === "assistant") {
					const stop = String(message.stopReason ?? "");
					if (stop === "error" || stop === "aborted") {
						const text = String(message.errorMessage ?? stop);
						session.meta.lastError = text.slice(0, LOG_MAX);
						this.note(session, stop === "aborted" ? "warn" : "error", session.meta.lastError);
						this.setStatus(session, session.id, stop === "aborted" ? "aborted" : "error", session.meta.lastError);
					} else if (!session.emitted) {
						// Providers that do not stream still produce one text block; a provider
						// that streamed and then omitted the content still has the deltas. A
						// thinking-only message (reasoning followed straight by a tool call)
						// has no text at all, so it still needs a record or the trace is lost.
						const text = (contentText(message.content) || session.live).trim();
						const thinking = (session.thinking || contentThinking(message.content)).trim();
						session.live = "";
						session.thinking = "";
						if (text || thinking) {
							this.pushRecord(session, {
								k: "assistant",
								text: text || undefined,
								thinking: thinking || undefined,
							});
						}
					}
					session.emitted = false;
					session.live = "";
					session.thinking = "";
					this.flushMeta(session, true);
				}
				return;
			}

			case "tool_execution_start": {
				const id = String(event.toolCallId ?? "");
				const name = String(event.toolName ?? "tool");
				session.startedCalls.set(id, Date.now());
				this.pushRecord(session, { k: "tool", id, name, args: describeTool(name, event.args), status: "start" });
				return;
			}

			case "tool_execution_end": {
				const id = String(event.toolCallId ?? "");
				const started = session.startedCalls.get(id);
				session.startedCalls.delete(id);
				const name = String(event.toolName ?? "tool");
				const durationMs =
					typeof event.durationMs === "number" ? event.durationMs : started ? Date.now() - started : undefined;
				this.pushRecord(session, {
					k: "tool",
					id,
					name,
					status: "end",
					isError: Boolean(event.isError),
					durationMs,
					// RPC wraps the tool output as `result.content` (the same shape a
					// toolResult message uses), not as a bare content array.
					result: previewText(contentText(event?.result?.content ?? event?.result)),
				});
				return;
			}

			case "session_info_changed": {
				if (typeof event.name === "string" && event.name.trim()) {
					session.meta.name = event.name.trim().slice(0, 60);
					this.flushMeta(session, true);
				}
				return;
			}

			case "thinking_level_changed": {
				if (typeof event.level === "string") {
					session.meta.thinking = event.level;
					this.flushMeta(session, true);
				}
				return;
			}

			case "queue_update": {
				const list = (value: unknown): string[] =>
					Array.isArray(value)
						? value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
						: [];
				this.setPending(session, list(event?.steering), list(event?.followUp));
				return;
			}

			case "compaction_start":
				this.note(session, "info", `compacting (${event.reason ?? "auto"})…`);
				return;

			case "compaction_end":
				this.note(
					session,
					event.aborted || event.errorMessage ? "warn" : "info",
					event.errorMessage ? `compaction failed: ${event.errorMessage}` : event.aborted ? "compaction aborted" : "compacted",
				);
				// After compaction pi reports tokens/percent as null until the next
				// assistant response; refresh now so stale pre-compaction numbers go.
				this.requestContextUsage(session);
				return;

			case "auto_retry_start":
				this.note(session, "warn", `retrying (${event.attempt}/${event.maxAttempts}): ${previewText(String(event.errorMessage ?? ""), 120)}`);
				return;

			case "extension_error":
				this.note(session, "error", `extension ${event.extensionPath} failed on ${event.event}: ${previewText(String(event.error ?? ""), 120)}`);
				return;

			case "extension_ui_request": {
				// RPC mode forwards `ctx.ui.notify` as a fire-and-forget request. In a
				// dashboard there is no toast area, so a notification becomes a note in
				// the transcript (the bundled reload command reports completion this
				// way).
				if (event?.method === "notify") {
					const text = stripAnsi(String(event.message ?? "")).replace(/\s+/g, " ").trim();
					if (text) {
						const type = String(event.notifyType ?? "");
						const level = type === "error" ? "error" : type === "warning" || type === "warn" ? "warn" : "info";
						this.note(session, level, text.slice(0, LOG_MAX));
					}
					return;
				}
				// RPC mode forwards `ctx.ui.setStatus` as a fire-and-forget request.
				// Keep it in meta so every dashboard can show live extension state —
				// notably the tokens-per-second plugin's footer entry.
				if (event?.method !== "setStatus") return;
				const key = typeof event.statusKey === "string" ? event.statusKey.trim().slice(0, 80) : "";
				if (!key) return;
				const text =
					typeof event.statusText === "string"
						? stripAnsi(event.statusText).replace(/\s+/g, " ").trim().slice(0, 200)
						: "";
				const statuses = session.meta.extensionStatuses ?? {};
				if (statuses[key] === text) return;
				// Fold the tokens-per-second plugin's live/final rates into the run's
				// min/max/average. Text that has no number ("⚡ …") is ignored.
				if (text && key === "tokens-per-second" && session.inference) {
					const tps = parseTokenSpeedStatus(text);
					if (tps !== undefined) {
						const run = session.inference;
						run.samples += 1;
						run.sum += tps;
						if (tps < run.slowest) run.slowest = tps;
						if (tps > run.highest) run.highest = tps;
					}
				}
				if (text) {
					if (!(key in statuses) && Object.keys(statuses).length >= 16) return;
					statuses[key] = text;
					session.meta.extensionStatuses = statuses;
				} else {
					delete statuses[key];
					session.meta.extensionStatuses = Object.keys(statuses).length > 0 ? statuses : undefined;
				}
				// Live speed arrives every ~120 ms; write through so all dashboards see
				// the same number without waiting for the next transcript line.
				this.flushMeta(session, true);
				return;
			}

			case "response": {
				if (event.command === "get_state" && event.success && event.data) {
					const data = event.data;
					if (typeof data.model?.id === "string") session.meta.model = data.model.id;
					if (typeof data.model?.provider === "string") session.meta.provider = data.model.provider;
					this.updateContextWindow(session, data.model?.contextWindow);
					if (typeof data.thinkingLevel === "string") session.meta.thinking = data.thinkingLevel;
					// pi is authoritative about whether a run is in flight. Adopting it
					// covers a host that attached to a chat mid-run, where no
					// message_start was seen and a second prompt would otherwise be sent
					// without a streamingBehavior and be rejected.
					if (typeof data.isStreaming === "boolean") session.streaming = data.isStreaming;
					if (typeof data.sessionName === "string" && data.sessionName.trim()) session.meta.name = data.sessionName.trim();
					// `/new` and `/clone` rebind pi to another session file; keep the
					// chat's resume pointer truthful so a later open resumes the right one.
					// Only ever overwrite it when pi reports a path: an older RPC omits
					// `sessionFile`, which must not erase a valid resume pointer.
					if (typeof data.sessionFile === "string" && data.sessionFile) session.meta.resumeFile = data.sessionFile;
					// get_state is pi confirming it is alive. A chat with no prompt
					// (notably an old session resumed with R) is idle now, not starting.
					if (session.meta.status === "starting") {
						this.setStatus(session, session.id, "idle", undefined);
					} else {
						this.flushMeta(session, true);
					}
					this.requestContextUsage(session);
					return;
				}
				if (event.command === "get_commands" && event.success && event.data) {
					if (Array.isArray((event.data as any).commands)) {
						const names = ((event.data as any).commands as unknown[])
							.map((entry) => (entry && typeof (entry as any).name === "string" ? String((entry as any).name) : ""))
							.filter((name) => name !== "");
						session.harnessCommands = new Set(names);
					}
					const extensions = extensionsFromGetCommands(event.data);
					session.meta.extensions = extensions.length > 0 ? extensions : undefined;
					this.flushMeta(session, true);
					return;
				}
				if (event.command === "get_session_stats") {
					const id = typeof event.id === "string" ? event.id : "";
					const background = id !== "" && session.contextRequests.delete(id);
					if (event.success && event.data) {
						session.meta.contextUsage = parseContextUsage(event.data.contextUsage);
						this.flushMeta(session, true);
						if (!background) this.note(session, "info", formatSessionStats(event.data));
						return;
					}
					// Background polls are silent; a user-requested /session still
					// falls through to the normal error note.
					if (background) return;
				}
				if (event.command === "export_html" && event.success) {
					const file = typeof event.data?.path === "string" ? event.data.path : "";
					this.note(session, "info", file ? `exported to ${file}` : "session exported");
					return;
				}
				if (event.command === "new_session" && event.success) {
					this.note(
						session,
						"info",
						event.data?.cancelled ? "new session cancelled" : "started a new pi session (the transcript continues here)",
					);
					// The replacement session may live in a new file; ask which.
					session.meta.contextUsage = undefined;
					this.send(session, { id: this.rpcId(session, "state"), type: "get_state" });
					return;
				}
				if (event.command === "clone" && event.success) {
					this.note(session, "info", event.data?.cancelled ? "clone cancelled" : "cloned the current session");
					session.meta.contextUsage = undefined;
					this.send(session, { id: this.rpcId(session, "state"), type: "get_state" });
					return;
				}
				if (event.command === "set_model" && event.success && event.data) {
					const data = event.data.model && typeof event.data.model === "object" ? event.data.model : event.data;
					if (typeof data.provider === "string") session.meta.provider = data.provider;
					if (typeof data.id === "string") session.meta.model = data.id;
					this.updateContextWindow(session, data.contextWindow);
					this.note(session, "info", `model → ${session.meta.provider ?? "?"}/${session.meta.model ?? "?"}`);
					this.flushMeta(session, true);
					this.requestContextUsage(session);
					return;
				}
				// A pi too old to know get_commands simply has no command list; stay quiet
				// rather than putting an error in every new chat.
				if (event.command === "get_commands" && event.success === false) return;
				if (event.success === false && typeof event.error === "string") {
					this.note(session, "error", `${event.command}: ${event.error}`);
					if (event.command === "prompt") this.setStatus(session, session.id, "error", event.error);
				}
				return;
			}

			default:
				return;
		}
	}

	// --- writing ------------------------------------------------------------

	private send(session: Session, command: Record<string, unknown>): void {
		const line = JSON.stringify(command);
		if (session.child.stdin?.writable) this.write(session, line);
		else session.outbox.push(line);
	}

	private write(session: Session, line: string): void {
		try {
			session.child.stdin?.write(`${line}\n`);
		} catch (err: any) {
			this.opts.log(`pi ${session.id}: cannot write: ${err?.message ?? err}`);
		}
	}

	/** Append one record, keeping `meta.seq` and `updatedAt` truthful. */
	private pushRecord(session: Session, partial: Omit<ChatRecord, "v" | "seq" | "ts">): ChatRecord {
		const seq = session.meta.seq + 1;
		const record: ChatRecord = {
			v: CHAT_FORMAT_VERSION,
			seq,
			ts: new Date().toISOString(),
			...partial,
		};
		try {
			appendRecord(this.opts.dir, session.id, record);
		} catch (err: any) {
			this.opts.log(`cannot append record for ${session.id}: ${err?.message ?? err}`);
		}
		session.meta.seq = seq;
		if (record.k === "assistant") {
			session.meta.live = undefined;
			session.meta.liveThinking = undefined;
		}
		this.flushMeta(session, true);
		return record;
	}

	private note(session: Session, level: "info" | "warn" | "error", text: string | null): void {
		if (text === null) return;
		this.pushRecord(session, { k: "note", level, text });
	}

	/** A note for a chat we do not own (the session is gone). */
	private noteToFile(id: string, level: "info" | "warn" | "error", text: string): void {
		const meta = readMeta(this.opts.dir, id);
		if (!meta) return;
		const record: ChatRecord = {
			v: CHAT_FORMAT_VERSION,
			seq: meta.seq + 1,
			ts: new Date().toISOString(),
			k: "note",
			level,
			text,
		};
		try {
			appendRecord(this.opts.dir, id, record);
			meta.seq = record.seq;
			meta.updatedAt = record.ts;
			writeMeta(this.opts.dir, meta);
		} catch {
			/* nothing sensible to do */
		}
	}

	private setStatus(session: Session | undefined, id: string, status: ChatMeta["status"], error: string | undefined): void {
		const now = new Date().toISOString();
		if (session) {
			if (session.meta.status === status && session.meta.lastError === error) return;
			session.meta.status = status;
			session.meta.statusSince = now;
			session.meta.updatedAt = now;
			session.meta.lastError = error;
			if (status === "error" || status === "aborted" || status === "closed") {
				session.meta.pending = undefined;
				session.recordedPrompt = undefined;
				session.promptOrigins = [];
			}
			if (status !== "busy") {
				session.meta.live = undefined;
				session.meta.liveThinking = undefined;
			}
			this.flushMeta(session, true);
			return;
		}
		const meta = readMeta(this.opts.dir, id);
		if (!meta) return;
		meta.status = status;
		meta.statusSince = now;
		meta.updatedAt = now;
		meta.lastError = error;
		try {
			writeMeta(this.opts.dir, meta);
		} catch {
			/* ignore */
		}
	}

	private flushMeta(session: Session, force: boolean): void {
		const now = Date.now();
		if (!force && now - session.metaDirtyAt < this.opts.metaFlushMs) return;
		session.metaDirtyAt = now;
		const now_ = new Date(now).toISOString();
		session.meta.updatedAt = now_;
		session.meta.hostPid = process.pid;
		if (session.live.trim()) session.meta.live = { text: session.live.slice(-2000), at: now_ };
		else session.meta.live = undefined;
		// Keep the newest reasoning for the live preview, but do not rewrite an
		// ever-growing meta.json (and have every dashboard re-read it) on each
		// flush. The completed reasoning still goes into the transcript record.
		if (session.thinking.trim()) {
			session.meta.liveThinking = { text: session.thinking.slice(-LIVE_THINKING_MAX), at: now_ };
		}
		else session.meta.liveThinking = undefined;
		try {
			writeMeta(this.opts.dir, session.meta);
		} catch (err: any) {
			this.opts.log(`cannot write meta for ${session.id}: ${err?.message ?? err}`);
		}
	}

	/**
	 * A chat whose owning daemon is gone is shown as orphaned by the readers; all
	 * this does is notice it and leave the file alone. The one exception is a chat
	 * stuck in `starting` with no process anywhere: that is a spawn that never
	 * happened, and saying so beats a permanent spinner. A chat that failed to
	 * start is left as `error` so the reason survives.
	 */
	private reapDeadChats(): void {
		for (const id of listChatIds(this.opts.dir)) {
			if (this.sessions.has(id)) continue;
			const meta = readMeta(this.opts.dir, id);
			if (!meta || meta.status !== "starting") continue;
			if (meta.hostPid && processAlive(meta.hostPid)) continue;
			meta.status = "closed";
			meta.statusSince = new Date().toISOString();
			meta.endedAt = meta.statusSince;
			meta.updatedAt = meta.statusSince;
			try {
				writeMeta(this.opts.dir, meta);
			} catch {
				/* ignore */
			}
		}
	}
}

/** CLI entry used by `bin/pi-dashboardd.mjs` and the tests. */
export async function runHost(argv: string[] = process.argv.slice(2)): Promise<number> {
	let dir = process.env.PI_DASHBOARD_DIR ?? "";
	let maxRunMs = 0;
	let quiet = false;
	let idleExitMs = 30 * 60 * 1000;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		const eq = arg.indexOf("=");
		const flag = eq > 0 ? arg.slice(0, eq) : arg;
		const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
		const value = (): string | undefined => (inline !== undefined ? inline : argv[++i]);
		switch (flag) {
			case "-d":
			case "--dir":
				dir = value() ?? dir;
				break;
			case "--max-run":
				maxRunMs = Number.parseInt(value() ?? "0", 10) || 0;
				break;
			case "--idle-exit":
				idleExitMs = Math.max(0, Number.parseInt(value() ?? "0", 10) || 0);
				break;
			case "--quiet":
				quiet = true;
				break;
			default:
				break;
		}
	}

	if (!dir) {
		process.stderr.write("pi-dashboardd: no state directory (use --dir or PI_DASHBOARD_DIR)\n");
		return 2;
	}

	const host = new ChatHost({
		dir,
		idleExitMs,
		maxRunMs,
		version: process.env.PI_DASHBOARD_VERSION ?? "?",
		log: quiet ? () => {} : (line) => process.stderr.write(`pi-dashboardd: ${line}\n`),
	});
	return host.run();
}
