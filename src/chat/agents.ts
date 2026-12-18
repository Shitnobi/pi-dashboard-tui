/**
 * Terminal sessions as Agents-page citizens.
 *
 * The Agents page normally renders reporter snapshots from `agents/`. A pi
 * session started in another terminal has no reporter of its own, so the chat
 * discovery already knows it is alive and has its transcript; this module turns
 * that knowledge into the same `AgentSnapshot` shape. The snapshots are merged
 * in memory only — never written to `agents/` — so the reporter remains the
 * authority for sessions that do report.
 */
import crypto from "node:crypto";
import os from "node:os";
import {
	GOAL_MAX,
	PROTOCOL_VERSION,
	type AgentSnapshot,
	type AgentStatus,
	SUMMARY_MAX,
} from "../protocol.ts";
import type { ChatMeta } from "./protocol.ts";
import type { ChatView } from "./read.ts";
import { parseTokenSpeedStatus } from "../tokenspeed.ts";

function keyFor(seed: string): string {
	return crypto.createHash("sha256").update(seed).digest("hex").slice(0, 10);
}

function flat(text: string | undefined, max: number): string {
	const value = (text ?? "").replace(/\s+/g, " ").trim();
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function mapStatus(status: ChatMeta["status"]): AgentStatus {
	switch (status) {
		case "starting":
			return "starting";
		case "busy":
			return "thinking";
		case "error":
			return "error";
		case "closed":
			return "ended";
		default:
			return "idle";
	}
}

/** Build in-memory agent snapshots for chat sessions with a verifiable pid. */
export function externalAgentSnapshots(
	views: ChatView[],
	now = Date.now(),
	labels: Record<string, string> = {},
): AgentSnapshot[] {
	const out: AgentSnapshot[] = [];
	for (const view of views) {
		const external = view.external;
		// A terminal session carries its pid on `external`; a chat hosted by the
		// dashboard records the pi child's pid in meta.json.
		const pid = external?.pid ?? view.meta.piPid;
		if (!pid || pid <= 0) continue;
		const hosted = external === undefined;
		const meta = view.meta;
		const records = view.tail.records;
		const sessionId = meta.id.startsWith("pi:") ? meta.id.slice(3) : hosted ? meta.id : `proc-${pid}`;
		const sessionFile = external?.sessionFile ?? meta.resumeFile;
		const sessionKey = keyFor(sessionFile ?? meta.id);

		let lastAssistant: string | undefined;
		let firstUser: string | undefined;
		let tools = 0;
		let toolErrors = 0;
		for (const record of records) {
			if (record.k === "user" && firstUser === undefined) firstUser = record.text;
			if (record.k === "assistant" && record.text?.trim()) lastAssistant = record.text;
			if (record.k === "tool") {
				if (record.status === "start") {
					tools += 1;
				} else if (record.isError) {
					toolErrors += 1;
				}
			}
		}
		const last = records[records.length - 1];

		let status = mapStatus(meta.status);
		let activity = external?.tty ? `terminal ${external.tty}` : hosted ? "dashboard chat" : "terminal pi";
		if (meta.status === "busy") {
			if (last?.k === "tool" && last.status === "start") {
				status = "tool";
				activity = flat(`${last.name ?? "tool"} · ${last.args ?? ""}`, 100);
			} else if (last?.k === "user") {
				status = "thinking";
			} else {
				status = "streaming";
			}
		}

		// The chat host mirrors pi-tokens-per-second's footer status. Only trust it
		// while the chat is working; the final "273 tok/s" would otherwise sit on
		// an idle card forever.
		const working = status === "thinking" || status === "streaming" || status === "tool";
		const tokensPerSecond = working
			? parseTokenSpeedStatus(meta.extensionStatuses?.["tokens-per-second"])
			: undefined;

		const summary =
			flat(lastAssistant, SUMMARY_MAX) ||
			flat(last?.k === "user" ? `waiting for a reply: ${last.text ?? ""}` : undefined, SUMMARY_MAX) ||
			flat(`pi session in ${activity}`, SUMMARY_MAX);
		const goal = flat(firstUser, GOAL_MAX);
		out.push({
			v: PROTOCOL_VERSION,
			kind: "agent",
			sessionKey,
			sessionId,
			sessionFile,
			name: labels[meta.id] ?? meta.name,
			pid,
			host: os.hostname(),
			cwd: meta.cwd,
			mode: hosted ? "interactive (dashboard chat)" : "interactive (terminal)",
			provider: meta.provider,
			model: meta.model,
			status,
			statusSince: meta.statusSince,
			phase: hosted ? "dashboard chat" : external?.tty ? `terminal ${external.tty}` : "terminal",
			summary,
			activity,
			goal: goal || undefined,
			goalSource: goal ? "prompt" : undefined,
			task: flat(firstUser, SUMMARY_MAX) || undefined,
			turn: meta.prompts,
			tools,
			toolErrors,
			contextPct: meta.contextUsage?.percent ?? undefined,
			tokens: meta.contextUsage?.tokens ?? undefined,
			contextWindow: meta.contextUsage?.contextWindow,
			tokensPerSecond,
			startedAt: meta.createdAt,
			// Discovery just proved the process is alive (or the host says it is), so
			// the heartbeat is now even if the conversation has been idle for an hour.
			updatedAt: new Date(now).toISOString(),
			endedAt: null,
			seq: meta.seq,
		});
	}
	return out;
}
