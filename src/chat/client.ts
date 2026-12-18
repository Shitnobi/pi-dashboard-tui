/**
 * The dashboard's side of a chat: create one, type into it, stop it.
 *
 * Every operation is a file write into the chat's inbox. That is what lets two
 * dashboards — one on the machine's own screen, one in a tmux pane — drive the
 * same conversation without knowing about each other: the daemon serialises the
 * commands, and whoever wrote the file does not have to be alive when it runs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
	type ChatCommand,
	type ChatMeta,
	type ChatRecord,
	type ClientPresence,
	type PromptBehavior,
	addOpenChat,
	clientPath,
	clientsDir,
	ensureChatDir,
	hostIsLive,
	newChatId,
	newInstanceId,
	processAlive,
	readClients,
	readMeta,
	removeOpenChat,
	stringifyRecord,
	streamPath,
	writeCommand,
	writeJsonAtomic,
	writeMeta,
	CHAT_FORMAT_VERSION,
} from "./protocol.ts";
import { deriveChatName } from "./read.ts";
import { nodeCommand } from "./locate.ts";
import type { Qwen4ThinkingSetting } from "./thinking.ts";

export interface OpenChatOptions {
	cwd: string;
	/** The first prompt. Also the source of the tab label. */
	prompt?: string;
	name?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	/** Resume a pi session file (takeover) instead of starting empty. */
	resumeFile?: string;
	/** Where the resumed session was running, display only. */
	resumedFrom?: string;
	/** Existing conversation to seed into stream.jsonl. */
	history?: ChatRecord[];
	prompts?: number;
	turns?: number;
	by?: string;
	version?: string;
}

export interface ChatApi {
	/** Chat ids, oldest first. Cheap enough to call every refresh. */
	list(): string[];
}

/** The daemon script that ships beside this module. */
export function hostScriptUrl(): URL {
	return new URL("../../bin/pi-dashboardd.mjs", import.meta.url);
}

export function hostScriptPath(): string {
	return new URL(hostScriptUrl()).pathname;
}

/**
 * Create the chat directory and its meta, then ask the host to open it.
 *
 * The meta is written by the *client* so the tab exists before the daemon has
 * even noticed the command: pressing Enter on a prompt must not wait for a
 * process spawn to show something.
 */
export function openChat(dir: string, opts: OpenChatOptions): ChatMeta {
	const id = newChatId();
	const now = new Date().toISOString();
	const name = opts.name ?? (opts.prompt ? deriveChatName(opts.prompt) : "new chat");
	const history = opts.history?.map((record, index) => ({ ...record, seq: index + 1 })) ?? [];
	const meta: ChatMeta = {
		v: CHAT_FORMAT_VERSION,
		id,
		name,
		cwd: opts.cwd,
		provider: opts.provider,
		model: opts.model,
		thinking: opts.thinking,
		status: "starting",
		statusSince: now,
		createdAt: now,
		updatedAt: now,
		host: os.hostname(),
		hostPid: 0,
		turns: opts.turns ?? history.filter((record) => record.k === "assistant").length,
		prompts: opts.prompts ?? history.filter((record) => record.k === "user").length,
		seq: history.length,
		resumeFile: opts.resumeFile,
		resumedFrom: opts.resumedFrom,
	};
	ensureChatDir(dir, id);
	if (history.length > 0) {
		// Write in batches: a long resumed session can be hundreds of megabytes and
		// one joined string would double that in memory for no reason.
		const handle = fs.openSync(streamPath(dir, id), "w", 0o644);
		try {
			let batch = "";
			for (const record of history) {
				batch += stringifyRecord(record);
				if (batch.length >= 1024 * 1024) {
					fs.writeFileSync(handle, batch);
					batch = "";
				}
			}
			if (batch) fs.writeFileSync(handle, batch);
		} finally {
			fs.closeSync(handle);
		}
	}
	writeMeta(dir, meta);
	addOpenChat(dir, id);

	const command: ChatCommand = {
		v: CHAT_FORMAT_VERSION,
		cmd: "open",
		chatId: id,
		name,
		cwd: opts.cwd,
		provider: opts.provider,
		model: opts.model,
		thinking: opts.thinking,
		resumeFile: opts.resumeFile,
		resumedFrom: opts.resumedFrom,
	};
	writeCommand(dir, id, command);
	if (opts.prompt && opts.prompt.trim()) {
		writeCommand(dir, id, {
			v: CHAT_FORMAT_VERSION,
			cmd: "prompt",
			chatId: id,
			text: opts.prompt,
			by: opts.by ?? "dashboard",
		});
	}
	return meta;
}

export interface ReopenChatOptions {
	/** Resume this pi session file; unset starts a fresh pi session. */
	resumeFile?: string;
	by?: string;
}

/**
 * Bring a closed dashboard chat back in place: same id, same `stream.jsonl`.
 * The transcript is already on disk, so only the daemon has to start a child.
 * This is the fallback for chats created before the host persisted sessions; it
 * is what keeps a closed tab from disappearing for good.
 */
export function reopenChat(dir: string, id: string, opts: ReopenChatOptions = {}): ChatMeta | undefined {
	const meta = readMeta(dir, id);
	if (!meta) return undefined;
	const now = new Date().toISOString();
	const host = hostIsLive(dir);
	// The catalogue may be stale by the time the user confirms; never point the
	// reopened chat at a file that vanished in between.
	const resumeFile = opts.resumeFile && fs.existsSync(opts.resumeFile) ? opts.resumeFile : undefined;
	const next: ChatMeta = {
		...meta,
		status: "starting",
		statusSince: now,
		updatedAt: now,
		hostPid: host?.pid ?? 0,
		piPid: undefined,
		endedAt: undefined,
		pending: undefined,
		resumeFile,
		resumedFrom: resumeFile ? "reopened dashboard chat" : "local dashboard transcript",
	};
	writeMeta(dir, next);
	addOpenChat(dir, id);
	writeCommand(dir, id, {
		v: CHAT_FORMAT_VERSION,
		cmd: "open",
		chatId: id,
		name: meta.name,
		cwd: meta.cwd,
		provider: meta.provider,
		model: meta.model,
		thinking: meta.thinking,
		resumeFile,
		resumedFrom: next.resumedFrom,
	});
	return next;
}

export function sendPrompt(
	dir: string,
	id: string,
	text: string,
	by: string,
	behavior?: PromptBehavior,
): void {
	const trimmed = text.replace(/\s+$/, "");
	if (!trimmed) return;
	writeCommand(dir, id, { v: CHAT_FORMAT_VERSION, cmd: "prompt", chatId: id, text: trimmed, by, behavior });
}

export function abortChat(dir: string, id: string, by: string): void {
	writeCommand(dir, id, { v: CHAT_FORMAT_VERSION, cmd: "abort", chatId: id, by });
}

/** Ask the host to switch a live chat to another model (pi `set_model`). */
export function setChatModel(dir: string, id: string, provider: string, model: string, by: string): void {
	writeCommand(dir, id, { v: CHAT_FORMAT_VERSION, cmd: "model", chatId: id, provider, model, by });
}

/**
 * Ask the host to set this chat's Qwen4 thinking level. The host forwards it to
 * the pi-qwen4-thinking extension command in this chat's own child process.
 */
export function setChatThinking(dir: string, id: string, level: Qwen4ThinkingSetting, by: string): void {
	writeCommand(dir, id, { v: CHAT_FORMAT_VERSION, cmd: "thinking", chatId: id, level, by });
}

export function closeChat(dir: string, id: string, by: string): void {
	// Drop it from the open-chat cache before asking the host, so even a kill
	// between these two writes cannot resurrect a deliberately closed chat.
	removeOpenChat(dir, id);
	writeCommand(dir, id, { v: CHAT_FORMAT_VERSION, cmd: "close", chatId: id, by });
}

export function renameChat(dir: string, id: string, name: string, by: string): void {
	writeCommand(dir, id, { v: CHAT_FORMAT_VERSION, cmd: "rename", chatId: id, name, by });
}

// ---- presence --------------------------------------------------------------

export interface AttachmentOptions {
	dir: string;
	id?: string;
	role?: string;
	cwd?: string;
	version?: string;
	heartbeatMs?: number;
}

export interface Attachment {
	id: string;
	/** Re-write the presence file (idempotent). */
	touch(): void;
	/** Remove the presence file; safe to call twice. */
	detach(): void;
}

/**
 * Announce this dashboard instance in `<dir>/clients/`. The file is a
 * heartbeat, not a lock: it exists so the Chat page can say "2 dashboards
 * attached" and so the user can tell a tmux window and the local screen apart.
 */
export function attachClient(opts: AttachmentOptions): Attachment {
	const id = opts.id ?? newInstanceId();
	const now = new Date().toISOString();
	const presence: ClientPresence = {
		v: CHAT_FORMAT_VERSION,
		id,
		host: os.hostname(),
		pid: process.pid,
		startedAt: now,
		heartbeat: now,
		role: opts.role,
		cwd: opts.cwd ?? process.cwd(),
		version: opts.version ?? "?",
	};
	const write = (): void => {
		presence.heartbeat = new Date().toISOString();
		writeJsonAtomic(clientPath(opts.dir, id), presence);
	};
	const sweep = (): void => {
		// Drop files whose process is gone, so the count stays honest after a crash.
		const live = new Set(readClients(opts.dir).map((c) => c.id));
		let names: string[];
		try {
			names = fs.readdirSync(clientsDir(opts.dir));
		} catch {
			return;
		}
		for (const name of names) {
			if (!name.endsWith(".json") || name.startsWith(".")) continue;
			const fileId = name.slice(0, -5);
			if (!live.has(fileId)) {
				try {
					fs.unlinkSync(path.join(clientsDir(opts.dir), name));
				} catch {
					/* raced with another instance; fine */
				}
			}
		}
	};
	try {
		sweep();
		write();
	} catch {
		// A read-only state directory must not stop the dashboard from running.
	}
	return {
		id,
		touch: () => {
			try {
				write();
			} catch {
				/* ignore */
			}
		},
		detach: () => {
			try {
				fs.unlinkSync(clientPath(opts.dir, id));
			} catch {
				/* already gone */
			}
		},
	};
}

export function attachedClients(dir: string): ClientPresence[] {
	return readClients(dir);
}

// ---- host ------------------------------------------------------------------

export interface EnsureHostOptions {
	/** Spawn the daemon when it is not running. */
	start?: boolean;
	spawnImpl?: typeof spawn;
	/** Delay before the first check, so a just-spawned host can write its lock. */
	waitMs?: number;
	env?: NodeJS.ProcessEnv;
	/** Version of the calling dashboard, for diagnostics. */
	version?: string;
}

export type EnsureHostState = "running" | "started" | "failed";

/**
 * Start `pi-dashboardd` when nobody is hosting yet.
 *
 * A live daemon is NEVER stopped here, not even when its version differs from
 * this dashboard's. It owns the pi children and every open conversation; a
 * dashboard restart must not turn those into closed chats. New host code takes
 * effect when the old daemon exits on its own (for example after its last chat
 * is closed), and the next `ensureHost` starts the new build.
 *
 * Two dashboards starting at the same moment would race here; that is fine,
 * because the daemon takes its own lock and the loser exits immediately. The
 * winner is discovered again on the next refresh.
 */
export interface RestartHostOptions extends EnsureHostOptions {
	/** How long to wait for a graceful stop before escalating to SIGKILL. */
	stopWaitMs?: number;
	/** How long to wait after SIGKILL before giving up. */
	killWaitMs?: number;
	/** Injectable signals/aliveness checks for tests. */
	signalImpl?: (pid: number, signal: NodeJS.Signals) => void;
	alive?: (pid: number) => boolean;
}

export type RestartHostState = "restarted" | "started" | "running" | "failed";

/**
 * Stop the live host (if any) and start a fresh one. This is opt-in (for
 * example `--restart-host`) because a SIGTERM closes every open pi child; the
 * new host then restarts them from `open-chats.json`, resuming each session
 * file, so history is kept but an in-flight turn is interrupted.
 */
export async function restartHost(dir: string, opts: RestartHostOptions = {}): Promise<RestartHostState> {
	const alive = opts.alive ?? processAlive;
	const signal = opts.signalImpl ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
	const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
	let stopped = false;
	const current = hostIsLive(dir);
	if (current && alive(current.pid)) {
		try {
			signal(current.pid, "SIGTERM");
		} catch (err: any) {
			if (err?.code !== "ESRCH") return "failed";
		}
		const stopDeadline = Date.now() + (opts.stopWaitMs ?? 4000);
		while (alive(current.pid) && Date.now() < stopDeadline) await sleep(50);
		if (alive(current.pid)) {
			try {
				signal(current.pid, "SIGKILL");
			} catch {
				/* already gone */
			}
			const killDeadline = Date.now() + (opts.killWaitMs ?? 1000);
			while (alive(current.pid) && Date.now() < killDeadline) await sleep(50);
		}
		if (alive(current.pid)) return "failed";
		stopped = true;
	}
	const state = await ensureHost(dir, { ...opts, start: opts.start ?? true });
	if (state === "failed") return "failed";
	if (stopped) return "restarted";
	return state;
}

export async function ensureHost(dir: string, opts: EnsureHostOptions = {}): Promise<EnsureHostState> {
	if (hostIsLive(dir)) return "running";
	if (opts.start === false) return "failed";

	const run = opts.spawnImpl ?? spawn;
	try {
		const child = run(nodeCommand(opts.env), [hostScriptPath(), "--dir", dir], {
			detached: true,
			stdio: "ignore",
			env: { ...process.env, ...opts.env },
		});
		child.unref();
	} catch {
		return "failed";
	}
	const wait = opts.waitMs ?? 250;
	if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait).unref?.());
	return hostIsLive(dir) ? "started" : "failed";
}
