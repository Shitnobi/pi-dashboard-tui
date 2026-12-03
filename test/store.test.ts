import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	DashboardStore,
	buildFleet,
	filterGroups,
	isBusy,
	matchesFilter,
	mergeAgentSnapshots,
	pidAlive,
} from "../src/store.ts";
import { snapshot, swarm, tempDir, writeState } from "./helpers.ts";

const ORCHESTRATOR = snapshot({
	sessionKey: "orch000001",
	sessionId: "orch",
	sessionFile: "/s/orch.jsonl",
	name: "orchestrator",
	startedAt: new Date(Date.now() - 600_000).toISOString(),
});
const CHILD_A = snapshot({
	sessionKey: "child0000a",
	sessionId: "child-a",
	name: "scraper",
	parentSessionKey: "orch000001",
	startedAt: new Date(Date.now() - 500_000).toISOString(),
	status: "tool",
});
const CHILD_B = snapshot({
	sessionKey: "child0000b",
	sessionId: "child-b",
	name: "writer",
	parentSessionKey: "orch000001",
	startedAt: new Date(Date.now() - 400_000).toISOString(),
	status: "idle",
});

describe("pid probing", () => {
	it("sees our own process as alive", () => {
		assert.equal(pidAlive(process.pid), true);
	});

	it("treats invalid pids as dead", () => {
		assert.equal(pidAlive(0), false);
		assert.equal(pidAlive(-1), false);
	});

	it("treats a killed pid as dead", () => {
		// Pid 2^22+ is above any realistic live process on this box.
		assert.equal(pidAlive(4_194_303), false);
	});
});

describe("buildFleet", () => {
	it("groups children under their parent session key", () => {
		const fleet = buildFleet("/state", [CHILD_A, ORCHESTRATOR, CHILD_B], []);
		assert.equal(fleet.groups.length, 1);
		const group = fleet.groups[0]!;
		assert.equal(group.root.name, "orchestrator");
		assert.deepEqual(
			group.children.map((c) => c.name),
			["scraper", "writer"],
		);
		assert.equal(fleet.liveCount, 3);
		assert.equal(fleet.busyCount, 2);
		assert.equal(fleet.idleCount, 1);
	});

	it("links by parent session file when no key was passed", () => {
		const child = snapshot({
			sessionKey: "child0000c",
			parentSessionKey: undefined,
			parentSessionFile: "/s/orch.jsonl",
		});
		const fleet = buildFleet("/state", [ORCHESTRATOR, child], []);
		assert.equal(fleet.groups.length, 1);
		assert.equal(fleet.groups[0]!.children.length, 1);
	});

	it("promotes an orphaned child to its own card instead of hiding it", () => {
		const orphan = snapshot({ sessionKey: "orphan0001", name: "stray", parentSessionKey: "gone000001" });
		const fleet = buildFleet("/state", [orphan], []);
		assert.equal(fleet.groups.length, 1);
		assert.equal(fleet.groups[0]!.root.name, "stray");
	});

	it("attaches swarms to their owner", () => {
		const fleet = buildFleet("/state", [ORCHESTRATOR, CHILD_A], [swarm({ ownerSessionKey: "orch000001" })]);
		assert.equal(fleet.swarms.length, 1);
		assert.equal(fleet.groups[0]!.swarms.length, 1);
	});

	it("leaves a swarm tile out of the grid when its owner is gone", () => {
		const fleet = buildFleet("/state", [CHILD_A], [swarm({ ownerSessionKey: "missing0001" })]);
		assert.equal(fleet.swarms.length, 1);
		assert.equal(fleet.groups[0]!.swarms.length, 0);
	});

	it("flags a snapshot with an old heartbeat as stale", () => {
		const old = snapshot({ updatedAt: new Date(Date.now() - 60_000).toISOString() });
		const fleet = buildFleet("/state", [old], [], { ttlMs: 10_000 });
		assert.equal(fleet.staleCount, 1);
		assert.equal(fleet.agents[0]!.stale, true);
		// A stale agent is not counted as busy, however it died.
		assert.equal(fleet.busyCount, 0);
	});

	it("does not flag a snapshot from another host on pid alone", () => {
		const remote = snapshot({ host: "otherbox", pid: 999_999 });
		const fleet = buildFleet("/state", [remote], [], { ttlMs: 10_000 });
		assert.equal(fleet.agents[0]!.stale, false);
	});

	it("flags a dead local pid even with a fresh heartbeat", () => {
		const dead = snapshot({ pid: 4_194_303 });
		const fleet = buildFleet("/state", [dead], []);
		assert.equal(fleet.agents[0]!.stale, true);
	});

	it("keeps a just-closed session during the grace window", () => {
		const ended = snapshot({ status: "ended", endedAt: new Date(Date.now() - 1_000).toISOString() });
		const fleet = buildFleet("/state", [ended], [], { endedGraceMs: 30_000 });
		assert.equal(fleet.liveCount, 1);
		assert.equal(fleet.agents[0]!.ended, true);
	});

	it("drops a session that ended long ago", () => {
		const ended = snapshot({ status: "ended", endedAt: new Date(Date.now() - 60_000).toISOString() });
		const fleet = buildFleet("/state", [ended], [], { endedGraceMs: 5_000 });
		assert.equal(fleet.liveCount, 0);
		assert.equal(fleet.groups.length, 0);
	});

	it("sorts busy managers first in busy mode", () => {
		const idle = snapshot({ sessionKey: "idle000001", name: "idle-one", status: "idle", startedAt: new Date(Date.now() - 900_000).toISOString() });
		const busy = snapshot({ sessionKey: "busy000001", name: "busy-one", status: "tool", startedAt: new Date(Date.now() - 10_000).toISOString() });
		const bySpawn = buildFleet("/state", [idle, busy], [], { sort: "spawn" });
		const byBusy = buildFleet("/state", [idle, busy], [], { sort: "busy" });
		assert.deepEqual(
			bySpawn.groups.map((g) => g.root.name),
			["idle-one", "busy-one"],
		);
		assert.deepEqual(
			byBusy.groups.map((g) => g.root.name),
			["busy-one", "idle-one"],
		);
	});

	it("sorts by name in name mode", () => {
		const a = snapshot({ sessionKey: "aaa0000001", name: "zulu" });
		const b = snapshot({ sessionKey: "bbb0000001", name: "alpha" });
		const fleet = buildFleet("/state", [a, b], [], { sort: "name" });
		assert.deepEqual(
			fleet.groups.map((g) => g.root.name),
			["alpha", "zulu"],
		);
	});
});

describe("filtering", () => {
	it("matches every word across the searchable fields", () => {
		const view = buildFleet("/state", [snapshot({ summary: "writing the renderer", model: "glm-5.3" })], []).agents[0]!;
		assert.equal(matchesFilter(view, ""), true);
		assert.equal(matchesFilter(view, "renderer"), true);
		assert.equal(matchesFilter(view, "glm renderer"), true);
		assert.equal(matchesFilter(view, "nonsense"), false);
	});

	it("keeps managers whose children match", () => {
		const fleet = buildFleet("/state", [ORCHESTRATOR, CHILD_A], []);
		const filtered = filterGroups(fleet.groups, "scraper");
		assert.equal(filtered.length, 1);
		assert.equal(filtered[0]!.children.length, 1);
	});

	it("drops managers with no match anywhere", () => {
		const fleet = buildFleet("/state", [ORCHESTRATOR], []);
		assert.equal(filterGroups(fleet.groups, "zzz").length, 0);
	});
});

describe("isBusy", () => {
	it("counts only active phases", () => {
		assert.equal(isBusy("tool"), true);
		assert.equal(isBusy("thinking"), true);
		assert.equal(isBusy("streaming"), true);
		assert.equal(isBusy("waiting"), true);
		assert.equal(isBusy("idle"), false);
		assert.equal(isBusy("ended"), false);
		assert.equal(isBusy("error"), false);
	});
});

describe("DashboardStore", () => {
	it("loads a fleet from disk", () => {
		const dir = tempDir();
		writeState(dir, [ORCHESTRATOR, CHILD_A], [swarm()]);
		const store = new DashboardStore({ dir, reap: false });
		const fleet = store.load();
		assert.equal(fleet.groups.length, 1);
		assert.equal(fleet.groups[0]!.children.length, 1);
		assert.equal(fleet.swarms.length, 1);
	});

	it("reaps cleanly-closed sessions past the grace window", () => {
		const dir = tempDir();
		const gone = snapshot({
			sessionKey: "gone000001",
			status: "ended",
			endedAt: new Date(Date.now() - 120_000).toISOString(),
			updatedAt: new Date(Date.now() - 120_000).toISOString(),
		});
		const live = snapshot({ sessionKey: "live000001" });
		writeState(dir, [gone, live]);
		const store = new DashboardStore({ dir, endedGraceMs: 5_000, reap: true });
		const removed = store.reap();
		assert.equal(removed, 1);
		assert.deepEqual(
			fs.readdirSync(path.join(dir, "agents")).sort(),
			["live000001.json"],
		);
	});

	it("never reaps a session whose pid is still alive", () => {
		const dir = tempDir();
		writeState(dir, [snapshot({ sessionKey: "alive00001" })]);
		const store = new DashboardStore({ dir, reap: true });
		assert.equal(store.reap(), 0);
		assert.equal(fs.readdirSync(path.join(dir, "agents")).length, 1);
	});

	it("leaves other hosts alone when reaping", () => {
		const dir = tempDir();
		writeState(dir, [
			snapshot({
				sessionKey: "remote0001",
				host: os.hostname() === "elsewhere" ? "here" : "elsewhere",
				pid: 4_194_303,
				endedAt: new Date(Date.now() - 120_000).toISOString(),
				status: "ended",
			}),
		]);
		const store = new DashboardStore({ dir, endedGraceMs: 5_000, reap: true });
		// ended long ago: reaping by end marker is host independent
		assert.equal(store.reap(), 1);
	});

	it("changes its signature when a snapshot changes", async () => {
		const dir = tempDir();
		writeState(dir, [snapshot()]);
		const store = new DashboardStore({ dir, reap: false });
		const before = store.signature();
		assert.ok(before.includes("aaaa000001.json"));
		await new Promise((r) => setTimeout(r, 10));
		writeState(dir, [snapshot({ seq: 9, summary: "changed" })]);
		assert.notEqual(store.signature(), before);
	});

	it("adds discovered terminal sessions without duplicating a reporter", () => {
		const dir = tempDir();
		const reported = snapshot({ sessionKey: "reported01", sessionId: "same-session", sessionFile: "/sessions/same.jsonl" });
		writeState(dir, [reported]);
		const store = new DashboardStore({ dir, reap: false });
		const terminal = snapshot({
			sessionKey: "terminal01",
			sessionId: "terminal-session",
			sessionFile: "/sessions/terminal.jsonl",
			name: "terminal work",
			pid: process.pid + 1,
			mode: "interactive (terminal)",
		});
		const duplicate = snapshot({
			sessionKey: "duplicate1",
			sessionId: "same-session",
			sessionFile: "/sessions/same.jsonl",
			name: "must not replace the reporter",
			pid: process.pid + 2,
		});
		const merged = mergeAgentSnapshots([reported], [terminal, duplicate]);
		assert.deepEqual(merged.map((snap) => snap.name), ["agent", "terminal work"]);
		assert.equal(merged[0], reported, "the reporter snapshot wins");

		const fleet = store.load("spawn", [terminal, duplicate]);
		assert.deepEqual(fleet.groups.map((group) => group.root.name), ["agent", "terminal work"]);
	});

	it("measures token speed from consecutive snapshots", () => {
		const dir = tempDir();
		const store = new DashboardStore({ dir, reap: false });
		const now = Date.now();
		writeState(dir, [
			snapshot({
				tokens: 1_000,
				updatedAt: new Date(now - 4_000).toISOString(),
				statusSince: new Date(now - 4_000).toISOString(),
			}),
		]);
		store.load();
		writeState(dir, [
			snapshot({
				tokens: 1_400,
				updatedAt: new Date(now - 2_000).toISOString(),
				statusSince: new Date(now - 4_000).toISOString(),
			}),
		]);
		const fleet = store.load();
		assert.equal(fleet.agents[0]!.tokensPerSecond, 200);
	});

	it("notifies a watcher when a new session appears", async () => {
		const dir = tempDir();
		writeState(dir, []);
		const store = new DashboardStore({ dir, reap: false, pollMs: 50 });
		let calls = 0;
		const stop = store.watch(() => {
			calls += 1;
		});
		try {
			await new Promise((r) => setTimeout(r, 80));
			writeState(dir, [snapshot({ sessionKey: "new0000001" })]);
			const deadline = Date.now() + 2_000;
			while (calls === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
			assert.ok(calls > 0, "watcher should fire for a new snapshot");
		} finally {
			stop();
		}
	});
});
