/**
 * Sessions that are *not* chats: pi processes running in their own terminal.
 *
 * The dashboard only owns sessions it spawned through the chat host. A pi the
 * user started in another window keeps its conversation in pi's own session
 * files (~/.pi/agent/sessions/<cwd>/<time>_<id>.jsonl). This module finds the
 * ones whose process is alive right now and folds their JSONL into the same
 * `ChatRecord` shape the chat page already renders.
 *
 * Two signals are combined, because neither is enough on its own:
 *
 *   • `/proc` says which pi processes are alive, when they started, and (when
 *     readable) what their working directory is.
 *   • the session header says when the conversation started and where.
 *
 * A fresh session matches on start time; a resumed one matches on cwd and on a
 * file that was touched during the process's lifetime. If `/proc` is not
 * available the reader degrades to "session files changed in the last two
 * minutes", which is still the right answer for a session that is being typed
 * into.
 *
 * Reading is non-invasive. The only operation that changes anything is the
 * explicit `terminatePi` used by takeover after the user confirms: it sends
 * SIGTERM once, and the dashboard then resumes the same session file as a new
 * single-writer chat. Keystrokes are never injected into another terminal.
 */
import fs from "node:fs";
import os from "node:os";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";
import { CHAT_FORMAT_VERSION, type ChatRecord, type ChatStatus } from "./protocol.ts";
import type { AgentSnapshot } from "../protocol.ts";
import { deriveChatName } from "./read.ts";
import { piAgentDir } from "./models.ts";

/** A pi process found in /proc. */
export interface PiProcess {
	pid: number;
	/** Epoch ms of process start. */
	startedMs: number;
	cwd?: string;
	/** "pts/3", "tty1", … only when the process owns a terminal. */
	tty?: string;
}

export interface ExternalSession {
	/** "pi:<sessionId>" or "proc:<pid>" — never collides with a 10-hex chat id. */
	id: string;
	kind: "session" | "process";
	name: string;
	cwd: string;
	provider?: string;
	model?: string;
	status: ChatStatus;
	createdAt: string;
	updatedAt: string;
	pid?: number;
	tty?: string;
	/** Epoch ms from /proc, used to prove a pid is still the same process before signalling it. */
	startedMs?: number;
	sessionFile?: string;
	records: ChatRecord[];
	/** Byte offset the records were read up to (for the ChatView tail). */
	offset: number;
	prompts: number;
	turns: number;
}

export interface DiscoverOptions {
	/** pi's agent dir; sessions live under `<agentDir>/sessions`. */
	agentDir?: string;
	/** Explicit session root, when `--session-dir` moved it. */
	sessionsDir?: string;
	now?: number;
	/** Injected process list. `undefined` means "scan /proc", `null` means "unavailable". */
	procs?: PiProcess[] | null;
	/** Agent snapshots from the reporter, used to enrich a session when present. */
	snapshots?: AgentSnapshot[];
	/** Session files older than this are not considered. */
	maxAgeMs?: number;
	/** Cap on external tabs. */
	limit?: number;
	/** Cap on session files examined per scan. */
	maxFiles?: number;
	/** Processes already owned by the dashboard chat host; never show as external. */
	excludePids?: Iterable<number>;
	/** Session files already owned by a live dashboard chat; never show as external. */
	excludeFiles?: Iterable<string>;
}

const DEFAULT_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 40;
const DEFAULT_MAX_FILES = 1000;
const RECENT_FALLBACK_MS = 2 * 60 * 1000;
/** Unmatched files still worth showing as a remote/unpaired live session. */
const RECENT_UNMATCHED_MS = 10 * 60 * 1000;
const MAX_RECORDS = 800;
/** First read of a session file starts within this many bytes of its end. */
const MAX_INITIAL_READ_BYTES = 1_500_000;
const CLK_TCK = 100;

// ---- /proc -----------------------------------------------------------------

function basenameOf(value: string): string {
	const normalized = value.replace(/\\/g, "/");
	const cut = normalized.lastIndexOf("/");
	return cut < 0 ? normalized : normalized.slice(cut + 1);
}

/** Does this NUL-separated cmdline belong to a pi session? */
export function isPiCommandLine(cmdline: string): boolean {
	const argv = cmdline.split("\0").filter((arg) => arg !== "");
	if (argv.length === 0) return false;
	if (basenameOf(argv[0]!) === "pi") return true;
	return argv.some((arg) => /pi-coding-agent[\\/]dist[\\/]cli\.js$/.test(arg));
}

function readTrimmed(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

function bootTimeMs(procDir: string): number | undefined {
	const stat = readTrimmed(path.join(procDir, "stat"));
	if (!stat) return undefined;
	const match = /\nbtime\s+(\d+)/.exec(stat) ?? /^btime\s+(\d+)/m.exec(stat);
	if (!match) return undefined;
	const seconds = Number(match[1]);
	return Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

/** Epoch ms from /proc/<pid>/stat, or undefined when the fields are unreadable. */
export function processStartMs(stat: string, bootMs: number, clkTck = CLK_TCK): number | undefined {
	// The comm field may contain spaces and parentheses, so parse after the last ')'.
	const close = stat.lastIndexOf(")");
	if (close < 0) return undefined;
	const fields = stat.slice(close + 2).trim().split(/\s+/);
	// field 3 is state; starttime is the 20th field after comm (field 22 overall).
	const ticks = Number(fields[19]);
	if (!Number.isFinite(ticks)) return undefined;
	return bootMs + (ticks * 1000) / clkTck;
}

/** A human terminal name from stat's tty_nr, or undefined for no terminal. */
export function ttyName(ttyNr: number): string | undefined {
	if (!Number.isFinite(ttyNr) || ttyNr <= 0) return undefined;
	const major = (ttyNr >> 8) & 0xfff;
	const minor = (ttyNr & 0xff) | ((ttyNr >> 12) & 0xfff00);
	if (major >= 136 && major <= 143) return `pts/${(major - 136) * 256 + minor}`;
	if (major === 4) return `tty${minor}`;
	return `tty${major}:${minor}`;
}

function statTtyNr(stat: string): number {
	const close = stat.lastIndexOf(")");
	if (close < 0) return 0;
	const fields = stat.slice(close + 2).trim().split(/\s+/);
	return Number(fields[4]) || 0; // tty_nr is field 7 overall, index 4 after comm
}

function statState(stat: string): string {
	const close = stat.lastIndexOf(")");
	if (close < 0) return "";
	return stat.slice(close + 2).trim().split(/\s+/)[0] ?? "";
}

/**
 * Live pi processes. Returns `undefined` when /proc cannot be listed at all, so
 * the caller can fall back to recent session files instead of concluding that
 * nothing is running.
 */
export function scanPiProcesses(opts: { procDir?: string } = {}): PiProcess[] | undefined {
	const procDir = opts.procDir ?? "/proc";
	let names: string[];
	try {
		names = fs.readdirSync(procDir);
	} catch {
		return undefined;
	}
	const boot = bootTimeMs(procDir);
	const out: PiProcess[] = [];
	for (const name of names) {
		if (!/^\d+$/.test(name)) continue;
		const dir = path.join(procDir, name);
		const cmdline = readTrimmed(path.join(dir, "cmdline"));
		if (!cmdline || !isPiCommandLine(cmdline)) continue;
		const stat = readTrimmed(path.join(dir, "stat"));
		if (!stat) continue;
		if (statState(stat) === "Z") continue;
		const pid = Number(name);
		const startedMs = boot !== undefined ? processStartMs(stat, boot) : undefined;
		let cwd: string | undefined;
		try {
			cwd = fs.readlinkSync(path.join(dir, "cwd"));
			if (cwd.endsWith(" (deleted)")) cwd = cwd.slice(0, -10);
		} catch {
			cwd = undefined;
		}
		out.push({ pid, startedMs: startedMs ?? 0, cwd, tty: ttyName(statTtyNr(stat)) });
	}
	return out.sort((a, b) => a.pid - b.pid);
}

// ---- session JSONL ---------------------------------------------------------

interface SessionHeader {
	id: string;
	cwd: string;
	timestamp: string;
}

interface SessionInfo {
	file: string;
	mtimeMs: number;
	size: number;
	header?: SessionHeader;
}

interface SessionTail {
	offset: number;
	records: ChatRecord[];
	seq: number;
	provider?: string;
	model?: string;
	firstUser?: string;
	lastRole?: string;
	lastStopReason?: string;
	lastAt?: string;
	header?: SessionHeader;
	prompts: number;
	turns: number;
	/** Tool start times by call id, for a duration on the folded row. */
	toolStarts: Map<string, number>;
}

/** A pi session file folded for a dashboard tab, with its metadata. */
export interface SessionHistory {
	records: ChatRecord[];
	prompts: number;
	turns: number;
	provider?: string;
	model?: string;
	firstUser?: string;
	cwd?: string;
	sessionId?: string;
}

interface Entry {
	type?: string;
	timestamp?: string;
	id?: string;
	provider?: string;
	modelId?: string;
	message?: {
		role?: string;
		content?: unknown;
		timestamp?: number | string;
		provider?: string;
		model?: string;
		stopReason?: string;
		toolCallId?: string;
		toolName?: string;
		isError?: boolean;
	};
}

function iso(value: unknown): string {
	if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
	}
	return new Date().toISOString();
}

function textBlocks(content: unknown): { text: string; thinking: string } {
	let text = "";
	let thinking = "";
	if (typeof content === "string") return { text: content, thinking: "" };
	if (!Array.isArray(content)) return { text, thinking };
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const value = block as { type?: string; text?: unknown; thinking?: unknown };
		if (value.type === "text" && typeof value.text === "string") text += value.text;
		else if (value.type === "thinking" && typeof value.thinking === "string") thinking += value.thinking;
	}
	return { text, thinking };
}

function tidy(value: string, max: number): string {
	const flat = value.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatArgs(args: unknown): string {
	if (args === undefined || args === null) return "";
	if (typeof args === "string") return tidy(args, 300);
	if (typeof args === "object") {
		const command = (args as { command?: unknown }).command;
		if (typeof command === "string") return tidy(command, 300);
		try {
			return tidy(JSON.stringify(args), 300);
		} catch {
			return "";
		}
	}
	return tidy(String(args), 300);
}

/** Turn one pi session entry into zero or more dashboard records. */
export function convertSessionEntry(entry: Entry, tail: SessionTail, ts: string): ChatRecord[] {
	const out: ChatRecord[] = [];
	const message = entry.message;
	if (!message || typeof message !== "object") return out;
	const role = message.role;
	const at = iso(message.timestamp ?? entry.timestamp ?? ts);
	const base = { v: CHAT_FORMAT_VERSION, ts: at };

	if (role === "user") {
		const { text } = textBlocks(message.content);
		const body = text.trim();
		if (!body) return out;
		if (!tail.firstUser) tail.firstUser = body;
		tail.prompts += 1;
		tail.lastRole = "user";
		tail.lastAt = at;
		out.push({ ...base, seq: ++tail.seq, k: "user", text: body });
		return out;
	}

	if (role === "assistant") {
		const { text, thinking } = textBlocks(message.content);
		if (message.provider) tail.provider = message.provider;
		if (message.model) tail.model = message.model;
		tail.turns += 1;
		tail.lastRole = "assistant";
		tail.lastStopReason = message.stopReason;
		tail.lastAt = at;
		if (text.trim() || thinking.trim()) {
			out.push({
				...base,
				seq: ++tail.seq,
				k: "assistant",
				text: text.trim() || undefined,
				thinking: thinking.trim() || undefined,
			});
		}
		if (Array.isArray(message.content)) {
			for (const block of message.content) {
				if (!block || typeof block !== "object") continue;
				const call = block as { type?: string; id?: unknown; name?: unknown; arguments?: unknown };
				if (call.type !== "toolCall" || typeof call.id !== "string") continue;
				tail.toolStarts.set(call.id, Date.parse(at));
				if (tail.toolStarts.size > 200) tail.toolStarts.clear();
				out.push({
					...base,
					seq: ++tail.seq,
					k: "tool",
					id: call.id,
					name: typeof call.name === "string" ? call.name : "tool",
					args: formatArgs(call.arguments),
					status: "start",
				});
			}
		}
		return out;
	}

	if (role === "toolResult") {
		const { text } = textBlocks(message.content);
		const id = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		if (!id) return out;
		const started = tail.toolStarts.get(id);
		const durationMs = started !== undefined && Number.isFinite(started) ? Math.max(0, Date.parse(at) - started) : undefined;
		tail.toolStarts.delete(id);
		tail.lastRole = "toolResult";
		tail.lastAt = at;
		out.push({
			...base,
			seq: ++tail.seq,
			k: "tool",
			id,
			name: typeof message.toolName === "string" ? message.toolName : "tool",
			status: "end",
			isError: Boolean(message.isError),
			result: tidy(text, 400),
			durationMs,
		});
		return out;
	}

	return out;
}

/** Read a file line by line, without loading it all into memory at once. */
function* sessionLines(file: string, from: number): Generator<string> {
	const decoder = new StringDecoder("utf8");
	const handle = fs.openSync(file, "r");
	try {
		const buffer = Buffer.alloc(64 * 1024);
		let carry = "";
		let position = from;
		while (true) {
			const read = fs.readSync(handle, buffer, 0, buffer.length, position);
			if (read <= 0) break;
			position += read;
			const text = carry + decoder.write(buffer.subarray(0, read));
			const parts = text.split("\n");
			carry = parts.pop() ?? "";
			for (const line of parts) yield line;
		}
		carry += decoder.end();
		if (carry) yield carry;
	} finally {
		fs.closeSync(handle);
	}
}

/**
 * Fold a whole pi session file into dashboard records, for a resume or takeover.
 *
 * By default the *entire* file is read: a resumed tab must show the whole
 * conversation, not just its newest few thousand records. Callers may still
 * pass a record/byte cap for a deliberately partial view (the tests do), but the
 * dashboard never does. The file is parsed line by line so a 100 MB session does
 * not become two 100 MB strings. Returns undefined for a file without pi's
 * session header, which is not a session we can resume.
 */
export function readSessionHistory(
	file: string,
	maxRecords = Number.POSITIVE_INFINITY,
	maxBytes = Number.POSITIVE_INFINITY,
): SessionHistory | undefined {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(file);
	} catch {
		return undefined;
	}
	if (!stat.isFile() || stat.size === 0) return undefined;
	const header = readHeader(file);
	if (!header) return undefined;

	const from = Number.isFinite(maxBytes) && stat.size > maxBytes ? stat.size - maxBytes : 0;
	let skipFirst = from > 0;

	const tail: SessionTail = {
		offset: 0,
		records: [],
		seq: 0,
		prompts: 0,
		turns: 0,
		toolStarts: new Map(),
		header,
	};
	try {
		for (const line of sessionLines(file, from)) {
			if (skipFirst) {
				skipFirst = false;
				continue;
			}
			if (!line.trim()) continue;
			let entry: Entry;
			try {
				entry = JSON.parse(line) as Entry;
			} catch {
				continue;
			}
			if (entry.type === "model_change") {
				if (typeof entry.provider === "string") tail.provider = entry.provider;
				if (typeof entry.modelId === "string") tail.model = entry.modelId;
				continue;
			}
			if (entry.type === "message") {
				tail.records.push(...convertSessionEntry(entry, tail, entry.timestamp ?? new Date().toISOString()));
			}
		}
	} catch {
		return undefined;
	}

	const kept = maxRecords > 0 && Number.isFinite(maxRecords) ? tail.records.slice(-maxRecords) : tail.records;
	const records = kept.map((record, index) => ({ ...record, seq: index + 1 }));
	return {
		records,
		prompts: tail.prompts,
		turns: tail.turns,
		provider: tail.provider,
		model: tail.model,
		firstUser: tail.firstUser,
		cwd: header.cwd,
		sessionId: header.id,
	};
}

/** A pi session file that can be picked up and resumed in a dashboard tab. */
export interface ResumableSession {
	file: string;
	sessionId: string;
	name: string;
	/** A tab label the dashboard already gave this session, when it has one. */
	label?: string;
	/**
	 * Set for a closed dashboard chat with no pi session in the catalogue. It is
	 * reopened in place, keeping its chat id and the transcript already on disk.
	 */
	chatId?: string;
	/** The closed chat's pi session file, when one still exists and can be resumed. */
	reopenFile?: string;
	cwd: string;
	createdAt: string;
	updatedAt: string;
	provider?: string;
	model?: string;
}

export interface ResumableOptions {
	agentDir?: string;
	sessionsDir?: string;
	now?: number;
	maxAgeMs?: number;
	limit?: number;
	maxFiles?: number;
	/** Files already driven by a live dashboard chat or terminal pi. */
	excludeFiles?: Iterable<string>;
}

const DEFAULT_RESUME_LIMIT = Number.POSITIVE_INFINITY;
const DEFAULT_RESUME_MAX_FILES = Number.POSITIVE_INFINITY;
const DEFAULT_RESUME_AGE_MS = Number.POSITIVE_INFINITY;
/** Enough of a session's beginning to find its first prompt and model. */
const RESUME_HEAD_BYTES = 512 * 1024;

interface SessionHead {
	firstUser?: string;
	provider?: string;
	model?: string;
}

function readSessionHead(file: string, size: number, maxBytes: number): SessionHead {
	let text = "";
	try {
		const length = Math.min(size, maxBytes);
		const handle = fs.openSync(file, "r");
		try {
			const buffer = Buffer.alloc(length);
			const read = fs.readSync(handle, buffer, 0, length, 0);
			text = buffer.subarray(0, read).toString("utf8");
		} finally {
			fs.closeSync(handle);
		}
	} catch {
		return {};
	}
	if (size > maxBytes) {
		const cut = text.lastIndexOf("\n");
		text = cut >= 0 ? text.slice(0, cut) : "";
	}
	const head: SessionHead = {};
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let entry: Entry;
		try {
			entry = JSON.parse(line) as Entry;
		} catch {
			continue;
		}
		if (entry.type === "model_change") {
			if (typeof entry.provider === "string") head.provider = entry.provider;
			if (typeof entry.modelId === "string") head.model = entry.modelId;
			continue;
		}
		if (entry.type !== "message" || !entry.message) continue;
		const message = entry.message;
		if (message.provider) head.provider = message.provider;
		if (message.model) head.model = message.model;
		if (message.role === "user" && !head.firstUser) {
			const { text: body } = textBlocks(message.content);
			if (body.trim()) head.firstUser = body.trim();
		}
	}
	return head;
}

/**
 * Recently written pi session files, newest first, for the dashboard's resume
 * picker. This is a catalogue only: it reads the header and a bounded beginning
 * of each file, never the whole transcript, and callers must exclude files that
 * a live process is still writing.
 */
export function listResumableSessions(opts: ResumableOptions = {}): ResumableSession[] {
	const now = opts.now ?? Date.now();
	const sessionsDir = opts.sessionsDir ?? (opts.agentDir ? path.join(opts.agentDir, "sessions") : piSessionsDir());
	const limit = opts.limit ?? DEFAULT_RESUME_LIMIT;
	const maxFiles = opts.maxFiles ?? DEFAULT_RESUME_MAX_FILES;
	const maxAgeMs = opts.maxAgeMs ?? DEFAULT_RESUME_AGE_MS;
	const excluded = new Set(opts.excludeFiles ?? []);
	const out: ResumableSession[] = [];
	for (const info of listSessionFiles(sessionsDir, now, maxAgeMs, maxFiles)) {
		if (excluded.has(info.file)) continue;
		const header = readHeader(info.file);
		if (!header) continue;
		const head = readSessionHead(info.file, info.size, RESUME_HEAD_BYTES);
		const name = head.firstUser ? deriveChatName(head.firstUser) : `pi ${header.id.slice(0, 8)}`;
		out.push({
			file: info.file,
			sessionId: header.id,
			name,
			cwd: header.cwd,
			createdAt: header.timestamp,
			updatedAt: new Date(info.mtimeMs).toISOString(),
			provider: head.provider,
			model: head.model,
		});
		if (out.length >= limit) break;
	}
	return out;
}

/** Is this pid still the same live pi process we discovered? */
export function processMatches(pid: number, startedMs?: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	const dir = `/proc/${pid}`;
	try {
		const stat = fs.readFileSync(`${dir}/stat`, "utf8");
		if (statState(stat) === "Z") return false;
		if (startedMs && startedMs > 0) {
			const boot = bootTimeMs("/proc");
			const actual = boot !== undefined ? processStartMs(stat, boot) : undefined;
			// Start time is the reliable identity check: a reused pid has a new one.
			if (actual !== undefined && Math.abs(actual - startedMs) > 2000) return false;
		}
		try {
			const cmdline = fs.readFileSync(`${dir}/cmdline`, "utf8");
			if (cmdline && !isPiCommandLine(cmdline)) return false;
		} catch {
			/* cmdline can be unreadable while the process is still ours */
		}
		return true;
	} catch {
		try {
			process.kill(pid, 0);
			return true;
		} catch (err: any) {
			return err?.code === "EPERM";
		}
	}
}

export type StopResult = "signaled" | "gone" | "denied" | "failed";

/** Ask a discovered terminal pi to shut down gracefully. */
export function terminatePi(pid: number, startedMs?: number): StopResult {
	if (!processMatches(pid, startedMs)) return "gone";
	try {
		process.kill(pid, "SIGTERM");
		return "signaled";
	} catch (err: any) {
		if (err?.code === "ESRCH") return "gone";
		if (err?.code === "EPERM") return "denied";
		return "failed";
	}
}

function parseHeader(line: string): SessionHeader | undefined {
	try {
		const parsed = JSON.parse(line) as { type?: string; id?: unknown; cwd?: unknown; timestamp?: unknown };
		if (parsed.type !== "session" || typeof parsed.id !== "string") return undefined;
		return {
			id: parsed.id,
			cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
			timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : new Date().toISOString(),
		};
	} catch {
		return undefined;
	}
}

function readHeader(file: string): SessionHeader | undefined {
	let handle: number | undefined;
	try {
		handle = fs.openSync(file, "r");
		const buffer = Buffer.alloc(64 * 1024);
		const read = fs.readSync(handle, buffer, 0, buffer.length, 0);
		const text = buffer.subarray(0, read).toString("utf8");
		const line = text.split("\n")[0] ?? "";
		return parseHeader(line);
	} catch {
		return undefined;
	} finally {
		if (handle !== undefined) {
			try {
				fs.closeSync(handle);
			} catch {
				/* ignore */
			}
		}
	}
}

/** pi's session root, honouring `--session-dir`'s environment variable. */
export function piSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.PI_CODING_AGENT_SESSION_DIR?.trim();
	if (explicit) {
		if (explicit === "~") return os.homedir();
		if (explicit.startsWith("~/")) return path.join(os.homedir(), explicit.slice(2));
		return path.resolve(explicit);
	}
	return path.join(piAgentDir(env), "sessions");
}

function listSessionFiles(root: string, now: number, maxAgeMs: number, maxFiles: number): SessionInfo[] {
	const out: SessionInfo[] = [];
	const add = (file: string): void => {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(file);
		} catch {
			return;
		}
		if (!stat.isFile() || !file.endsWith(".jsonl")) return;
		if (now - stat.mtimeMs > maxAgeMs) return;
		out.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
	};
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const full = path.join(root, entry.name);
		if (entry.isFile()) add(full);
		else if (entry.isDirectory()) {
			let children: fs.Dirent[];
			try {
				children = fs.readdirSync(full, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const child of children) if (child.isFile()) add(path.join(full, child.name));
		}
	}
	return out.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles);
}

// ---- the watcher -----------------------------------------------------------

export class ExternalSessionWatcher {
	private readonly headers = new Map<string, SessionHeader | undefined>();
	private readonly tails = new Map<string, SessionTail>();

	/** Read whatever the session file appended since the last call. */
	read(file: string): SessionTail | undefined {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(file);
		} catch {
			this.tails.delete(file);
			return undefined;
		}
		let tail = this.tails.get(file);
		if (!tail || stat.size < tail.offset) {
			// A long-running session can be many megabytes of history. The tab shows
			// a bounded transcript anyway, so start near the end instead of paying
			// for the whole file on the first scan.
			const start = stat.size > MAX_INITIAL_READ_BYTES ? stat.size - MAX_INITIAL_READ_BYTES : 0;
			tail = {
				offset: start,
				records: [],
				seq: 0,
				prompts: 0,
				turns: 0,
				toolStarts: new Map(),
				header: this.headers.get(file),
			};
			this.tails.set(file, tail);
			if (!tail.header) tail.header = this.header(file);
		}

		if (stat.size === tail.offset) {
			if (!tail.header) tail.header = this.header(file);
			return tail;
		}

		let chunk = "";
		try {
			const handle = fs.openSync(file, "r");
			try {
				const buffer = Buffer.alloc(stat.size - tail.offset);
				const read = fs.readSync(handle, buffer, 0, buffer.length, tail.offset);
				chunk = buffer.subarray(0, read).toString("utf8");
			} finally {
				fs.closeSync(handle);
			}
		} catch {
			return tail;
		}

		const cut = chunk.lastIndexOf("\n");
		if (cut < 0) return tail;
		const complete = chunk.slice(0, cut + 1);
		for (const line of complete.split("\n")) {
			if (!line.trim()) continue;
			let entry: Entry;
			try {
				entry = JSON.parse(line) as Entry;
			} catch {
				continue;
			}
			if (!tail.header && entry.type === "session") {
				tail.header = parseHeader(line);
				if (tail.header) this.headers.set(file, tail.header);
			}
			if (entry.type === "model_change") {
				if (typeof entry.provider === "string") tail.provider = entry.provider;
				if (typeof entry.modelId === "string") tail.model = entry.modelId;
				continue;
			}
			if (entry.type === "message") {
				tail.records.push(...convertSessionEntry(entry, tail, entry.timestamp ?? new Date().toISOString()));
			}
		}
		tail.offset += Buffer.byteLength(complete, "utf8");
		if (tail.records.length > MAX_RECORDS) tail.records = tail.records.slice(-MAX_RECORDS);
		return tail;
	}

	private header(file: string): SessionHeader | undefined {
		if (this.headers.has(file)) return this.headers.get(file);
		const header = readHeader(file);
		this.headers.set(file, header);
		return header;
	}

	forget(file: string): void {
		this.tails.delete(file);
		this.headers.delete(file);
	}

	clear(): void {
		this.tails.clear();
		this.headers.clear();
	}

	/**
	 * The external sessions that are live right now. `procs: null` means /proc
	 * could not be read; the reader then reports sessions modified in the last
	 * two minutes, which is the best available evidence.
	 */
	discover(opts: DiscoverOptions = {}): ExternalSession[] {
		const now = opts.now ?? Date.now();
		const sessionsDir = opts.sessionsDir ?? (opts.agentDir ? path.join(opts.agentDir, "sessions") : piSessionsDir());
		const limit = opts.limit ?? DEFAULT_LIMIT;
		const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
		const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
		const excludedPids = new Set(opts.excludePids ?? []);
		const excludedFiles = new Set(opts.excludeFiles ?? []);
		const scanned = opts.procs === undefined ? scanPiProcesses() : opts.procs;
		// The dashboard's own pi children are already CHAT tabs. Treating them as
		// terminal sessions creates duplicate tabs attached to old session files.
		const procs = scanned?.filter((proc) => !excludedPids.has(proc.pid));
		const files = listSessionFiles(sessionsDir, now, maxAgeMs, maxFiles).filter(
			(info) => !excludedFiles.has(info.file),
		);
		const snapByFile = new Map<string, AgentSnapshot>();
		for (const snap of opts.snapshots ?? []) {
			if (!snap.sessionFile || excludedFiles.has(snap.sessionFile)) continue;
			if (snap.pid && excludedPids.has(snap.pid)) continue;
			snapByFile.set(snap.sessionFile, snap);
		}

		const findings: ExternalSession[] = [];
		const usedFiles = new Set<string>();
		const usedPids = new Set<number>();

		if (procs === null || procs === undefined) {
			// No process table: trust recent writes.
			for (const info of files) {
				if (now - info.mtimeMs > RECENT_FALLBACK_MS) continue;
				if (findings.length >= limit) break;
				const session = this.fromFile(info, undefined, snapByFile.get(info.file), now, true);
				if (session) {
					findings.push(session);
					usedFiles.add(info.file);
				}
			}
		} else {
			// Score every (process, file) pair, then greedily take the strongest
			// links. A fresh session matches on start time; a resumed one on cwd
			// and recent activity.
			const pairs: Array<{ proc: PiProcess; info: SessionInfo; score: number; header?: SessionHeader }> = [];
			for (const proc of procs) {
				for (const info of files) {
					const header = this.header(info.file);
					if (!header) continue;
					// A known cwd that differs is proof this is not the process's session,
					// regardless of how recently the file was touched.
					if (proc.cwd && header.cwd && !samePath(proc.cwd, header.cwd)) continue;
					let score = 0;
					if (proc.cwd && header.cwd && samePath(proc.cwd, header.cwd)) score += 4;
					const headerMs = Date.parse(header.timestamp);
					if (proc.startedMs > 0 && Number.isFinite(headerMs)) {
						const dt = Math.abs(headerMs - proc.startedMs);
						if (dt < 15_000) score += 8;
						else if (dt < 120_000) score += 5;
						else if (dt < 600_000) score += 2;
					}
					if (proc.startedMs > 0 && info.mtimeMs >= proc.startedMs - 15_000) score += 3;
					if (now - info.mtimeMs < 600_000) score += 1;
					if (score === 0) continue;
					pairs.push({ proc, info, score, header });
				}
			}
			pairs.sort((a, b) => b.score - a.score || b.info.mtimeMs - a.info.mtimeMs);
			for (const pair of pairs) {
				if (findings.length >= limit) break;
				if (usedPids.has(pair.proc.pid) || usedFiles.has(pair.info.file)) continue;
				const session = this.fromFile(pair.info, pair.proc, snapByFile.get(pair.info.file), now, true);
				if (!session) continue;
				findings.push(session);
				usedPids.add(pair.proc.pid);
				usedFiles.add(pair.info.file);
			}

			// A live session can fail to pair with /proc: resumed files have an old
			// header, /proc cwd may be unreadable, or the pi runs on another host
			// that shares the session directory. A file still being written is
			// strong evidence of an open conversation; show it rather than losing
			// the tab. Dashboard-owned files are excluded by the caller.
			for (const info of files) {
				if (findings.length >= limit) break;
				if (usedFiles.has(info.file) || now - info.mtimeMs > RECENT_UNMATCHED_MS) continue;
				const session = this.fromFile(info, undefined, snapByFile.get(info.file), now, true);
				// Only an actively working transcript is strong enough evidence.
				// A merely touched file with an old final answer is usually an idle
				// session, not a live remote one.
				if (!session || session.status !== "busy") continue;
				findings.push(session);
				usedFiles.add(info.file);
			}

			// A pi started seconds ago has no session file yet (pi only writes after
			// the first assistant reply). Show the terminal process anyway.
			for (const proc of procs) {
				if (findings.length >= limit) break;
				if (usedPids.has(proc.pid) || !proc.tty) continue;
				findings.push(processOnly(proc, now));
				usedPids.add(proc.pid);
			}
		}

		// A reporter snapshot can prove a session is live even if /proc was not
		// readable; only use it when the pid is alive and the file was not already
		// claimed above.
		if (procs === null || procs === undefined) {
			for (const snap of opts.snapshots ?? []) {
				if (findings.length >= limit) break;
				if (!snap.sessionFile || usedFiles.has(snap.sessionFile)) continue;
				if (excludedFiles.has(snap.sessionFile) || (snap.pid && excludedPids.has(snap.pid))) continue;
				if (!snap.pid || !alive(snap.pid)) continue;
				const info: SessionInfo = { file: snap.sessionFile, mtimeMs: now, size: 0 };
				const session = this.fromFile(info, undefined, snap, now, true);
				if (session) {
					findings.push(session);
					usedFiles.add(snap.sessionFile);
				}
			}
		}

		// Stable tab order: oldest conversation first.
		findings.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
		// Do not grow the tail map forever as sessions come and go; a forgotten
		// file is simply re-read (from its bounded tail) if it comes back.
		if (this.tails.size > 40) {
			for (const file of this.tails.keys()) if (!usedFiles.has(file)) this.tails.delete(file);
		}
		return findings;
	}

	private fromFile(
		info: SessionInfo,
		proc: PiProcess | undefined,
		snap: AgentSnapshot | undefined,
		now: number,
		live: boolean,
	): ExternalSession | undefined {
		const tail = this.read(info.file);
		if (!tail) return undefined;
		const header = tail.header ?? this.header(info.file);
		const records = tail.records;
		if (records.length === 0) {
			records.push({
				v: CHAT_FORMAT_VERSION,
				seq: ++tail.seq,
				ts: new Date(now).toISOString(),
				k: "note",
				level: "info",
				text: "pi session found; waiting for its first message",
			});
		}
		// A reporter snapshot can lag behind the transcript (it updates on its own
		// schedule). Never let a stale "idle" grey out a session whose newest entry
		// is a user prompt, tool call or tool result: busy wins. Error/closed stay
		// authoritative, so a real failure is not hidden behind orange.
		const derived = deriveStatus(tail);
		let status = snap ? snapshotStatus(snap.status) : derived;
		if (derived === "busy" && status !== "error" && status !== "closed") status = "busy";
		const firstUser = tail.firstUser;
		const name =
			(firstUser ? deriveChatName(firstUser) : undefined) ||
			snap?.goal ||
			(snap?.name && snap.name !== "agent" ? snap.name : undefined) ||
			`pi ${header?.id.slice(0, 8) ?? info.file.slice(-8)}`;
		return {
			id: `pi:${header?.id ?? info.file}`,
			kind: "session",
			name,
			cwd: header?.cwd || snap?.cwd || proc?.cwd || "",
			provider: snap?.provider ?? tail.provider,
			model: snap?.model ?? tail.model,
			status: live ? status : "closed",
			createdAt: header?.timestamp ?? iso(proc?.startedMs ?? info.mtimeMs),
			updatedAt: new Date(Math.max(info.mtimeMs, snap ? Date.parse(snap.updatedAt) : 0) || now).toISOString(),
			pid: proc?.pid ?? snap?.pid,
			tty: proc?.tty,
			startedMs: proc?.startedMs || undefined,
			sessionFile: info.file,
			records,
			offset: tail.offset,
			prompts: tail.prompts || snap?.turn || 0,
			turns: tail.turns,
		};
	}
}

function samePath(a: string, b: string): boolean {
	if (a === b) return true;
	try {
		return fs.realpathSync(a) === fs.realpathSync(b);
	} catch {
		return false;
	}
}

function alive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		return err?.code === "EPERM";
	}
}

function deriveStatus(tail: SessionTail): ChatStatus {
	if (tail.lastRole === "user" || tail.lastRole === "toolResult") return "busy";
	if (tail.lastRole === "assistant") return tail.lastStopReason === "toolUse" ? "busy" : "idle";
	return "idle";
}

export function snapshotStatus(status: AgentSnapshot["status"] | undefined): ChatStatus {
	switch (status) {
		case "starting":
			return "starting";
		case "thinking":
		case "streaming":
		case "tool":
			return "busy";
		case "waiting":
		case "idle":
			return "idle";
		case "error":
			return "error";
		case "ended":
			return "closed";
		default:
			return "idle";
	}
}

function processOnly(proc: PiProcess, now: number): ExternalSession {
	const ts = iso(proc.startedMs || now);
	const where = proc.tty ? `terminal ${proc.tty}` : "another window";
	return {
		id: `proc:${proc.pid}`,
		kind: "process",
		name: `pi · ${proc.tty ?? proc.pid}`,
		cwd: proc.cwd ?? "",
		status: "idle",
		createdAt: ts,
		updatedAt: ts,
		pid: proc.pid,
		tty: proc.tty,
		startedMs: proc.startedMs || undefined,
		records: [
			{
				v: CHAT_FORMAT_VERSION,
				seq: 1,
				ts,
				k: "note",
				level: "info",
				text: `pi is running in ${where} (pid ${proc.pid}); press t here to take it over`,
			},
		],
		offset: 0,
		prompts: 0,
		turns: 0,
	};
}
