/**
 * Finding the `pi` executable.
 *
 * The dashboard is usually started from a shell where `pi` is a wrapper on PATH,
 * but it is also started from a tmux server, a systemd unit or a desktop
 * launcher, where PATH is whatever that environment inherited. So the search
 * falls back to the places pi installs itself before giving up.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface LocateResult {
	command: string;
	/** How it was found, for `--doctor` and error messages. */
	source: "env" | "path" | "pi-home" | "missing";
}

function isExecutable(file: string): boolean {
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile()) return false;
		fs.accessSync(file, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
	const raw = env.PATH ?? "";
	for (const part of raw.split(path.delimiter)) {
		if (!part) continue;
		const candidate = path.join(part, name);
		if (isExecutable(candidate)) return candidate;
	}
	return undefined;
}

export function locatePi(env: NodeJS.ProcessEnv = process.env): LocateResult {
	const explicit = env.PI_DASHBOARD_PI?.trim();
	if (explicit && isExecutable(explicit)) return { command: explicit, source: "env" };

	const fromPath = onPath("pi", env);
	if (fromPath) return { command: fromPath, source: "path" };

	const home = env.HOME || os.homedir();
	const candidates = [
		path.join(home, ".pi", "agent", "bin", "pi"),
		path.join(home, ".local", "bin", "pi"),
		"/usr/local/bin/pi",
		"/usr/bin/pi",
		"/opt/homebrew/bin/pi",
	];
	for (const candidate of candidates) {
		if (isExecutable(candidate)) return { command: candidate, source: "pi-home" };
	}

	return { command: "pi", source: "missing" };
}

/** The node that runs the daemon: the one running the dashboard, by default. */
export function nodeCommand(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.PI_DASHBOARD_NODE?.trim();
	return explicit || process.execPath;
}
