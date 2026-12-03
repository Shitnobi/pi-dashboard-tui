import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { KeepAwake } from "../src/keepawake.ts";

/** Real `xset q` output shape, for the DPMS takeover tests. */
const XSET_Q = [
	"Screen Saver:",
	"  prefer blanking:  yes    allow exposures:  yes",
	"  timeout:  900    cycle:  600",
	"DPMS (Display Power Management Signaling):",
	"  Standby:  600    Suspend:  600    Off:  600",
	"  DPMS is Enabled",
	"  Monitor is On",
].join("\n");

/** A stand-in for a spawned child process. */
class FakeChild extends EventEmitter {
	killed: NodeJS.Signals | undefined;
	kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
		this.killed = signal;
		return true;
	}
}

interface Calls {
	spawns: Array<{ cmd: string; args: string[] }>;
	execs: Array<{ cmd: string; args: string[] }>;
}

/**
 * Build an exec stub: `available` lists binaries that `command -v` finds, and
 * `replies` maps a command to its stdout.
 */
function fakeExec(available: string[], replies: Record<string, string>, calls: Calls) {
	return (cmd: string, args: string[]): string => {
		calls.execs.push({ cmd, args });
		if (cmd === "sh") {
			const target = args[1]?.replace("command -v ", "") ?? "";
			if (available.includes(target)) return `/usr/bin/${target}\n`;
			throw new Error("not found");
		}
		const key = `${cmd} ${args.join(" ")}`;
		for (const [needle, reply] of Object.entries(replies)) {
			if (key.includes(needle)) return reply;
		}
		throw new Error(`unexpected exec: ${key}`);
	};
}

function harness(opts: {
	available: string[];
	replies?: Record<string, string>;
	exitImmediately?: boolean;
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
}) {
	const calls: Calls = { spawns: [], execs: [] };
	const children: FakeChild[] = [];
	const spawnFn = ((cmd: string, args: string[]) => {
		calls.spawns.push({ cmd, args });
		const child = new FakeChild();
		children.push(child);
		if (opts.exitImmediately) {
			setImmediate(() => child.emit("exit", 1));
		}
		return child;
	}) as unknown as typeof import("node:child_process").spawn;

	const keepAwake = new KeepAwake({
		enabled: true,
		deps: {
			platform: opts.platform ?? "linux",
			env: opts.env ?? { DISPLAY: ":0", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
			spawnFn,
			execFn: fakeExec(opts.available, opts.replies ?? {}, calls),
			verifyMs: 25,
		},
	});
	return { keepAwake, calls, children };
}

describe("KeepAwake", () => {
	it("does nothing when disabled", async () => {
		const keepAwake = new KeepAwake({ enabled: false });
		const status = await keepAwake.start();
		assert.equal(status.active, false);
		assert.equal(status.method, "disabled");
		assert.equal(keepAwake.status().method, "disabled");
	});

	it("holds a logind idle inhibitor when systemd-inhibit works", async () => {
		const { keepAwake, calls, children } = harness({ available: ["systemd-inhibit", "sleep"] });
		const status = await keepAwake.start();
		assert.equal(status.active, true);
		assert.equal(status.method, "systemd-inhibit");
		assert.equal(calls.spawns[0]?.cmd, "systemd-inhibit");
		assert.ok(calls.spawns[0]!.args.includes("--what=idle"));
		assert.ok(calls.spawns[0]!.args.includes("--mode=block"));
		assert.deepEqual(calls.spawns[0]!.args.slice(-2), ["sleep", "infinity"]);

		keepAwake.stop();
		assert.equal(children[0]?.killed, "SIGTERM");
		assert.equal(keepAwake.status().active, false);
	});

	it("falls back to the desktop screensaver when systemd-inhibit dies immediately", async () => {
		const { keepAwake, calls } = harness({
			available: ["systemd-inhibit", "dbus-send"],
			exitImmediately: true,
			replies: { "org.freedesktop.ScreenSaver.Inhibit": "method return\n   uint32 4242\n" },
		});
		const status = await keepAwake.start();
		assert.equal(status.method, "dbus-screensaver");
		assert.ok(status.detail.includes("4242"));
		assert.ok(calls.execs.some((c) => c.cmd === "dbus-send" && c.args.includes("--print-reply")));

		keepAwake.stop();
		const uninhibit = calls.execs.filter((c) => c.args.some((a) => a.includes("UnInhibit")));
		assert.equal(uninhibit.length, 1);
		assert.ok(uninhibit[0]!.args.includes("uint32:4242"));
	});

	it("tries gnome's screensaver when the freedesktop one is absent", async () => {
		const { keepAwake, calls } = harness({
			available: ["dbus-send"],
			replies: { "org.gnome.ScreenSaver.Inhibit": "method return\n   uint32 7\n" },
		});
		const status = await keepAwake.start();
		assert.equal(status.method, "dbus-screensaver");
		assert.ok(calls.execs.some((c) => c.args.some((a) => a.includes("org.gnome.ScreenSaver"))));
		keepAwake.stop();
	});

	it("falls back to an X11 takeover when only xset exists", async () => {
		const { keepAwake, calls } = harness({ available: ["xset"], replies: { "xset q": XSET_Q } });
		const status = await keepAwake.start();
		assert.equal(status.method, "x11-takeover");
		assert.equal(status.active, true);
		// DPMS blanking disabled up front, screensaver timer reset on the poke
		assert.ok(calls.execs.some((c) => c.cmd === "xset" && c.args.join(" ") === "dpms 0 0 0"));
		assert.ok(calls.execs.some((c) => c.cmd === "xset" && c.args.join(" ") === "s reset"));
		keepAwake.stop();
		assert.ok(calls.execs.some((c) => c.cmd === "xset" && c.args.join(" ") === "dpms 600 600 600"));
		assert.equal(keepAwake.status().active, false);
	});

	it("does not take over DPMS when it is already disabled", async () => {
		const { keepAwake, calls } = harness({
			available: ["xset"],
			replies: { "xset q": XSET_Q.replace("DPMS is Enabled", "DPMS is Disabled") },
		});
		const status = await keepAwake.start();
		assert.equal(status.method, "x11-takeover");
		assert.ok(!calls.execs.some((c) => c.args.join(" ") === "dpms 0 0 0"));
		keepAwake.stop();
		assert.ok(!calls.execs.some((c) => c.args.join(" ") === "dpms 600 600 600"));
	});

	it("runs the X11 takeover alongside a working systemd-inhibit", async () => {
		const { keepAwake, calls, children } = harness({
			available: ["systemd-inhibit", "sleep", "xset"],
			replies: { "xset q": XSET_Q },
		});
		const status = await keepAwake.start();
		assert.equal(status.active, true);
		assert.equal(status.method, "systemd-inhibit");
		assert.ok(status.detail.includes("X11 takeover"));
		assert.equal(calls.spawns[0]?.cmd, "systemd-inhibit");
		assert.ok(calls.execs.some((c) => c.cmd === "xset" && c.args.join(" ") === "dpms 0 0 0"));

		keepAwake.stop();
		assert.equal(children[0]?.killed, "SIGTERM");
		assert.ok(calls.execs.some((c) => c.cmd === "xset" && c.args.join(" ") === "dpms 600 600 600"));
	});

	it("stands down while a locker is running", async () => {
		const { keepAwake, calls } = harness({
			available: ["xset"],
			replies: { "pgrep -x i3lock": "999\n", "xset q": XSET_Q },
		});
		const status = await keepAwake.start();
		assert.equal(status.method, "x11-takeover");
		assert.ok(calls.execs.some((c) => c.cmd === "pgrep" && c.args.join(" ") === "-x i3lock"));
		// the locker gate fired: no xset at all — no DPMS takeover, no poke
		assert.ok(!calls.execs.some((c) => c.cmd === "xset"));
		keepAwake.stop();
		assert.ok(!calls.execs.some((c) => c.cmd === "xset" && c.args.join(" ") === "dpms 600 600 600"));
	});

	it("signals xss-lock instead of only poking X when xss-lock runs", async () => {
		const { keepAwake, calls } = harness({
			available: ["xset", "pkill"],
			replies: { "pgrep -x xss-lock": "2333\n", "xset q": XSET_Q },
		});
		const status = await keepAwake.start();
		assert.equal(status.method, "x11-takeover");
		const hup = calls.execs.find((c) => c.cmd === "pkill");
		assert.ok(hup);
		assert.deepEqual(hup!.args, ["-HUP", "-x", "xss-lock"]);
		// not locked, so the xset pokes still happen
		assert.ok(calls.execs.some((c) => c.cmd === "xset" && c.args.join(" ") === "s reset"));
		keepAwake.stop();
	});

	it("reports honestly when nothing is available", async () => {
		const { keepAwake } = harness({ available: [], env: {} });
		const status = await keepAwake.start();
		assert.equal(status.active, false);
		assert.equal(status.method, "none");
	});

	it("uses caffeinate on macOS", async () => {
		const { keepAwake, calls } = harness({ available: [], platform: "darwin" });
		const status = await keepAwake.start();
		assert.equal(status.method, "caffeinate");
		assert.equal(calls.spawns[0]?.cmd, "caffeinate");
		assert.ok(calls.spawns[0]!.args.includes("-w"));
		keepAwake.stop();
	});

	it("says so on platforms it cannot handle", async () => {
		const { keepAwake } = harness({ available: [], platform: "win32" });
		const status = await keepAwake.start();
		assert.equal(status.active, false);
		assert.equal(status.method, "unsupported");
	});
});
