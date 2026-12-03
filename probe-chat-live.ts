/**
 * Live end-to-end probe: a real daemon, a real `pi --mode rpc` child, a real
 * prompt. Not part of the test suite — it costs a model call and a process.
 *
 *   node probe-chat-live.ts "your prompt"
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { openChat, closeChat } from "./src/chat/client.ts";
import { listChatIds, readMeta, hostIsLive, streamPath } from "./src/chat/protocol.ts";

const dir = path.join(process.cwd(), `tmp-chat-live-${process.pid}`);
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const logFile = path.join(dir, "daemon.log");
const out = fs.openSync(logFile, "a");

const daemon = spawn(process.execPath, ["bin/pi-dashboardd.mjs", "--dir", dir, "--idle-exit", "60000"], {
	detached: true,
	stdio: ["ignore", out, out],
});
daemon.unref();

// Leave nothing behind: a stray daemon would keep polling a directory this probe
// deletes, and the next run would find its lock instead of starting fresh.
const stopDaemon = (): void => {
	try {
		process.kill(daemon.pid!, "SIGTERM");
	} catch {
		/* already gone */
	}
};
process.on("exit", stopDaemon);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const prompt = process.argv[2] ?? "Reply with exactly one word: pong";

// Wait for the lock.
for (let i = 0; i < 100 && !hostIsLive(dir); i++) await sleep(100);
console.log("host:", JSON.stringify(hostIsLive(dir)));

const meta = openChat(dir, { cwd: process.cwd(), prompt });
console.log("chat:", meta.id, "cwd:", meta.cwd);

let last = "";
let status = "";
for (let i = 0; i < 600; i++) {
	await sleep(250);
	const m = readMeta(dir, meta.id);
	if (!m) continue;
	status = m.status;
	const stream = fs.existsSync(streamPath(dir, meta.id)) ? fs.readFileSync(streamPath(dir, meta.id), "utf8") : "";
	if (stream !== last) last = stream;
	if (status === "idle" && stream.includes('"assistant"')) break;
	if (status === "error" || status === "closed") break;
}

const m = readMeta(dir, meta.id)!;
console.log("status:", m.status, "turns:", m.turns, "prompts:", m.prompts, "model:", m.model, "piPid:", m.piPid);
if (m.lastError) console.log("error:", m.lastError);
console.log("--- stream");
const streamFile = streamPath(dir, meta.id);
for (const line of fs.existsSync(streamFile) ? fs.readFileSync(streamFile, "utf8").split("\n") : []) {
	if (!line.trim()) continue;
	const r = JSON.parse(line);
	const text = String(r.text ?? r.result ?? r.args ?? "").replace(/\n/g, " ⏎ ");
	console.log(`  ${r.seq} ${r.k.padEnd(9)} ${r.status ?? ""} ${text.slice(0, 160)}`);
}

closeChat(dir, meta.id, "probe");
await sleep(500);
console.log("after close:", readMeta(dir, meta.id)!.status);
console.log("daemon log:", fs.readFileSync(logFile, "utf8").trim() || "(empty)");
console.log("chat ids:", listChatIds(dir));
stopDaemon();
process.exit(0);
