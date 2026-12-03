/**
 * Shared fixtures. Not a test file itself (node --test only picks up *.test.ts).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentSnapshot, EventRecord, SwarmSnapshot } from "../src/protocol.ts";

export function snapshot(over: Partial<AgentSnapshot> = {}): AgentSnapshot {
	const now = Date.now();
	const base: AgentSnapshot = {
		v: 1,
		kind: "agent",
		sessionKey: "aaaa000001",
		sessionId: "session-1",
		sessionFile: "/sessions/session-1.jsonl",
		name: "agent",
		pid: process.pid, // alive, so the view is not "no signal"
		host: os.hostname(),
		cwd: "/home/dev/project",
		mode: "interactive",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		status: "thinking",
		statusSince: new Date(now - 4_000).toISOString(),
		phase: "thinking",
		summary: "Planning the tile layout and writing the renderer",
		activity: "bash(npm test)",
		turn: 3,
		tools: 7,
		toolErrors: 0,
		contextPct: 42,
		startedAt: new Date(now - 120_000).toISOString(),
		updatedAt: new Date(now).toISOString(),
		endedAt: null,
		seq: 5,
	};
	return { ...base, ...over };
}

export function swarm(over: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
	const now = Date.now();
	const base: SwarmSnapshot = {
		v: 1,
		kind: "swarm",
		swarmKey: "ssss000001",
		ownerSessionKey: "aaaa000001",
		ownerName: "orchestrator",
		label: "review pass",
		count: 3,
		models: ["claude-haiku-4-5", "glm-5.3"],
		status: "running",
		createdAt: new Date(now - 30_000).toISOString(),
		updatedAt: new Date(now).toISOString(),
		endedAt: null,
	};
	return { ...base, ...over };
}

export function event(over: Partial<EventRecord> = {}): EventRecord {
	return {
		v: 1,
		ts: new Date().toISOString(),
		sessionKey: "aaaa000001",
		name: "agent",
		kind: "tool",
		text: "bash(npm test)",
		...over,
	};
}

export function tempDir(prefix = "dash-test-"): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeJson(dir: string, sub: string, name: string, value: unknown): string {
	const target = path.join(dir, sub);
	fs.mkdirSync(target, { recursive: true });
	const file = path.join(target, name);
	fs.writeFileSync(file, JSON.stringify(value));
	return file;
}

export function writeState(
	dir: string,
	agents: AgentSnapshot[] = [],
	swarms: SwarmSnapshot[] = [],
	events: EventRecord[] = [],
): void {
	for (const a of agents) writeJson(dir, "agents", `${a.sessionKey}.json`, a);
	for (const s of swarms) writeJson(dir, "swarms", `${s.swarmKey}.json`, s);
	if (events.length > 0) {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
	}
}
