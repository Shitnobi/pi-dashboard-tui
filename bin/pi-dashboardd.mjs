#!/usr/bin/env node
/**
 * The chat host: one long-lived process that owns every open chat's pi child.
 *
 * Normally started for you by the dashboard (`chat.host: "auto"`); run it by hand
 * when you want to watch it, or to keep conversations alive across dashboard
 * restarts.
 */
import { readFileSync } from "node:fs";
import { runHost } from "../src/chat/host.ts";

// The lock records which build is running: the doctor compares it against the
// dashboards, and "?" in that field tells nobody anything.
if (!process.env.PI_DASHBOARD_VERSION) {
	try {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		if (typeof pkg.version === "string") process.env.PI_DASHBOARD_VERSION = pkg.version;
	} catch {
		/* a bundle without package.json is fine */
	}
}

const code = await runHost(process.argv.slice(2)).catch((err) => {
	console.error("pi-dashboardd:", err instanceof Error ? err.stack ?? err.message : err);
	return 1;
});

process.exitCode = code;
