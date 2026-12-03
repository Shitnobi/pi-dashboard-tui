/**
 * Wire protocol (v1) — reader side.
 *
 * VENDORED MIRROR of pi-dashboard/src/protocol.ts. The reporter
 * (pi-dashboard, a pi extension) is the authority; this copy only holds the
 * shapes, defaults, and readers the TUI needs. Keep both in sync and bump
 * PROTOCOL_VERSION on any breaking change. PROTOCOL.md documents the contract
 * for humans and for other writers.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROTOCOL_VERSION = 1;

/** The dashboard spec asks for roughly this much activity text per agent. */
export const SUMMARY_MAX = 240;

export const DEFAULT_INTERVAL_MS = 2000;
export const DEFAULT_TTL_MS = 12_000;
export const DEFAULT_ENDED_GRACE_MS = 30_000;

export type AgentStatus =
	| "starting"
	| "thinking"
	| "streaming"
	| "tool"
	| "waiting"
	| "idle"
	| "error"
	| "ended";

/** How an agent's `goal` was produced (added in pi-dashboard 0.3.0). */
export type GoalSource = "model" | "prompt";

/** Longest published goal, in characters. */
export const GOAL_MAX = 96;

export interface AgentSnapshot {
	v: number;
	kind: "agent";
	sessionKey: string;
	sessionId: string;
	sessionFile?: string;
	name: string;
	label?: string;
	pid: number;
	host: string;
	cwd: string;
	mode: string;
	parentSessionKey?: string;
	parentSessionFile?: string;
	parentSessionId?: string;
	provider?: string;
	model?: string;
	modelName?: string;
	api?: string;
	thinking?: string;
	/** The pi-dashboard version that wrote this snapshot, e.g. "0.2.0". */
	reporterVersion?: string;
	status: AgentStatus;
	statusSince: string;
	phase: string;
	summary: string;
	activity: string;
	/** <= GOAL_MAX chars: what this session is for, derived from the request that
	 *  opened the thread rather than from what it happens to be doing now. */
	goal?: string;
	/** "model" when a small model call wrote the goal, "prompt" when it was
	 *  derived from the opening prompt by rule (the fallback). */
	goalSource?: GoalSource;
	/** <= SUMMARY_MAX chars: the opening request itself, verbatim. */
	task?: string;
	turn: number;
	tools: number;
	toolErrors: number;
	contextPct?: number;
	tokens?: number;
	/** Optional model context window, when the writer knows it. */
	contextWindow?: number;
	/** Optional measured output speed (tok/s), when the writer already has one. */
	tokensPerSecond?: number;
	startedAt: string;
	updatedAt: string;
	endedAt?: string | null;
	seq: number;
}

export type SwarmStatus = "planned" | "running" | "done" | "failed" | "cancelled";

/**
 * One member of a declared swarm. Only `name`/`model`/`status` are declarations;
 * `sessionKey` (written from `sessionFile`/`sessionId` by the reporter) is what
 * lets the reader attach live progress to the member.
 */
export interface SwarmMember {
	name?: string;
	model?: string;
	status?: AgentStatus;
	sessionKey?: string;
	sessionFile?: string;
	sessionId?: string;
}

export interface SwarmSnapshot {
	v: number;
	kind: "swarm";
	swarmKey: string;
	ownerSessionKey: string;
	ownerName?: string;
	label: string;
	count: number;
	models: string[];
	status: SwarmStatus;
	members?: SwarmMember[];
	createdAt: string;
	updatedAt: string;
	endedAt?: string | null;
}

export interface EventRecord {
	v: number;
	ts: string;
	sessionKey: string;
	name: string;
	kind: "prompt" | "tool" | "status" | "model" | "error" | "end" | "swarm";
	text: string;
}

// ---- paths + config --------------------------------------------------------

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.PI_DASHBOARD_DIR;
	if (explicit && explicit.trim()) return path.resolve(explicit.trim());
	const home = env.HOME ?? os.homedir();
	return path.join(home, ".pi", "agent", "dashboard");
}

export const agentsDir = (dir: string): string => path.join(dir, "agents");
export const swarmsDir = (dir: string): string => path.join(dir, "swarms");
export const eventsPath = (dir: string): string => path.join(dir, "events.jsonl");

export function intEnv(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[name];
	if (!raw) return fallback;
	const n = Number.parseInt(raw, 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ---- validation ------------------------------------------------------------

export function isAgentSnapshot(value: unknown): value is AgentSnapshot {
	const v = value as AgentSnapshot | null;
	if (!v || typeof v !== "object") return false;
	if (v.kind !== "agent") return false;
	if (typeof v.sessionKey !== "string" || v.sessionKey.length === 0) return false;
	if (v.v !== PROTOCOL_VERSION) return false;
	if (typeof v.name !== "string") return false;
	if (typeof v.pid !== "number") return false;
	if (typeof v.status !== "string") return false;
	if (typeof v.summary !== "string") return false;
	return true;
}

export function isSwarmSnapshot(value: unknown): value is SwarmSnapshot {
	const v = value as SwarmSnapshot | null;
	if (!v || typeof v !== "object") return false;
	if (v.kind !== "swarm") return false;
	if (v.v !== PROTOCOL_VERSION) return false;
	if (typeof v.swarmKey !== "string" || v.swarmKey.length === 0) return false;
	if (typeof v.ownerSessionKey !== "string") return false;
	if (typeof v.label !== "string") return false;
	if (typeof v.count !== "number") return false;
	if (!Array.isArray(v.models)) return false;
	return true;
}

export function isEventRecord(value: unknown): value is EventRecord {
	const v = value as EventRecord | null;
	if (!v || typeof v !== "object") return false;
	return typeof v.ts === "string" && typeof v.text === "string" && typeof v.kind === "string";
}

// ---- readers ---------------------------------------------------------------

function listJson(dir: string): string[] {
	try {
		return fs
			.readdirSync(dir)
			.filter((n) => n.endsWith(".json") && !n.startsWith("."))
			.map((n) => path.join(dir, n));
	} catch {
		return [];
	}
}

export function readAgentSnapshots(dir: string): AgentSnapshot[] {
	const out: AgentSnapshot[] = [];
	for (const file of listJson(agentsDir(dir))) {
		try {
			const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
			if (isAgentSnapshot(parsed)) out.push(parsed);
		} catch {
			/* mid-write or corrupt: the heartbeat will replace it */
		}
	}
	return out;
}

export function readSwarmSnapshots(dir: string): SwarmSnapshot[] {
	const out: SwarmSnapshot[] = [];
	for (const file of listJson(swarmsDir(dir))) {
		try {
			const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
			if (isSwarmSnapshot(parsed)) out.push(parsed);
		} catch {
			/* ignore */
		}
	}
	return out;
}

/**
 * Tail the activity log. Reads the rotated file only when `limit` lines are not
 * available in the current one. Never throws.
 */
export function readRecentEvents(dir: string, limit = 200): EventRecord[] {
	const files = [eventsPath(dir), path.join(dir, "events.1.jsonl")];
	const out: EventRecord[] = [];
	for (const file of files) {
		let text: string;
		try {
			text = fs.readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const lines = text.split("\n").filter((l) => l.trim().length > 0);
		const take = lines.slice(Math.max(0, lines.length - limit));
		const parsed: EventRecord[] = [];
		for (const line of take) {
			try {
				const rec = JSON.parse(line);
				if (isEventRecord(rec)) parsed.push(rec);
			} catch {
				/* skip torn line */
			}
		}
		out.unshift(...parsed);
		if (out.length >= limit) break;
	}
	return out.slice(-limit);
}
