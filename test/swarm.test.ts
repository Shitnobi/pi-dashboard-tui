/**
 * Swarm membership: the rules that turn a declaration ("3 agents, models…")
 * into per-member live status, plus the ordering/filtering the Swarms page and
 * its cursor share.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildFleet, type AgentView, type SwarmView } from "../src/store.ts";
import {
	filterSwarms,
	memberState,
	nextSwarmFilter,
	orderSwarms,
	progressText,
	resolveSwarmMembers,
	swarmProgress,
	swarmStatusStyle,
	visibleSwarms,
} from "../src/swarm.ts";
import { snapshot, swarm } from "./helpers.ts";

const OWNER_KEY = "orch000001";

/** Every swarm in this file belongs to OWNER unless a test says otherwise. */
const group = (over: Parameters<typeof swarm>[0] = {}) => swarm({ ownerSessionKey: OWNER_KEY, ...over });

const OWNER = snapshot({
	sessionKey: OWNER_KEY,
	name: "orchestrator",
	model: "glm-5.3",
	sessionFile: "owner-session.jsonl",
	sessionId: "sess-owner",
});
const SCRAPER = snapshot({
	sessionKey: "child0000a",
	sessionFile: "scraper-session.jsonl",
	sessionId: "sess-scraper",
	name: "scraper",
	parentSessionKey: OWNER_KEY,
	model: "claude-haiku-4-5",
	status: "tool",
	tools: 12,
});
const WRITER = snapshot({
	sessionKey: "child0000b",
	sessionFile: "writer-session.jsonl",
	sessionId: "sess-writer",
	name: "writer",
	parentSessionKey: OWNER_KEY,
	model: "claude-haiku-4-5",
	status: "idle",
	tools: 4,
});
const STRANGER = snapshot({
	sessionKey: "stranger01",
	name: "scraper",
	model: "glm-5.3",
	status: "thinking",
	sessionFile: "stranger-session.jsonl",
	sessionId: "sess-stranger",
});

function fleet(swarms = [group()]): ReturnType<typeof buildFleet> {
	return buildFleet("/state", [OWNER, SCRAPER, WRITER], swarms);
}

function views(): AgentView[] {
	return fleet().agents;
}

describe("resolveSwarmMembers", () => {
	it("returns nothing when the owner declared only a count", () => {
		assert.deepEqual(resolveSwarmMembers(group({ count: 3 }), views()), []);
	});

	it("links by sessionKey, and only once", () => {
		const members = resolveSwarmMembers(
			group({
				members: [
					{ name: "scraper", sessionKey: "child0000a" },
					{ name: "impostor", sessionKey: "child0000a" },
				],
			}),
			views(),
		);
		assert.equal(members[0]!.live?.name, "scraper");
		assert.equal(members[0]!.link, "key");
		assert.equal(members[1]!.live, undefined, "one session may not back two members");
	});

	it("links by session file and by session id", () => {
		const byFile = resolveSwarmMembers(
			group({ members: [{ name: "scraper", sessionFile: SCRAPER.sessionFile }] }),
			views(),
		);
		assert.equal(byFile[0]!.live?.key, "child0000a");
		assert.equal(byFile[0]!.link, "file");

		const byId = resolveSwarmMembers(
			group({ members: [{ name: "writer", sessionId: WRITER.sessionId }] }),
			views(),
		);
		assert.equal(byId[0]!.live?.key, "child0000b");
		assert.equal(byId[0]!.link, "id");
	});

	it("falls back to a unique name match, preferring the owner's children", () => {
		const withStranger = buildFleet("/state", [OWNER, SCRAPER, WRITER, STRANGER], []);
		const members = resolveSwarmMembers(group({ members: [{ name: "scraper" }] }), withStranger.agents);
		assert.equal(members[0]!.live?.key, "child0000a", "the owner's child wins over a same-named stranger");
		assert.equal(members[0]!.link, "name");
	});

	it("refuses an ambiguous name match instead of guessing", () => {
		const twin = snapshot({
			sessionKey: "child0000c",
			name: "scraper",
			parentSessionKey: OWNER_KEY,
			sessionFile: "twin-session.jsonl",
			sessionId: "sess-twin",
		});
		const ambiguous = buildFleet("/state", [OWNER, SCRAPER, twin], []);
		const members = resolveSwarmMembers(group({ members: [{ name: "scraper" }] }), ambiguous.agents);
		assert.equal(members[0]!.live, undefined);
	});

	it("matches an unnamed member by model only when it is unique", () => {
		const members = resolveSwarmMembers(group({ members: [{ model: "glm-5.3" }] }), views());
		// orchestrator and nothing else uses glm-5.3 in this fleet
		assert.equal(members[0]!.live?.key, OWNER_KEY);
		assert.equal(members[0]!.link, "model");

		const twoGlm = buildFleet(
			"/state",
			[OWNER, snapshot({ sessionKey: "second0001", name: "peer", model: "glm-5.3" })],
			[],
		);
		const ambiguous = resolveSwarmMembers(group({ members: [{ model: "glm-5.3" }] }), twoGlm.agents);
		assert.equal(ambiguous[0]!.live, undefined);
	});

	it("keeps the declaration when nothing links", () => {
		const members = resolveSwarmMembers(
			group({ members: [{ name: "ghost", model: "void-1", status: "starting" }] }),
			views(),
		);
		assert.equal(members[0]!.name, "ghost");
		assert.equal(members[0]!.model, "void-1");
		assert.equal(members[0]!.declared, "starting");
		assert.equal(members[0]!.live, undefined);
	});
});

describe("memberState / progress", () => {
	it("reads live state, then the declaration, then unknown", () => {
		const view = fleet([group({ members: [{ name: "scraper" }] })]).swarms[0]!;
		assert.equal(memberState(view.members[0]!), "busy");

		assert.equal(memberState({ name: "x", declared: "idle" }), "idle");
		assert.equal(memberState({ name: "x", declared: "ended" }), "gone");
		assert.equal(memberState({ name: "x" }), "unknown");
	});

	it("treats a stale live session as gone", () => {
		const old = snapshot({
			sessionKey: "child0000a",
			name: "scraper",
			pid: 999_999_999,
			updatedAt: new Date(Date.now() - 60_000).toISOString(),
		});
		const view = buildFleet("/state", [OWNER, old], [group({ members: [{ name: "scraper" }] })], { ttlMs: 5_000 })
			.swarms[0]!;
		assert.equal(memberState(view.members[0]!), "gone");
	});

	it("counts members, links and tool calls", () => {
		const view = fleet([
			group({
				count: 4,
				members: [{ name: "scraper" }, { name: "writer" }, { name: "ghost" }, { name: "ghost2" }],
			}),
		]).swarms[0]!;
		const p = swarmProgress(view);
		assert.equal(p.total, 4);
		assert.equal(p.declared, 4);
		assert.equal(p.linked, 2);
		assert.equal(p.busy, 1);
		assert.equal(p.idle, 1);
		assert.equal(p.unknown, 2);
		assert.equal(p.tools, SCRAPER.tools + WRITER.tools);
		assert.equal(progressText(p), "1 busy · 1 idle · 2 unlinked");
	});

	it("says nothing rather than lying when no member is described", () => {
		const view = fleet([group({ count: 3 })]).swarms[0]!;
		assert.equal(progressText(swarmProgress(view)), "");
	});

	it("maps statuses to themed styles", () => {
		assert.equal(swarmStatusStyle("failed"), "err");
		assert.equal(swarmStatusStyle("done"), "ok");
		assert.equal(swarmStatusStyle("running"), "busy");
		assert.equal(swarmStatusStyle("planned"), "muted");
	});
});

describe("filtering and ordering", () => {
	// Explicit timestamps: the helper derives createdAt from the clock, so two
	// swarms built in the same test could differ by a millisecond and make the
	// "oldest first" assertion flip between runs.
	const swarms = fleet([
		group({ swarmKey: "s2", label: "second", status: "running", createdAt: "2025-01-01T00:00:02.000Z" }),
		group({ swarmKey: "s1", label: "first", status: "done", createdAt: "2025-01-01T00:00:01.000Z" }),
		group({
			swarmKey: "s3",
			label: "other owner",
			status: "running",
			ownerSessionKey: "zzz999",
			ownerName: "zeta",
			createdAt: "2025-01-01T00:00:03.000Z",
		}),
	]).swarms;

	it("filters by status and passes everything through for 'all'", () => {
		assert.equal(filterSwarms(swarms, "all").length, 3);
		assert.equal(filterSwarms(swarms, "running").length, 2);
		assert.equal(filterSwarms(swarms, "done").length, 1);
		assert.equal(filterSwarms(swarms, "failed").length, 0);
	});

	it("groups by owner, owners alphabetical, swarms oldest first", () => {
		const ordered = orderSwarms(swarms);
		assert.deepEqual(
			ordered.map((s) => s.snap.label),
			["first", "second", "other owner"],
		);
	});

	it("cycles the filter through every status and back to all", () => {
		assert.equal(nextSwarmFilter("all"), "running");
		assert.equal(nextSwarmFilter("running"), "planned");
		assert.equal(nextSwarmFilter("cancelled"), "all");
	});

	it("visibleSwarms filters and orders together", () => {
		const visible = visibleSwarms(swarms, "running");
		assert.deepEqual(
			visible.map((s) => s.snap.label),
			["second", "other owner"],
		);
	});
});

describe("SwarmView from the store", () => {
	it("carries resolved members so every page sees the same links", () => {
		const view: SwarmView = fleet([
			group({ members: [{ name: "scraper", sessionKey: "child0000a" }, { name: "writer" }] }),
		]).swarms[0]!;
		assert.equal(view.members.length, 2);
		assert.equal(view.members[0]!.live?.key, "child0000a");
		assert.equal(view.members[1]!.live?.key, "child0000b");
	});
});
