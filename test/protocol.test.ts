import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
	PROTOCOL_VERSION,
	SUMMARY_MAX,
	isAgentSnapshot,
	isSwarmSnapshot,
	readAgentSnapshots,
	readRecentEvents,
	readSwarmSnapshots,
	stateDir,
} from "../src/protocol.ts";
import { event, snapshot, swarm, tempDir, writeState } from "./helpers.ts";

describe("protocol constants", () => {
	it("pins the version and summary budget", () => {
		assert.equal(PROTOCOL_VERSION, 1);
		assert.equal(SUMMARY_MAX, 240);
	});
});

describe("validation", () => {
	it("accepts a well-formed agent snapshot", () => {
		assert.equal(isAgentSnapshot(snapshot()), true);
	});

	it("rejects snapshots from another protocol version", () => {
		assert.equal(isAgentSnapshot(snapshot({ v: 2 })), false);
	});

	it("rejects snapshots with the wrong kind or missing key fields", () => {
		assert.equal(isAgentSnapshot({ ...snapshot(), kind: "swarm" }), false);
		assert.equal(isAgentSnapshot({ ...snapshot(), sessionKey: "" }), false);
		assert.equal(isAgentSnapshot({ ...snapshot(), pid: "12" as unknown as number }), false);
		assert.equal(isAgentSnapshot(null), false);
		assert.equal(isAgentSnapshot("nope"), false);
	});

	it("accepts a well-formed swarm snapshot", () => {
		assert.equal(isSwarmSnapshot(swarm()), true);
		assert.equal(isSwarmSnapshot({ ...swarm(), models: "x" }), false);
	});
});

describe("stateDir", () => {
	it("honours PI_DASHBOARD_DIR", () => {
		assert.equal(stateDir({ PI_DASHBOARD_DIR: "/var/dash", HOME: "/home/x" } as NodeJS.ProcessEnv), "/var/dash");
	});

	it("falls back to ~/.pi/agent/dashboard", () => {
		assert.equal(stateDir({ HOME: "/home/x" } as NodeJS.ProcessEnv), path.join("/home/x", ".pi", "agent", "dashboard"));
	});
});

describe("readers", () => {
	it("reads only valid snapshots and ignores torn files", () => {
		const dir = tempDir();
		writeState(dir, [snapshot({ sessionKey: "ok00000001" })]);
		fs.writeFileSync(path.join(dir, "agents", "broken.json"), '{"kind":"agent",');
		fs.writeFileSync(path.join(dir, "agents", "ignored.txt"), "not json");
		const agents = readAgentSnapshots(dir);
		assert.equal(agents.length, 1);
		assert.equal(agents[0]?.sessionKey, "ok00000001");
	});

	it("returns an empty list for a missing directory", () => {
		assert.deepEqual(readAgentSnapshots(path.join(tempDir(), "nope")), []);
		assert.deepEqual(readSwarmSnapshots(path.join(tempDir(), "nope")), []);
		assert.deepEqual(readRecentEvents(path.join(tempDir(), "nope")), []);
	});

	it("tails the event log, newest entries last", () => {
		const dir = tempDir();
		const events = Array.from({ length: 20 }, (_, i) => event({ text: `event-${i}` }));
		writeState(dir, [], [], events);
		const tail = readRecentEvents(dir, 5);
		assert.equal(tail.length, 5);
		assert.equal(tail.at(-1)?.text, "event-19");
		assert.equal(tail[0]?.text, "event-15");
	});

	it("reads the rotated log when the current one is short", () => {
		const dir = tempDir();
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "events.1.jsonl"), `${JSON.stringify(event({ text: "old" }))}\n`);
		fs.writeFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify(event({ text: "new" }))}\n`);
		const all = readRecentEvents(dir, 10);
		assert.deepEqual(
			all.map((e) => e.text),
			["old", "new"],
		);
	});

	it("skips a torn trailing line", () => {
		const dir = tempDir();
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify(event({ text: "good" }))}\n{"v":1,"ts":`);
		assert.deepEqual(
			readRecentEvents(dir, 10).map((e) => e.text),
			["good"],
		);
	});
});
