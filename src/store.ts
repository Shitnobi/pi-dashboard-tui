/**
 * Fleet model: read the shared state directory, prove which sessions are alive,
 * link sub-agents to their manager, and watch for changes in real time.
 *
 * Three sources of truth are combined, in this order:
 *   1. the heartbeat timestamp in each snapshot (is the writer still ticking?),
 *   2. the pid on this host (did the process disappear?),
 *   3. the explicit `ended` marker written on a clean shutdown.
 * A session is only dropped when at least one of them says it is gone, so a
 * temporarily slow writer is shown as "NO SIGNAL" instead of vanishing.
 */
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
	DEFAULT_ENDED_GRACE_MS,
	DEFAULT_TTL_MS,
	agentsDir,
	readAgentSnapshots,
	readSwarmSnapshots,
	swarmsDir,
	type AgentSnapshot,
	type AgentStatus,
	type SwarmSnapshot,
} from "./protocol.ts";

import { resolveSwarmMembers, type MemberView } from "./swarm.ts";
import { TokenSpeedMeter } from "./tokenspeed.ts";

export type SortMode = "spawn" | "busy" | "name";

export interface AgentView {
	snap: AgentSnapshot;
	key: string;
	/** Heartbeat older than the TTL: the writer is stuck or gone. */
	stale: boolean;
	ended: boolean;
	/** Milliseconds since the session started. */
	ageMs: number;
	heartbeatAgeMs: number;
	/** Milliseconds in the current status. */
	statusAgeMs: number;
	provider: string;
	model: string;
	name: string;
	/** Measured output speed, when a recent token counter or writer supplied one. */
	tokensPerSecond?: number;
}

export interface SwarmView {
	snap: SwarmSnapshot;
	ageMs: number;
	ended: boolean;
	/** Declared members, each resolved to a live session where possible. */
	members: MemberView[];
}

export interface Group {
	/** Session key of the managing (root) agent. */
	key: string;
	root: AgentView;
	/** Direct sub-agent sessions, oldest first. */
	children: AgentView[];
	/** Declared swarms owned by this session. */
	swarms: SwarmView[];
}

export interface Fleet {
	dir: string;
	host: string;
	agents: AgentView[];
	groups: Group[];
	swarms: SwarmView[];
	liveCount: number;
	busyCount: number;
	idleCount: number;
	staleCount: number;
	errorCount: number;
	loadedAt: number;
	readError?: string;
}

export interface BuildOptions {
	ttlMs?: number;
	endedGraceMs?: number;
	now?: number;
	host?: string;
	sort?: SortMode;
	/** Session key → token speed already measured by the caller. */
	tokenSpeeds?: Map<string, number>;
}

const ALIVE_STATUSES: AgentStatus[] = ["starting", "thinking", "streaming", "tool", "waiting"];

export function isBusy(status: AgentStatus): boolean {
	return ALIVE_STATUSES.includes(status);
}

export function agentKeyFor(idOrPath: string): string {
	return crypto.createHash("sha256").update(idOrPath).digest("hex").slice(0, 10);
}

/**
 * Add externally discovered sessions without duplicating a reporter's snapshot.
 * A reporter already describing the same session wins: it has richer fields.
 */
export function mergeAgentSnapshots(
	base: AgentSnapshot[],
	extra: AgentSnapshot[],
	host = os.hostname(),
	labelFor?: (snap: AgentSnapshot) => string | undefined,
): AgentSnapshot[] {
	if (extra.length === 0 && !labelFor) return base;
	const files = new Set(base.map((snap) => snap.sessionFile).filter((file): file is string => Boolean(file)));
	const ids = new Set(base.map((snap) => snap.sessionId).filter((id): id is string => Boolean(id)));
	const keys = new Set(base.map((snap) => snap.sessionKey));
	const pids = new Set(
		base.filter((snap) => snap.status !== "ended" && snap.host === host && snap.pid > 0).map((snap) => snap.pid),
	);
	const out = base.map((snap) => {
		const label = labelFor?.(snap);
		return label && label !== snap.name ? { ...snap, name: label } : snap;
	});
	for (const snap of extra) {
		if (snap.sessionFile && files.has(snap.sessionFile)) continue;
		if (snap.sessionId && ids.has(snap.sessionId)) continue;
		if (keys.has(snap.sessionKey)) continue;
		if (snap.host === host && snap.pid > 0 && pids.has(snap.pid)) continue;
		out.push(snap);
		if (snap.sessionFile) files.add(snap.sessionFile);
		if (snap.sessionId) ids.add(snap.sessionId);
		keys.add(snap.sessionKey);
		if (snap.pid > 0) pids.add(snap.pid);
	}
	return out;
}

/** Can this host prove the pid is dead? Never treat an unreadable pid as dead. */
export function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		return err?.code === "EPERM";
	}
}

function toView(
	snap: AgentSnapshot,
	now: number,
	ttlMs: number,
	localHost: string,
	tokenSpeeds?: Map<string, number>,
): AgentView {
	const updated = Date.parse(snap.updatedAt ?? "");
	const statusSince = Date.parse(snap.statusSince ?? "");
	const started = Date.parse(snap.startedAt ?? "");
	const heartbeatAgeMs = Number.isFinite(updated) ? now - updated : Number.POSITIVE_INFINITY;
	const ended = snap.status === "ended" || Boolean(snap.endedAt);
	// A snapshot from another host cannot be pid-checked; rely on heartbeats only.
	const heartbeatStale = heartbeatAgeMs > ttlMs;
	const pidDead = snap.host === localHost && !pidAlive(snap.pid);
	return {
		snap,
		key: snap.sessionKey,
		stale: !ended && (heartbeatStale || pidDead),
		ended,
		ageMs: Number.isFinite(started) ? now - started : 0,
		heartbeatAgeMs,
		statusAgeMs: Number.isFinite(statusSince) ? now - statusSince : 0,
		provider: snap.provider ?? "?",
		model: snap.model ?? snap.modelName ?? "?",
		name: snap.name || snap.sessionId || snap.sessionKey,
		// A supplied map is the meter's fresh answer; without one, trust a writer
		// that already published a rate.
		tokensPerSecond: tokenSpeeds ? tokenSpeeds.get(snap.sessionKey) : snap.tokensPerSecond,
	};
}

/**
 * Turn raw snapshots into the grouped fleet the pages render. Pure apart from
 * the pid probe, and deterministic for a given `now`.
 */
export function buildFleet(
	dir: string,
	agents: AgentSnapshot[],
	swarms: SwarmSnapshot[],
	opts: BuildOptions = {},
): Fleet {
	const now = opts.now ?? Date.now();
	const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
	const graceMs = opts.endedGraceMs ?? DEFAULT_ENDED_GRACE_MS;
	const localHost = opts.host ?? os.hostname();
	const sort = opts.sort ?? "spawn";

	const byKey = new Map<string, AgentView>();
	const byFile = new Map<string, AgentView>();
	const byId = new Map<string, AgentView>();
	const views: AgentView[] = [];

	for (const snap of agents) {
		const view = toView(snap, now, ttlMs, localHost, opts.tokenSpeeds);
		// Drop sessions that ended long ago: the fade-out window has passed.
		if (view.ended) {
			const endedAt = Date.parse(snap.endedAt ?? snap.updatedAt ?? "");
			if (Number.isFinite(endedAt) && now - endedAt > graceMs) continue;
		}
		views.push(view);
		byKey.set(view.key, view);
		if (snap.sessionFile) byFile.set(snap.sessionFile, view);
		if (snap.sessionId) byId.set(snap.sessionId, view);
	}

	const parentOf = (view: AgentView): AgentView | undefined => {
		const { snap } = view;
		if (snap.parentSessionKey && byKey.has(snap.parentSessionKey)) return byKey.get(snap.parentSessionKey);
		if (snap.parentSessionFile && byFile.has(snap.parentSessionFile)) return byFile.get(snap.parentSessionFile);
		if (snap.parentSessionId && byId.has(snap.parentSessionId)) return byId.get(snap.parentSessionId);
		// The spawner may only have set the env var, which stores a key.
		if (snap.parentSessionFile && byKey.has(agentKeyFor(snap.parentSessionFile))) {
			return byKey.get(agentKeyFor(snap.parentSessionFile));
		}
		return undefined;
	};

	const groups = new Map<string, Group>();
	for (const view of views) {
		const parent = parentOf(view);
		const groupKey = parent ? parent.key : view.key;
		const existing = groups.get(groupKey);
		if (existing) {
			if (parent) existing.children.push(view);
			continue;
		}
		const root = parent ?? view;
		groups.set(groupKey, {
			key: groupKey,
			root,
			children: parent ? [view] : [],
			swarms: [],
		});
	}

	const swarmViews: SwarmView[] = [];
	for (const snap of swarms) {
		const owner = byKey.get(snap.ownerSessionKey);
		const ended = snap.status === "done" || snap.status === "failed" || snap.status === "cancelled";
		const view: SwarmView = {
			snap,
			ageMs: Math.max(0, now - (Date.parse(snap.createdAt) || now)),
			ended,
			// Linking happens here, once, so every page and tile sees the same answer.
			members: resolveSwarmMembers(snap, views),
		};
		swarmViews.push(view);
		const group = owner ? groups.get(owner.key) : undefined;
		if (group) group.swarms.push(view);
	}

	for (const group of groups.values()) {
		group.children.sort((a, b) => Date.parse(a.snap.startedAt) - Date.parse(b.snap.startedAt));
		group.swarms.sort((a, b) => Date.parse(a.snap.createdAt) - Date.parse(b.snap.createdAt));
	}

	const sortedGroups = [...groups.values()].sort((a, b) => {
		if (sort === "name") return a.root.name.localeCompare(b.root.name);
		if (sort === "busy") {
			const ab = isBusy(a.root.snap.status) && !a.root.stale ? 0 : 1;
			const bb = isBusy(b.root.snap.status) && !b.root.stale ? 0 : 1;
			if (ab !== bb) return ab - bb;
		}
		return Date.parse(a.root.snap.startedAt) - Date.parse(b.root.snap.startedAt);
	});

	return {
		dir,
		host: localHost,
		agents: views,
		groups: sortedGroups,
		swarms: swarmViews,
		liveCount: views.length,
		busyCount: views.filter((v) => isBusy(v.snap.status) && !v.stale).length,
		idleCount: views.filter((v) => v.snap.status === "idle").length,
		staleCount: views.filter((v) => v.stale).length,
		errorCount: views.filter((v) => v.snap.status === "error").length,
		loadedAt: now,
	};
}

/** Case-insensitive match against everything a human might type into `/`. */
export function matchesFilter(view: AgentView, query: string): boolean {
	if (!query) return true;
	const q = query.toLowerCase();
	const hay = [
		view.name,
		view.snap.label ?? "",
		view.provider,
		view.model,
		view.snap.summary,
		view.snap.activity,
		view.snap.goal ?? "",
		view.snap.task ?? "",
		view.snap.cwd,
		view.snap.status,
		view.key,
	]
		.join(" ")
		.toLowerCase();
	return q.split(/\s+/).filter(Boolean).every((term) => hay.includes(term));
}

export function filterGroups(groups: Group[], query: string): Group[] {
	if (!query.trim()) return groups;
	return groups
		.map((g) => {
			if (matchesFilter(g.root, query)) return g;
			const children = g.children.filter((c) => matchesFilter(c, query));
			if (children.length === 0) return null;
			return { ...g, children };
		})
		.filter((g): g is Group => g !== null);
}

export interface StoreOptions {
	dir: string;
	ttlMs?: number;
	endedGraceMs?: number;
	/** Delete provably-dead snapshots while running. Set false for read-only mounts. */
	reap?: boolean;
	pollMs?: number;
	onError?: (err: unknown, what: string) => void;
}

/**
 * Watches the state directory. `fs.watch` gives instant updates where the
 * platform supports it; a cheap mtime poll every 500 ms covers the rest (and
 * catches events dropped while the TUI was busy).
 */
export class DashboardStore {
	private readonly opts: StoreOptions;
	private readonly tokenSpeeds = new TokenSpeedMeter();
	private watchers: fs.FSWatcher[] = [];
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private debounce: ReturnType<typeof setTimeout> | undefined;
	private listener: (() => void) | undefined;
	private lastSignature = "";

	constructor(opts: StoreOptions) {
		this.opts = opts;
	}

	get dir(): string {
		return this.opts.dir;
	}

	/** Read snapshots and build the fleet once. */
	load(
		sort: SortMode = "spawn",
		extraAgents: AgentSnapshot[] = [],
		labelFor?: (snap: AgentSnapshot) => string | undefined,
	): Fleet {
		const agents = readAgentSnapshots(this.opts.dir);
		const swarms = readSwarmSnapshots(this.opts.dir);
		if (this.opts.reap !== false) {
			try {
				this.reap(agents);
			} catch (err) {
				this.opts.onError?.(err, "reap");
			}
		}
		const merged = mergeAgentSnapshots(agents, extraAgents, os.hostname(), labelFor);
		const now = Date.now();
		const keys = new Set<string>();
		for (const snap of merged) {
			keys.add(snap.sessionKey);
			const updated = Date.parse(snap.updatedAt ?? "");
			this.tokenSpeeds.observe(
				snap.sessionKey,
				snap.tokens,
				Number.isFinite(updated) ? updated : now,
				snap.tokensPerSecond,
			);
			// Only a working turn can produce tokens. Pausing a finished session
			// keeps its final reading for the TTL, but stops the next turn's first
			// counter jump from being measured across the idle gap.
			const working = snap.status === "thinking" || snap.status === "streaming" || snap.status === "tool";
			if (!working) this.tokenSpeeds.pause(snap.sessionKey);
		}
		this.tokenSpeeds.retain(keys, now);
		const tokenSpeeds = new Map<string, number>();
		for (const key of keys) {
			const tps = this.tokenSpeeds.get(key, now);
			if (tps !== undefined) tokenSpeeds.set(key, tps);
		}
		return buildFleet(this.opts.dir, merged, swarms, {
			ttlMs: this.opts.ttlMs,
			endedGraceMs: this.opts.endedGraceMs,
			sort,
			tokenSpeeds,
		});
	}

	/** Cheap change fingerprint: file names plus mtimes in the two directories. */
	signature(): string {
		const parts: string[] = [];
		for (const dir of [agentsDir(this.opts.dir), swarmsDir(this.opts.dir)]) {
			try {
				for (const name of fs.readdirSync(dir).sort()) {
					try {
						const st = fs.statSync(path.join(dir, name));
						parts.push(`${name}:${st.mtimeMs}:${st.size}`);
					} catch {
						parts.push(`${name}:?`);
					}
				}
			} catch {
				parts.push(`${dir}:missing`);
			}
		}
		return parts.join("|");
	}

	/** Start watching. `fn` is called (debounced) whenever the directory changes. */
	watch(fn: () => void): () => void {
		this.stop();
		this.listener = fn;

		const watchDir = (dir: string): void => {
			try {
				const watcher = fs.watch(dir, { persistent: false }, () => this.notify());
				watcher.on("error", () => {
					/* directory replaced: the poll below picks it up */
				});
				this.watchers.push(watcher);
			} catch {
				/* missing directory: polling still works */
			}
		};

		watchDir(this.opts.dir);
		watchDir(agentsDir(this.opts.dir));
		watchDir(swarmsDir(this.opts.dir));

		const pollMs = this.opts.pollMs ?? 500;
		this.pollTimer = setInterval(() => {
			const sig = this.signature();
			if (sig !== this.lastSignature) {
				this.lastSignature = sig;
				this.notify();
			}
		}, pollMs);
		this.pollTimer.unref?.();
		this.lastSignature = this.signature();

		return () => this.stop();
	}

	private notify(): void {
		if (!this.listener) return;
		if (this.debounce) return;
		this.debounce = setTimeout(() => {
			this.debounce = undefined;
			this.listener?.();
		}, 80);
		this.debounce.unref?.();
	}

	stop(): void {
		for (const w of this.watchers) {
			try {
				w.close();
			} catch {
				/* ignore */
			}
		}
		this.watchers = [];
		if (this.pollTimer) clearInterval(this.pollTimer);
		this.pollTimer = undefined;
		if (this.debounce) clearTimeout(this.debounce);
		this.debounce = undefined;
		this.listener = undefined;
	}

	/**
	 * Delete snapshots we can prove are finished: cleanly ended sessions past the
	 * grace window, and same-host pids that no longer exist. Anything uncertain
	 * is left for the next pass.
	 */
	reap(agents?: AgentSnapshot[]): number {
		const now = Date.now();
		const graceMs = this.opts.endedGraceMs ?? DEFAULT_ENDED_GRACE_MS;
		const ttlMs = this.opts.ttlMs ?? DEFAULT_TTL_MS;
		const host = os.hostname();
		const list = agents ?? readAgentSnapshots(this.opts.dir);
		let removed = 0;
		for (const snap of list) {
			const endedAt = Date.parse(snap.endedAt ?? "");
			const updatedAt = Date.parse(snap.updatedAt ?? "");
			const endedLongAgo = Number.isFinite(endedAt) && now - endedAt > graceMs;
			const deadHere = snap.host === host && !pidAlive(snap.pid) && now - updatedAt > 2000;
			const hungForever =
				snap.host === host && !pidAlive(snap.pid) && Number.isFinite(updatedAt) && now - updatedAt > ttlMs * 10;
			if (!(endedLongAgo || deadHere || hungForever)) continue;
			try {
				fs.unlinkSync(path.join(agentsDir(this.opts.dir), `${snap.sessionKey}.json`));
				removed += 1;
			} catch {
				/* another reader won the race */
			}
		}
		return removed;
	}
}
