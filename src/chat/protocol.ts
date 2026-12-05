/**
 * On-disk format for chat tabs.
 *
 * A chat is a directory, not a process: `meta.json` says what the conversation
 * is, `stream.jsonl` is the append-only transcript, and `inbox/` is how any
 * dashboard asks the host daemon to do something. Because everything is a file
 * under the shared state directory, a second dashboard (in a tmux pane, over
 * ssh, on the same machine) sees exactly the same conversations without either
 * instance owning them. See docs/CHAT.md for the reasoning.
 *
 * Nothing in here touches a terminal or spawns a process, which is what makes
 * the format testable on its own.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

export const CHAT_FORMAT_VERSION = 1;

/** A user-set tab label is kept short enough to read in a narrow strip. */
export const LABEL_MAX = 40;

/** Ids are short enough to sit in a tab and long enough not to collide. */
const CHAT_ID_BYTES = 5; // 10 hex characters
const CHAT_ID_RE = /^[0-9a-f]{10}$/;

export type ChatStatus = "starting" | "idle" | "busy" | "error" | "aborted" | "closed";

export const CHAT_STATUSES: ChatStatus[] = ["starting", "idle", "busy", "error", "aborted", "closed"];

/** A status that means "the child process is gone". */
export function isEnded(status: ChatStatus): boolean {
	return status === "closed";
}

export interface ChatMeta {
	v: number;
	id: string;
	/** Tab label. The first prompt, cleaned up, unless the model or user renames it. */
	name: string;
	cwd: string;
	provider?: string;
	model?: string;
	thinking?: string;
	status: ChatStatus;
	statusSince: string;
	createdAt: string;
	updatedAt: string;
	host: string;
	hostPid: number;
	piPid?: number;
	turns: number;
	prompts: number;
	/** Assistant text still arriving. Cleared when the record is written. */
	live?: { text: string; at: string };
	/** Assistant reasoning still arriving. Cleared when the record is written. */
	liveThinking?: { text: string; at: string };
	/**
	 * The latest plain-text status each pi extension published with
	 * `ctx.ui.setStatus(key, text)`. The tokens-per-second plugin writes
	 * "tokens-per-second"; other extensions can use their own key. The host
	 * strips terminal colour codes, and an undefined/empty status removes it.
	 */
	extensionStatuses?: Record<string, string>;
	lastError?: string;
	endedAt?: string;
	/** Monotonic counter of records written into stream.jsonl. */
	seq: number;
	/** A pi session file this chat was resumed from (takeover). */
	resumeFile?: string;
	/** The terminal session it came from, for display and audit. */
	resumedFrom?: string;
}

export type ChatRecordKind = "user" | "assistant" | "tool" | "note" | "meta";

export interface ChatRecord {
	v: number;
	seq: number;
	ts: string;
	k: ChatRecordKind;
	/** user/assistant/note body. */
	text?: string;
	/** Assistant reasoning, when the session publishes it. */
	thinking?: string;
	/** Who typed a prompt: an instance id, or "" for the host itself. */
	by?: string;
	/** tool records. */
	id?: string;
	name?: string;
	args?: string;
	result?: string;
	status?: "start" | "end";
	isError?: boolean;
	durationMs?: number;
	/** note records. */
	level?: "info" | "warn" | "error";
	/** meta records: what changed. */
	provider?: string;
	model?: string;
	changed?: string;
}

/**
 * How a prompt sent while pi is already working should be delivered.
 * `steer` joins the run in flight (pi's Enter while streaming); `followUp`
 * waits for it to finish (pi's Alt+Enter).
 */
export type PromptBehavior = "steer" | "followUp";

export type ChatCommand =
	| {
			v: number;
			cmd: "open";
			chatId: string;
			name?: string;
			cwd: string;
			provider?: string;
			model?: string;
			thinking?: string;
			/** Resume this pi session file instead of starting an empty one. */
			resumeFile?: string;
			resumedFrom?: string;
	  }
	| { v: number; cmd: "prompt"; chatId: string; text: string; by: string; behavior?: PromptBehavior }
	| { v: number; cmd: "abort"; chatId: string; by: string }
	| { v: number; cmd: "model"; chatId: string; provider: string; model: string; by: string }
	| { v: number; cmd: "close"; chatId: string; by: string }
	| { v: number; cmd: "rename"; chatId: string; name: string; by: string };

export interface ClientPresence {
	v: number;
	id: string;
	host: string;
	pid: number;
	startedAt: string;
	heartbeat: string;
	/** Roles the user assigned: "screen", "tmux", anything. Free text, display only. */
	role?: string;
	cwd: string;
	version: string;
}

export interface HostPresence {
	v: number;
	host: string;
	pid: number;
	startedAt: string;
	heartbeat: string;
	version: string;
	/** Chats this daemon currently has a child for. */
	chats: string[];
}

// ---- paths -----------------------------------------------------------------

export function chatsRoot(dir: string): string {
	return path.join(dir, "chats");
}
export function chatDir(dir: string, id: string): string {
	return path.join(dir, "chats", id);
}
export function metaPath(dir: string, id: string): string {
	return path.join(chatDir(dir, id), "meta.json");
}
export function streamPath(dir: string, id: string): string {
	return path.join(chatDir(dir, id), "stream.jsonl");
}
export function inboxDir(dir: string, id: string): string {
	return path.join(chatDir(dir, id), "inbox");
}
export function clientsDir(dir: string): string {
	return path.join(dir, "clients");
}
export function clientPath(dir: string, instanceId: string): string {
	return path.join(clientsDir(dir), `${instanceId}.json`);
}
export function hostPath(dir: string): string {
	return path.join(dir, "host.json");
}
export function labelsPath(dir: string): string {
	return path.join(dir, "chat-labels.json");
}

/**
 * Tabs hidden from this machine's dashboard. Close is a view action: the
 * transcript and the terminal session stay untouched. Keeping the list per
 * host means a dashboard on the same machine agrees with itself after a
 * restart, while a dashboard on another machine still sees its own tabs.
 */
export function hiddenPath(dir: string): string {
	const host = os.hostname().replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "host";
	return path.join(dir, `chat-hidden-${host}.json`);
}

// ---- ids -------------------------------------------------------------------

export function newChatId(): string {
	return crypto.randomBytes(CHAT_ID_BYTES).toString("hex");
}

export function isChatId(value: string): boolean {
	return CHAT_ID_RE.test(value);
}

/** Stable, human-readable identity for one dashboard instance. */
export function newInstanceId(): string {
	const host = os.hostname().replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "host";
	return `${host}-${process.pid}-${crypto.randomBytes(2).toString("hex")}`;
}

// ---- meta ------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Extension status text is one short plain line, even in a hand-edited meta. */
function stringMap(value: unknown, maxEntries = 16, maxLength = 200): Record<string, string> | undefined {
	if (!isRecord(value)) return undefined;
	const out: Record<string, string> = {};
	for (const [key, text] of Object.entries(value)) {
		if (Object.keys(out).length >= maxEntries) break;
		const cleanKey = key.trim().slice(0, 80);
		const cleanText = typeof text === "string" ? text.replace(/\s+/g, " ").trim().slice(0, maxLength) : "";
		if (cleanKey && cleanText) out[cleanKey] = cleanText;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Tolerant reader: a meta.json written by a newer version, or one caught
 * mid-replace, must not blank out a tab. Missing pieces are filled in from the
 * directory name and the file's own timestamps.
 */
export function parseMeta(raw: unknown, fallbackId: string): ChatMeta | undefined {
	if (!isRecord(raw)) return undefined;
	const id = str(raw.id) ?? fallbackId;
	if (!isChatId(id)) return undefined;
	const status = str(raw.status) as ChatStatus | undefined;
	const now = new Date().toISOString();
	const live = isRecord(raw.live) ? str(raw.live.text) : undefined;
	const liveThinking = isRecord(raw.liveThinking) ? str(raw.liveThinking.text) : undefined;
	return {
		v: CHAT_FORMAT_VERSION,
		id,
		name: str(raw.name) ?? id,
		cwd: str(raw.cwd) ?? process.cwd(),
		provider: str(raw.provider),
		model: str(raw.model),
		thinking: str(raw.thinking),
		status: status && CHAT_STATUSES.includes(status) ? status : "closed",
		statusSince: str(raw.statusSince) ?? now,
		createdAt: str(raw.createdAt) ?? now,
		updatedAt: str(raw.updatedAt) ?? now,
		host: str(raw.host) ?? os.hostname(),
		hostPid: num(raw.hostPid) ?? 0,
		piPid: num(raw.piPid),
		turns: num(raw.turns) ?? 0,
		prompts: num(raw.prompts) ?? 0,
		live: live ? { text: live, at: str(raw.live && (raw.live as any).at) ?? now } : undefined,
		liveThinking: liveThinking
			? { text: liveThinking, at: str(raw.liveThinking && (raw.liveThinking as any).at) ?? now }
			: undefined,
		extensionStatuses: stringMap(raw.extensionStatuses),
		lastError: str(raw.lastError),
		endedAt: str(raw.endedAt),
		seq: num(raw.seq) ?? 0,
		resumeFile: str(raw.resumeFile),
		resumedFrom: str(raw.resumedFrom),
	};
}

/**
 * User-assigned tab labels, stored beside the chats so every dashboard shares
 * them. This is deliberately separate from `meta.name`: it works for terminal
 * sessions the dashboard does not own, and it never changes what pi calls the
 * session. Missing or corrupt file means "no labels", never an error.
 */
export function readChatLabels(dir: string): Record<string, string> {
	try {
		const raw = JSON.parse(fs.readFileSync(labelsPath(dir), "utf8"));
		if (!isRecord(raw)) return {};
		const out: Record<string, string> = {};
		for (const [id, value] of Object.entries(raw)) {
			const label = typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, LABEL_MAX) : "";
			if (label) out[id] = label;
		}
		return out;
	} catch {
		return {};
	}
}

/** Set or remove one label, preserving labels other dashboards wrote meanwhile. */
export function writeChatLabel(dir: string, id: string, label: string | undefined): void {
	const all = readChatLabels(dir);
	const clean = (label ?? "").replace(/\s+/g, " ").trim().slice(0, LABEL_MAX);
	if (clean) all[id] = clean;
	else delete all[id];
	writeJsonAtomic(labelsPath(dir), all);
}

/** Hidden tab ids and when they were closed, tolerant of a missing file. */
export function readHiddenChats(dir: string): Record<string, string> {
	try {
		const raw = JSON.parse(fs.readFileSync(hiddenPath(dir), "utf8"));
		if (!isRecord(raw)) return {};
		const out: Record<string, string> = {};
		for (const [id, at] of Object.entries(raw)) {
			const key = id.trim().slice(0, 200);
			const when = typeof at === "string" ? at : "";
			if (key && when) out[key] = when;
		}
		return out;
	} catch {
		return {};
	}
}

/** Hide or show one tab on this host, preserving what other dashboards wrote. */
export function writeHiddenChat(dir: string, id: string, hidden: boolean): void {
	const all = readHiddenChats(dir);
	if (hidden) all[id] = new Date().toISOString();
	else delete all[id];
	// The file is only a convenience; cap it so years of closes cannot grow forever.
	const entries = Object.entries(all);
	if (entries.length > 500) {
		entries.sort((a, b) => Date.parse(a[1]) - Date.parse(b[1]));
		for (const [old] of entries.slice(0, entries.length - 500)) delete all[old];
	}
	writeJsonAtomic(hiddenPath(dir), all);
}

export function readMeta(dir: string, id: string): ChatMeta | undefined {
	try {
		const text = fs.readFileSync(metaPath(dir, id), "utf8");
		return parseMeta(JSON.parse(text), id);
	} catch {
		return undefined;
	}
}

/** Write atomically: a reader sees the previous file or the new one, never half. */
export function writeJsonAtomic(file: string, value: unknown, mode = 0o644): void {
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(2).toString("hex")}.tmp`);
	fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
	try {
		fs.renameSync(tmp, file);
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			/* already gone */
		}
		throw err;
	}
}

export function writeMeta(dir: string, meta: ChatMeta): void {
	writeJsonAtomic(metaPath(dir, meta.id), meta);
}

/** Every chat directory under `chats/`, newest first. Cheap and forgiving. */
export function listChatIds(dir: string): string[] {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(chatsRoot(dir), { withFileTypes: true });
	} catch {
		return [];
	}
	const ids: string[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || !isChatId(entry.name)) continue;
		ids.push(entry.name);
	}
	return ids.sort();
}

/** Chat directory plus its files. Called once per new chat by the host. */
export function ensureChatDir(dir: string, id: string): void {
	fs.mkdirSync(inboxDir(dir, id), { recursive: true, mode: 0o700 });
}

// ---- records ---------------------------------------------------------------

export function stringifyRecord(record: ChatRecord): string {
	return `${JSON.stringify(record)}\n`;
}

/**
 * Append one record. A single `write()` of a line smaller than PIPE_BUF means a
 * concurrent reader either sees the whole line or none of it, which is why the
 * transcript does not need locking.
 */
export function appendRecord(dir: string, id: string, record: ChatRecord): void {
	fs.mkdirSync(chatDir(dir, id), { recursive: true, mode: 0o700 });
	fs.appendFileSync(streamPath(dir, id), stringifyRecord(record), { mode: 0o644 });
}

/**
 * Parse transcript text. A half-written last line (the reader caught the writer
 * mid-append) is dropped silently; the next poll picks it up complete.
 */
export function parseRecords(text: string): ChatRecord[] {
	const out: ChatRecord[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!.trim();
		if (!line) continue;
		const last = i === lines.length - 1;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			// Only the final line may legitimately be incomplete.
			if (!last) continue;
			continue;
		}
		if (!isRecord(parsed)) continue;
		const kind = str(parsed.k) as ChatRecordKind | undefined;
		if (!kind) continue;
		out.push(parsed as unknown as ChatRecord);
	}
	return out;
}

// ---- commands --------------------------------------------------------------

/**
 * Inbox filenames are read back in lexical order, and two commands written in
 * the same millisecond have to keep the order the writer intended (an `open`
 * followed by its first `prompt`, say). The counter does that inside one
 * process; the millisecond prefix orders commands written by different ones.
 */
let commandCounter = 0;

export function writeCommand(dir: string, id: string, command: ChatCommand): string {
	const box = inboxDir(dir, id);
	fs.mkdirSync(box, { recursive: true, mode: 0o700 });
	const by = "by" in command && command.by ? command.by.replace(/[^A-Za-z0-9_-]/g, "") : "host";
	commandCounter = (commandCounter + 1) % 10000;
	const file = path.join(
		box,
		`${String(Date.now()).padStart(13, "0")}-${String(commandCounter).padStart(4, "0")}-${by}.json`,
	);
	writeJsonAtomic(file, command);
	return file;
}

/** Read and unlink everything in one chat's inbox. Order is by filename = time. */
export function takeCommands(dir: string, id: string): ChatCommand[] {
	const box = inboxDir(dir, id);
	let names: string[];
	try {
		names = fs.readdirSync(box).filter((n) => n.endsWith(".json")).sort();
	} catch {
		return [];
	}
	const out: ChatCommand[] = [];
	for (const name of names) {
		const file = path.join(box, name);
		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch {
			// A writer that crashed mid-write leaves junk behind; drop it.
			try {
				fs.unlinkSync(file);
			} catch {
				/* ignore */
			}
			continue;
		}
		try {
			fs.unlinkSync(file);
		} catch {
			/* another consumer beat us to it */
		}
		if (!isRecord(parsed)) continue;
		if (typeof parsed.cmd !== "string" || typeof parsed.chatId !== "string") continue;
		out.push({ ...(parsed as any), v: CHAT_FORMAT_VERSION } as ChatCommand);
	}
	return out;
}

// ---- presence --------------------------------------------------------------

export function readHostPresence(dir: string): HostPresence | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(hostPath(dir), "utf8"));
		if (!isRecord(raw)) return undefined;
		const pid = num(raw.pid);
		if (pid === undefined) return undefined;
		return {
			v: CHAT_FORMAT_VERSION,
			host: str(raw.host) ?? "unknown",
			pid,
			startedAt: str(raw.startedAt) ?? new Date(0).toISOString(),
			heartbeat: str(raw.heartbeat) ?? new Date(0).toISOString(),
			version: str(raw.version) ?? "?",
			chats: Array.isArray(raw.chats) ? raw.chats.filter((c): c is string => typeof c === "string") : [],
		};
	} catch {
		return undefined;
	}
}

/** `kill -0`: the pid exists and we are allowed to signal it. */
export function processAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		// EPERM means it exists but belongs to someone else.
		return err?.code === "EPERM";
	}
}

export function hostIsLive(dir: string): HostPresence | undefined {
	const presence = readHostPresence(dir);
	if (!presence) return undefined;
	return processAlive(presence.pid) ? presence : undefined;
}

export interface HostPresenceInput {
	pid?: number;
	version?: string;
	chats?: string[];
	/** When the daemon started; kept across heartbeats. */
	startedAt?: string;
}

/** Write the host lock. Atomic, so a reader never sees a half-written pid. */
export function writeHostPresence(dir: string, input: HostPresenceInput = {}): HostPresence {
	const now = new Date().toISOString();
	const presence: HostPresence = {
		v: CHAT_FORMAT_VERSION,
		host: os.hostname(),
		pid: input.pid ?? process.pid,
		startedAt: input.startedAt ?? now,
		heartbeat: now,
		version: input.version ?? "?",
		chats: input.chats ?? [],
	};
	writeJsonAtomic(hostPath(dir), presence);
	return presence;
}

export function readClients(dir: string): ClientPresence[] {
	let names: string[];
	try {
		names = fs.readdirSync(clientsDir(dir)).filter((n) => n.endsWith(".json"));
	} catch {
		return [];
	}
	const out: ClientPresence[] = [];
	for (const name of names) {
		let raw: unknown;
		try {
			raw = JSON.parse(fs.readFileSync(path.join(clientsDir(dir), name), "utf8"));
		} catch {
			continue;
		}
		if (!isRecord(raw)) continue;
		const pid = num(raw.pid);
		if (pid === undefined || !processAlive(pid)) continue;
		out.push({
			v: CHAT_FORMAT_VERSION,
			id: str(raw.id) ?? name.replace(/\.json$/, ""),
			host: str(raw.host) ?? "unknown",
			pid,
			startedAt: str(raw.startedAt) ?? new Date(0).toISOString(),
			heartbeat: str(raw.heartbeat) ?? new Date(0).toISOString(),
			role: str(raw.role),
			cwd: str(raw.cwd) ?? "",
			version: str(raw.version) ?? "?",
		});
	}
	return out.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}
