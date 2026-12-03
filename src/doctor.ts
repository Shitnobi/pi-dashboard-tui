/**
 * `--doctor`: answer "why is the dashboard empty (or wrong)?" without a UI.
 *
 * It only reads. Every probe is independent and reports one of three verdicts:
 *   ok    — the thing is present and understood
 *   warn  — usable, but the user should know (old heartbeat, no reporter, corrupt line)
 *   error — the dashboard cannot work this way (unreadable state dir, wrong protocol)
 *
 * Exit code is 0 when there is no `error`, 1 otherwise, so it can gate a cron
 * job or a bug-report script. Output is plain text on purpose: it is meant to be
 * pasted into an issue.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	DEFAULT_TTL_MS,
	PROTOCOL_VERSION,
	agentsDir,
	eventsPath,
	readAgentSnapshots,
	readSwarmSnapshots,
	swarmsDir,
} from "./protocol.ts";
import { formatAge } from "./text.ts";
import type { LoadedConfig } from "./config.ts";

export type Verdict = "ok" | "warn" | "error";

export interface Check {
	name: string;
	verdict: Verdict;
	detail: string;
}

export interface DoctorReport {
	checks: Check[];
	lines: string[];
	ok: boolean;
}

export interface DoctorInput {
	dir: string;
	ttlMs: number;
	config: LoadedConfig;
	color: boolean;
	keepAwake: { enabled: boolean; method: string } | undefined;
	env?: NodeJS.ProcessEnv;
	host?: string;
	/** Mount table used to recognise a network filesystem (tests inject it). */
	mounts?: string;
	/** Clock used for skew checks (tests inject it). */
	now?: number;
}

const MARK: Record<Verdict, string> = { ok: "ok  ", warn: "warn", error: "FAIL" };

function check(name: string, verdict: Verdict, detail: string): Check {
	return { name, verdict, detail };
}

/** Can we list and (for a live dashboard) delete from this directory? */
function probeDir(dir: string): { exists: boolean; files: number } {
	try {
		const stat = fs.statSync(dir);
		if (!stat.isDirectory()) return { exists: false, files: 0 };
		return { exists: true, files: fs.readdirSync(dir).length };
	} catch {
		return { exists: false, files: 0 };
	}
}

function probeJsonDir(dir: string): { files: number; broken: string[] } {
	let names: string[] = [];
	try {
		names = fs.readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith("."));
	} catch {
		return { files: 0, broken: [] };
	}
	const broken: string[] = [];
	for (const name of names) {
		try {
			JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
		} catch {
			broken.push(name);
		}
	}
	return { files: names.length, broken };
}

/** Version markers seen on disk, including snapshots this reader rejects. */
function probeVersions(dir: string): { versions: Record<string, number>; other: number } {
	const versions: Record<string, number> = {};
	let other = 0;
	for (const sub of [agentsDir(dir), swarmsDir(dir)]) {
		let names: string[] = [];
		try {
			names = fs.readdirSync(sub).filter((n) => n.endsWith(".json") && !n.startsWith("."));
		} catch {
			continue;
		}
		for (const name of names) {
			try {
				const parsed = JSON.parse(fs.readFileSync(path.join(sub, name), "utf8"));
				const v = typeof parsed?.v === "number" ? String(parsed.v) : "missing";
				versions[v] = (versions[v] ?? 0) + 1;
				if (v !== String(PROTOCOL_VERSION)) other += 1;
			} catch {
				/* counted by probeJsonDir as broken */
			}
		}
	}
	return { versions, other };
}

/** Is the reporter listed in pi's settings? Read-only and best-effort. */
function reporterInstalled(env: NodeJS.ProcessEnv): { known: boolean; installed: boolean; detail: string } {
	const home = env.HOME ?? os.homedir();
	const file = path.join(home, ".pi", "agent", "settings.json");
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return { known: false, installed: false, detail: `cannot read ${file}` };
	}
	try {
		const parsed = JSON.parse(text);
		const packages = Array.isArray(parsed?.packages) ? parsed.packages : [];
		const hits = packages.filter((p: any) => typeof p?.source === "string" && /pi-dashboard(?![-\w])/.test(p.source));
		if (hits.length === 0) {
			return { known: true, installed: false, detail: "pi-dashboard is not in packages[]" };
		}
		const described = hits.map((p: any) => `${String(p.source)}${versionSuffix(String(p.source))}`);
		return { known: true, installed: true, detail: described.join(", ") };
	} catch (err: any) {
		return { known: false, installed: false, detail: `${file} is not valid JSON (${err?.message ?? "parse error"})` };
	}
}

/** " (1.0.0)" when the package source is a directory we can read. */
function versionSuffix(source: string): string {
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
		return typeof pkg?.version === "string" ? ` (v${pkg.version})` : "";
	} catch {
		return "";
	}
}

/** Filesystem types where inotify does not fire for writes made elsewhere. */
const NETWORK_FS = /^(nfs4?|cifs|smb3?|smbfs|sshfs|fuse\.sshfs|9p|afs|ceph|glusterfs|davfs|fuse\.rclone)$/;

/** Longest mount point containing `dir`, from a `/proc/mounts`-shaped table. */
export function mountFor(dir: string, mounts: string): { mount: string; type: string } | undefined {
	let best: { mount: string; type: string } | undefined;
	for (const line of mounts.split("\n")) {
		const [device, mountField, type] = line.split(" ");
		if (!device || !mountField) continue;
		const mount = mountField.replace(/\\040/g, " ");
		if (dir !== mount && !dir.startsWith(mount === "/" ? "/" : `${mount}/`)) continue;
		if (!best || mount.length > best.mount.length) best = { mount, type: type ?? "" };
	}
	return best;
}

function readMounts(): string {
	try {
		return fs.readFileSync("/proc/mounts", "utf8");
	} catch {
		return "";
	}
}

function eventsInfo(dir: string): { lines: number; broken: number; last?: string } {
	let text: string;
	try {
		text = fs.readFileSync(eventsPath(dir), "utf8");
	} catch {
		return { lines: 0, broken: 0 };
	}
	const lines = text.split("\n").filter((l) => l.trim().length > 0);
	let broken = 0;
	let last: string | undefined;
	for (const line of lines.slice(-200)) {
		try {
			const parsed = JSON.parse(line);
			if (typeof parsed?.ts === "string") last = parsed.ts;
		} catch {
			broken += 1;
		}
	}
	return { lines: lines.length, broken, last };
}

export function runDoctor(input: DoctorInput): DoctorReport {
	const env = input.env ?? process.env;
	const host = input.host ?? os.hostname();
	const checks: Check[] = [];

	// ---- runtime -----------------------------------------------------------
	const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
	const minor = Number.parseInt(process.versions.node.split(".")[1] ?? "0", 10);
	const nodeOk = major > 22 || (major === 22 && minor >= 18);
	checks.push(
		check(
			"node",
			nodeOk ? "ok" : "warn",
			`v${process.versions.node}${nodeOk ? "" : " (the TUI expects >= 22.18 for native TypeScript)"}`,
		),
	);

	// ---- configuration -----------------------------------------------------
	if (!input.config.exists) {
		checks.push(check("config", "ok", `${input.config.path} (not created yet, using defaults)`));
	} else if (input.config.ok) {
		const keys = Object.keys(input.config.values);
		checks.push(check("config", "ok", `${input.config.path} (${keys.length ? keys.join(", ") : "empty"})`));
	} else {
		checks.push(check("config", "warn", `${input.config.path}: ${input.config.warnings.join("; ") || "could not parse"}`));
	}

	// ---- state directory ---------------------------------------------------
	const root = probeDir(input.dir);
	if (!root.exists) {
		checks.push(
			check(
				"state dir",
				"error",
				`${input.dir} does not exist — is the pi-dashboard extension installed and a pi session running?`,
			),
		);
	} else {
		checks.push(check("state dir", "ok", `${input.dir} (${root.files} entries)`));
	}

	const agentFiles = probeJsonDir(agentsDir(input.dir));
	const agents = readAgentSnapshots(input.dir);
	const swarms = readSwarmSnapshots(input.dir);
	const brokenJson = agentFiles.broken.length + probeJsonDir(swarmsDir(input.dir)).broken.length;
	if (!root.exists) {
		// nothing more to say; the error above is the answer
	} else if (agents.length === 0) {
		checks.push(
			check(
				"snapshots",
				"warn",
				`no agent snapshots${agentFiles.files > 0 ? ` (${agentFiles.files} unreadable file(s))` : ""} — start a pi session with the reporter installed`,
			),
		);
	} else {
		const newest = agents.reduce((acc, a) => Math.max(acc, Date.parse(a.updatedAt) || 0), 0);
		const age = newest ? Date.now() - newest : Number.POSITIVE_INFINITY;
		const stale = age > input.ttlMs;
		checks.push(
			check(
				"snapshots",
				stale ? "warn" : "ok",
				`${agents.length} agent, ${swarms.length} swarm · newest heartbeat ${Number.isFinite(age) ? `${formatAge(age)} ago` : "unreadable"}${
					stale ? ` (older than the ${formatAge(input.ttlMs)} TTL → NO SIGNAL)` : ""
				}`,
			),
		);
	}

	if (brokenJson > 0) {
		checks.push(check("json", "warn", `${brokenJson} snapshot file(s) are not valid JSON (mid-write is normal)`));
	}

	const wrongProto = probeVersions(input.dir);
	if (wrongProto.other > 0) {
		const seen = Object.entries(wrongProto.versions)
			.filter(([v]) => v !== String(PROTOCOL_VERSION))
			.map(([v, n]) => `${n}×v${v}`)
			.join(", ");
		checks.push(
			check(
				"protocol",
				"error",
				`${seen} on disk, this reader speaks v${PROTOCOL_VERSION} — upgrade the extension or the TUI so both agree`,
			),
		);
	} else if (agents.length > 0) {
		checks.push(check("protocol", "ok", `v${PROTOCOL_VERSION}, agreed with every snapshot`));
	}


	// A snapshot from another host cannot be pid-checked; say so instead of
	// silently counting it as alive.
	const foreign = agents.filter((a) => a.host !== host).length;
	if (foreign > 0) {
		checks.push(check("host", "warn", `${foreign} snapshot(s) come from another host, liveness is heartbeat-only`));
	}

	// ---- reporter versions ------------------------------------------------
	// Two reporters of different versions in one fleet produce "why does that
	// agent look different" questions; say it out loud instead.
	const versions = new Map<string, number>();
	for (const a of agents) {
		if (typeof a.reporterVersion === "string" && a.reporterVersion) {
			versions.set(a.reporterVersion, (versions.get(a.reporterVersion) ?? 0) + 1);
		}
	}
	if (versions.size === 1) {
		const [version, count] = [...versions.entries()][0]!;
		checks.push(check("versions", "ok", `${count} snapshot(s) from pi-dashboard v${version}`));
	} else if (versions.size > 1) {
		const described = [...versions.entries()]
			.sort((a, b) => b[0].localeCompare(a[0], undefined, { numeric: true }))
			.map(([v, n]) => `v${v} (${n})`)
			.join(", ");
		checks.push(
			check(
				"versions",
				"warn",
				`reporters disagree: ${described} — agents on the older version may be missing fields`,
			),
		);
	}

	// ---- clock skew --------------------------------------------------------
	// A snapshot dated in the future is never "older than the TTL", so a host with
	// a fast clock produces sessions that can never go NO SIGNAL.
	const now = input.now ?? Date.now();
	if (agents.length > 0) {
		const ahead = agents
			.map((a) => Date.parse(a.updatedAt) || 0)
			.map((ts) => ts - now)
			.filter((delta) => delta > 5_000);
		if (ahead.length > 0) {
			checks.push(
				check(
					"clock",
					"warn",
					`${ahead.length} snapshot(s) dated up to ${formatAge(Math.max(...ahead))} in the future — ` +
						"that host's clock is ahead, so its sessions will never look stale",
				),
			);
		} else {
			checks.push(check("clock", "ok", "snapshot timestamps agree with this host"));
		}
	}

	// ---- filesystem --------------------------------------------------------
	if (root.exists) {
		const mount = mountFor(path.resolve(input.dir), input.mounts ?? readMounts());
		if (mount && NETWORK_FS.test(mount.type)) {
			checks.push(
				check(
					"filesystem",
					"warn",
					`${mount.type} on ${mount.mount} — file watching is unreliable there, the ${formatAge(input.ttlMs)} reload timer still polls`,
				),
			);
		} else if (mount) {
			checks.push(check("filesystem", "ok", `${mount.type} on ${mount.mount}`));
		}
	}

	const events = eventsInfo(input.dir);
	if (events.lines > 0) {
		const last = events.last ? `, last ${formatAge(Date.now() - Date.parse(events.last))} ago` : "";
		checks.push(
			check(
				"events",
				events.broken > 0 ? "warn" : "ok",
				`${events.lines} line(s)${last}${events.broken > 0 ? `, ${events.broken} unparseable in the tail` : ""}`,
			),
		);
	}

	// ---- reporter ----------------------------------------------------------
	const reporter = reporterInstalled(env);
	if (!reporter.known) {
		checks.push(check("reporter", "warn", reporter.detail));
	} else if (!reporter.installed) {
		checks.push(
			check(
				"reporter",
				"warn",
				`${reporter.detail} — install it with: pi install /path/to/pi-dashboard`,
			),
		);
	} else {
		checks.push(check("reporter", "ok", reporter.detail));
	}

	// ---- display -----------------------------------------------------------
	// A pipe is not a problem: --doctor and --once are meant for one. It is
	// still worth saying, because "no colours and no keys" starts here.
	checks.push(
		check(
			"display",
			"ok",
			`color ${input.color ? "on" : "off"}${process.stdout.isTTY ? "" : ", stdout is not a TTY (interactive mode needs one; --once works)"}`,
		),
	);
	checks.push(
		check(
			"keep-awake",
			input.keepAwake?.enabled === false ? "warn" : "ok",
			input.keepAwake?.enabled === false
				? "disabled (--no-keepawake or config)"
				: `enabled, last method: ${input.keepAwake?.method ?? "not started (--once)"}`,
		),
	);

	const errors = checks.filter((c) => c.verdict === "error").length;
	const warns = checks.filter((c) => c.verdict === "warn").length;
	const lines: string[] = [""];
	lines.push("  pi-dashboard-tui doctor");
	lines.push(`  ${checks.length} checks · ${errors} error(s) · ${warns} warning(s)`);
	lines.push("");
	const width = Math.max(...checks.map((c) => c.name.length));
	for (const c of checks) {
		lines.push(`  ${MARK[c.verdict]}  ${c.name.padEnd(width)}  ${c.detail}`);
	}
	lines.push("");
	lines.push(
		errors > 0
			? "  verdict: the dashboard cannot work until the FAIL lines are fixed"
			: warns > 0
				? "  verdict: usable, with warnings"
				: "  verdict: healthy",
	);
	lines.push("");

	return { checks, lines, ok: errors === 0 };
}
