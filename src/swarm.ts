/**
 * Swarm membership: who a declared group actually contains, and what those
 * members are doing right now.
 *
 * A swarm snapshot is *declared* by its owner, so on its own it is a promise:
 * "three agents are working on this". The reader makes it real by resolving each
 * declared member to a live session in the fleet:
 *
 *   1. `sessionKey` (or `sessionFile` / `sessionId`) — the writer normalises
 *      these, so a producer that knows the child's identity gets an exact link;
 *   2. `name` — matched against live session names, preferring the owner's own
 *      children, and only when the match is unambiguous;
 *   3. `model` — as a last resort for a member with no name, again only when
 *      exactly one candidate is left.
 *
 * A live session backs at most one member, so a sloppy declaration cannot make
 * two members share a card. Everything here is pure: pages and tiles only format
 * what these helpers decide.
 */
import type { AgentStatus, SwarmSnapshot, SwarmStatus } from "./protocol.ts";
import type { AgentView, SwarmView } from "./store.ts";
import type { StyleName } from "./theme.ts";

export type SwarmFilter = "all" | SwarmStatus;

/** Filter cycle for the `f` key on the Swarms page. */
export const SWARM_FILTERS: readonly SwarmFilter[] = [
	"all",
	"running",
	"planned",
	"done",
	"failed",
	"cancelled",
] as const;

export function nextSwarmFilter(current: SwarmFilter): SwarmFilter {
	const index = SWARM_FILTERS.indexOf(current);
	return SWARM_FILTERS[(index + 1) % SWARM_FILTERS.length] ?? "all";
}

export function filterSwarms(swarms: SwarmView[], filter: SwarmFilter): SwarmView[] {
	return filter === "all" ? swarms : swarms.filter((s) => s.snap.status === filter);
}

/**
 * Display order: one block per owner (owners alphabetical), oldest swarm first
 * inside a block. Callers use this *and* the cursor, so `↑`/`↓` always steps in
 * the order the rows are drawn, even when several owners interleave on disk.
 */
export function orderSwarms(swarms: SwarmView[]): SwarmView[] {
	const byOwner = new Map<string, SwarmView[]>();
	for (const swarm of swarms) {
		const key = swarm.snap.ownerSessionKey;
		const list = byOwner.get(key) ?? [];
		list.push(swarm);
		byOwner.set(key, list);
	}
	const ownerLabel = (key: string): string => {
		const first = byOwner.get(key)?.[0];
		return (first?.snap.ownerName ?? key).toLowerCase();
	};
	return [...byOwner.keys()]
		.sort((a, b) => ownerLabel(a).localeCompare(ownerLabel(b)) || a.localeCompare(b))
		.flatMap((key) =>
			[...(byOwner.get(key) ?? [])].sort(
				(a, b) => Date.parse(a.snap.createdAt) - Date.parse(b.snap.createdAt) || a.snap.label.localeCompare(b.snap.label),
			),
		);
}

/** Filter, then put the survivors in display order — what every caller wants. */
export function visibleSwarms(swarms: SwarmView[], filter: SwarmFilter): SwarmView[] {
	return orderSwarms(filterSwarms(swarms, filter));
}

/** How a member was matched to a live session. */
export type MemberLink = "key" | "file" | "id" | "name" | "model";

export interface MemberView {
	/** Display name: the declared name, else the live session name, else a placeholder. */
	name: string;
	model?: string;
	/** Status the swarm owner declared for this member, if any. */
	declared?: AgentStatus;
	/** The live session behind this member, when the reader can prove the link. */
	live?: AgentView;
	/** Which rule produced the link (shown on the detail page). */
	link?: MemberLink;
}

/** Colour role for a swarm status, shared by the tile, the index and the detail page. */
export function swarmStatusStyle(status: SwarmStatus): StyleName {
	switch (status) {
		case "failed":
			return "err";
		case "done":
			return "ok";
		case "running":
			return "busy";
		case "cancelled":
			return "warn";
		default:
			return "muted";
	}
}

/** Coarse state of one member, from its live session when it has one. */
export type MemberState = "busy" | "idle" | "waiting" | "error" | "gone" | "unknown";

export function memberState(member: MemberView): MemberState {
	const live = member.live;
	if (live) {
		if (live.stale || live.ended) return "gone";
		switch (live.snap.status) {
			case "starting":
			case "thinking":
			case "streaming":
			case "tool":
				return "busy";
			case "idle":
				return "idle";
			case "waiting":
				return "waiting";
			case "error":
				return "error";
			default:
				return "unknown";
		}
	}
	// No live session: the declaration is all we have, and we cannot prove it.
	switch (member.declared) {
		case "starting":
		case "thinking":
		case "streaming":
		case "tool":
			return "busy";
		case "idle":
			return "idle";
		case "waiting":
			return "waiting";
		case "error":
			return "error";
		case "ended":
			return "gone";
		default:
			return "unknown";
	}
}

const STATE_GLYPH: Record<MemberState, string> = {
	busy: "⠿",
	idle: "☾",
	waiting: "◍",
	error: "✖",
	gone: "◌",
	unknown: "·",
};

export function stateGlyph(state: MemberState): string {
	return STATE_GLYPH[state];
}

/** Counts a swarm tile or detail page can show without re-deriving them. */
export interface SwarmProgress {
	/** Number of agents the owner declared (falls back to the member list). */
	total: number;
	/** How many members the owner spelled out. */
	declared: number;
	/** How many of those resolve to a live session. */
	linked: number;
	busy: number;
	idle: number;
	waiting: number;
	error: number;
	gone: number;
	unknown: number;
	/** Tool calls across resolved members. */
	tools: number;
}

export function swarmProgress(view: SwarmView): SwarmProgress {
	const members = view.members ?? [];
	const counts: SwarmProgress = {
		total: Math.max(view.snap.count ?? 0, members.length),
		declared: members.length,
		linked: 0,
		busy: 0,
		idle: 0,
		waiting: 0,
		error: 0,
		gone: 0,
		unknown: 0,
		tools: 0,
	};
	for (const member of members) {
		if (member.live) {
			counts.linked += 1;
			counts.tools += member.live.snap.tools ?? 0;
		}
		counts[memberState(member)] += 1;
	}
	return counts;
}

/** One-line progress summary: "2 busy · 1 idle", or "" when nothing is known. */
export function progressText(progress: SwarmProgress): string {
	const bits: string[] = [];
	if (progress.busy) bits.push(`${progress.busy} busy`);
	if (progress.idle) bits.push(`${progress.idle} idle`);
	if (progress.waiting) bits.push(`${progress.waiting} waiting`);
	if (progress.error) bits.push(`${progress.error} error`);
	if (progress.gone) bits.push(`${progress.gone} gone`);
	if (progress.unknown) bits.push(`${progress.unknown} unlinked`);
	return bits.join(" · ");
}

function nameKey(name: string | undefined): string {
	return (name ?? "").trim().toLowerCase();
}

/**
 * Attach live sessions to the members a swarm declared. Returns one `MemberView`
 * per declared member (empty when the owner declared none — a swarm with only a
 * count still renders, it just cannot show per-member progress).
 */
export function resolveSwarmMembers(snap: SwarmSnapshot, agents: AgentView[]): MemberView[] {
	const declaredMembers = snap.members ?? [];
	if (declaredMembers.length === 0) return [];

	const byKey = new Map<string, AgentView>();
	const byFile = new Map<string, AgentView>();
	const byId = new Map<string, AgentView>();
	const byName = new Map<string, AgentView[]>();
	const ownerChildren = new Set<string>();
	for (const view of agents) {
		byKey.set(view.key, view);
		const { snap: agent } = view;
		if (agent.sessionFile) byFile.set(agent.sessionFile, view);
		if (agent.sessionId) byId.set(agent.sessionId, view);
		const key = nameKey(view.name);
		if (key) {
			const list = byName.get(key) ?? [];
			list.push(view);
			byName.set(key, list);
		}
		if (
			agent.parentSessionKey === snap.ownerSessionKey ||
			(agent.parentSessionFile && agent.parentSessionFile === snap.ownerSessionKey) ||
			(agent.parentSessionId && agent.parentSessionId === snap.ownerSessionKey)
		) {
			ownerChildren.add(view.key);
		}
	}

	// Each live session can back at most one member.
	const claimed = new Set<string>();
	const take = (view: AgentView | undefined, link: MemberLink): MemberView | undefined => {
		if (!view || claimed.has(view.key)) return undefined;
		claimed.add(view.key);
		return { name: view.name, model: view.model, live: view, link };
	};

	return declaredMembers.map((member): MemberView => {
		const declaredName = member.name?.trim();
		const base: MemberView = {
			name: declaredName || member.model || "unnamed",
			model: member.model,
			declared: member.status,
		};

		const linked =
			(member.sessionKey ? take(byKey.get(member.sessionKey), "key") : undefined) ??
			(member.sessionFile ? take(byFile.get(member.sessionFile), "file") : undefined) ??
			(member.sessionId ? take(byId.get(member.sessionId), "id") : undefined) ??
			(() => {
				const candidates = byName.get(nameKey(declaredName)) ?? [];
				const pool = candidates.filter((c) => ownerChildren.has(c.key));
				const usable = (pool.length ? pool : candidates).filter((c) => !claimed.has(c.key));
				return usable.length === 1 ? take(usable[0], "name") : undefined;
			})() ??
			(() => {
				if (declaredName) return undefined;
				const candidates = agents.filter(
					(a) => member.model && a.model === member.model && !claimed.has(a.key),
				);
				const pool = candidates.filter((c) => ownerChildren.has(c.key));
				const usable = pool.length ? pool : candidates;
				return usable.length === 1 ? take(usable[0], "model") : undefined;
			})();

		if (!linked) return base;
		return {
			...base,
			// The live name wins when the declaration did not name the member.
			name: declaredName || linked.name,
			model: base.model ?? linked.model,
			live: linked.live,
			link: linked.link,
		};
	});
}

/** Resolved members, or none when the owner declared the swarm by count only. */
export function membersOf(view: SwarmView): MemberView[] {
	return view.members ?? [];
}

/** Human-readable phrase for the filter badge in the Swarms header. */
export function filterLabel(filter: SwarmFilter): string {
	return filter === "all" ? "all swarms" : `${filter} swarms`;
}
