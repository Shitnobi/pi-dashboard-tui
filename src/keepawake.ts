/**
 * Keep the screen (and the machine) awake while the dashboard is open.
 *
 * A wall display is useless if the OS blanks it after ten minutes, so we hold
 * whatever idle inhibition we can for as long as the TUI runs and release it
 * on exit. Two independent mechanisms are combined on Linux:
 *
 *   Inhibitor (anything that *might* honor it):
 *     linux + systemd   systemd-inhibit --what=idle ... sleep infinity
 *                       (logind idle inhibitor: honored by GNOME/KDE/MATE and
 *                       by logind's own IdleAction — but by nothing else)
 *     linux + X11       org.freedesktop.ScreenSaver.Inhibit over the session
 *                       bus (or org.gnome.ScreenSaver / org.mate.ScreenSaver)
 *     macOS             caffeinate -dims -w <pid>
 *
 *   X11 takeover (runs *alongside* the inhibitor, not only as a
 *   fallback): on bare window managers — i3, awesome, plain startx — nothing
 *   consumes logind idle inhibitors, so an "active" inhibitor proves nothing
 *   about the screen; the X server is the only authority. And its DPMS
 *   timers only reset on real input — neither `xset s reset` nor
 *   `xset dpms force on` resets them (verified empirically) — so:
 *     - disable DPMS blanking (`xset dpms 0 0 0`), restoring the previous
 *       timeouts on exit
 *     - every 20 s, skip everything while a locker is running (a locked
 *       screen should stay dark, and a forced screensaver reset makes
 *       xss-lock kill the locker it started): `pkill -HUP -x xss-lock`
 *       (xss-lock's own reset path, a no-op while locked), `xdg-screensaver
 *       reset` / `xset s reset` — resets the MIT-SCREEN-SAVER timer so
 *       xss-lock never fires the locker
 *
 * Everything is injectable so the decision logic can be tested without
 * touching the real desktop.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";

export type KeepAwakeMethod =
	| "systemd-inhibit"
	| "dbus-screensaver"
	| "x11-takeover"
	| "caffeinate"
	| "unsupported"
	| "disabled"
	| "none";

export interface KeepAwakeStatus {
	active: boolean;
	method: KeepAwakeMethod;
	detail: string;
}

export interface KeepAwakeDeps {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	spawnFn?: typeof spawn;
	execFn?: (cmd: string, args: string[]) => string;
	/** How long to wait for a strategy to prove itself. */
	verifyMs?: number;
	log?: (msg: string) => void;
}

export interface KeepAwakeOptions {
	enabled?: boolean;
	deps?: KeepAwakeDeps;
}

const WHO = "pi-dashboard-tui";
const WHY = "Live agent dashboard is open";
const RESET_INTERVAL_MS = 20_000;

/** Lockers whose presence means the poke must stand down (screen is locked). */
const LOCKERS = ["i3lock", "i3lock-color", "swaylock", "hyprlock", "slock", "xtrlock", "physlock"];

export class KeepAwake {
	private readonly enabled: boolean;
	private readonly deps: Required<Pick<KeepAwakeDeps, "platform" | "env" | "spawnFn" | "execFn" | "verifyMs" | "log">>;
	private child: ChildProcess | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private dbusCookie: number | undefined;
	private dbusService: string | undefined;
	private dbusPath: string | undefined;
	private dpmsSaved: { standby: number; suspend: number; off: number } | undefined;
	private state: KeepAwakeStatus;

	constructor(opts: KeepAwakeOptions = {}) {
		const deps = opts.deps ?? {};
		this.enabled = opts.enabled !== false;
		this.deps = {
			platform: deps.platform ?? process.platform,
			env: deps.env ?? process.env,
			spawnFn: deps.spawnFn ?? spawn,
			execFn: deps.execFn ?? defaultExec,
			verifyMs: deps.verifyMs ?? 350,
			log: deps.log ?? (() => {}),
		};
		this.state = this.enabled
			? { active: false, method: "none", detail: "not started" }
			: { active: false, method: "disabled", detail: "disabled by --no-keepawake" };
	}

	status(): KeepAwakeStatus {
		return { ...this.state };
	}

	/** Start whatever will keep the screen awake; returns the resulting status. */
	async start(): Promise<KeepAwakeStatus> {
		if (!this.enabled) return this.status();
		if (this.state.active) return this.status();

		if (this.deps.platform === "darwin") {
			if (await this.tryCaffeinate()) return this.status();
			this.state = { active: false, method: "none", detail: "caffeinate failed" };
			return this.status();
		}

		if (this.deps.platform !== "linux") {
			this.state = {
				active: false,
				method: "unsupported",
				detail: `automatic idle inhibition is not implemented for ${this.deps.platform}`,
			};
			return this.status();
		}

		// Mechanism 1: an inhibitor, for every daemon that honors one.
		let inhibited = false;
		if (await this.trySystemdInhibit()) inhibited = true;
		if (!inhibited) inhibited = this.tryDbusScreenSaver();

		// Mechanism 2: the X11 heartbeat poke, for everything that does not
		// (bare window managers) — runs alongside the inhibitor, because
		// "the systemd-inhibit process is alive" says nothing about the screen.
		const poking = this.startX11Poke();

		if (inhibited) {
			if (poking) this.appendDetail(`; X11 takeover (DPMS blanking off, screensaver reset every ${RESET_INTERVAL_MS / 1000}s)`);
			return this.status();
		}
		if (poking) {
			this.deps.log("keep-awake: X11 takeover only");
			this.state = {
				active: true,
				method: "x11-takeover",
				detail: `X11 takeover (DPMS blanking off, screensaver reset every ${RESET_INTERVAL_MS / 1000}s)`,
			};
			return this.status();
		}

		this.state = { active: false, method: "none", detail: "no idle-inhibition mechanism available" };
		return this.status();
	}

	stop(): void {
		this.restoreDpms();

		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;

		if (this.dbusCookie !== undefined && this.dbusService && this.dbusPath) {
			try {
				this.deps.execFn("dbus-send", [
					"--session",
					`--dest=${this.dbusService}`,
					this.dbusPath,
					`${this.dbusService}.UnInhibit`,
					`uint32:${this.dbusCookie}`,
				]);
			} catch {
				/* bus went away: the inhibitor dies with our session anyway */
			}
			this.dbusCookie = undefined;
		}

		if (this.child) {
			try {
				this.child.kill("SIGTERM");
			} catch {
				/* already gone */
			}
			this.child = undefined;
		}

		if (this.state.active) this.state = { active: false, method: this.state.method, detail: "released" };
	}

	// --- inhibitor strategies ----------------------------------------------

	private async trySystemdInhibit(): Promise<boolean> {
		if (!binExists("systemd-inhibit", this.deps.execFn)) return false;
		const args = [
			"--what=idle",
			`--who=${WHO}`,
			`--why=${WHY}`,
			"--mode=block",
			"sleep",
			"infinity",
		];
		let child: ChildProcess;
		try {
			child = this.deps.spawnFn("systemd-inhibit", args, { stdio: "ignore", detached: false });
		} catch {
			return false;
		}
		this.child = child;

		const failed = await new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => resolve(false), this.deps.verifyMs);
			child.once("error", () => {
				clearTimeout(timer);
				resolve(true);
			});
			child.once("exit", () => {
				clearTimeout(timer);
				resolve(true);
			});
		});

		if (failed) {
			try {
				child.kill("SIGTERM");
			} catch {
				/* ignore */
			}
			this.child = undefined;
			return false;
		}

		this.deps.log("keep-awake: holding an idle inhibitor via systemd-inhibit");
		this.state = {
			active: true,
			method: "systemd-inhibit",
			detail: "logind idle inhibitor held (suspend and logind idle actions blocked)",
		};
		return true;
	}

	private tryDbusScreenSaver(): boolean {
		const session = this.deps.env.DBUS_SESSION_BUS_ADDRESS;
		const display = this.deps.env.DISPLAY;
		if (!display) return false;
		if (!session && !this.deps.env.XDG_CURRENT_DESKTOP) return false;
		if (!binExists("dbus-send", this.deps.execFn)) return false;

		const services: Array<[string, string]> = [
			["org.freedesktop.ScreenSaver", "/org/freedesktop/ScreenSaver"],
			["org.gnome.ScreenSaver", "/org/gnome/ScreenSaver"],
			["org.mate.ScreenSaver", "/org/mate/ScreenSaver"],
		];

		for (const [service, path] of services) {
			try {
				const out = this.deps.execFn("dbus-send", [
					"--session",
					"--print-reply",
					`--dest=${service}`,
					path,
					`${service}.Inhibit`,
					`string:${WHO}`,
					`string:${WHY}`,
				]);
				const match = out.match(/uint32\s+(\d+)/);
				if (!match) continue;
				this.dbusCookie = Number.parseInt(match[1], 10);
				this.dbusService = service;
				this.dbusPath = path;
				this.deps.log(`keep-awake: ScreenSaver.Inhibit via ${service} (cookie ${this.dbusCookie})`);
				this.state = {
					active: true,
					method: "dbus-screensaver",
					detail: `${service} inhibitor held (cookie ${this.dbusCookie})`,
				};
				return true;
			} catch {
				/* try the next service */
			}
		}
		return false;
	}

	private async tryCaffeinate(): Promise<boolean> {
		try {
			const child = this.deps.spawnFn("caffeinate", ["-dims", "-w", String(process.pid)], {
				stdio: "ignore",
			});
			this.child = child;
			const failed = await new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => resolve(false), this.deps.verifyMs);
				child.once("error", () => {
					clearTimeout(timer);
					resolve(true);
				});
				child.once("exit", () => {
					clearTimeout(timer);
					resolve(true);
				});
			});
			if (failed) return false;
			this.state = { active: true, method: "caffeinate", detail: "caffeinate -dims attached to this process" };
			return true;
		} catch {
			return false;
		}
	}

	// --- X11 heartbeat poke --------------------------------------------------

	/**
	 * Take over the X server's idle handling: disable DPMS blanking (its
	 * timers cannot be reset by anything short of real input) and poke the
	 * screensaver timer on an interval. Returns whether any of it runs.
	 */
	private startX11Poke(): boolean {
		const display = this.deps.env.DISPLAY;
		if (!display) return false;
		const hasXdg = binExists("xdg-screensaver", this.deps.execFn);
		const hasXset = binExists("xset", this.deps.execFn);
		if (!hasXdg && !hasXset) return false;

		// A locker already running means the screen is locked: do not touch
		// anything (a locked screen should stay dark), just arm the poke.
		if (!this.lockerRunning()) this.takeDpms(hasXset);

		const poke = (): void => {
			// Stand down while locked: lighting the lock screen is rude, and a
			// forced screensaver reset makes xss-lock kill the locker it
			// started (i3lock would exit without a password).
			if (this.lockerRunning()) return;
			if (this.processRunning("xss-lock")) {
				// xss-lock's designed heartbeat: resets the screensaver timer,
				// and is a no-op while the screen is already locked.
				this.quietly("pkill", ["-HUP", "-x", "xss-lock"]);
			}
			if (hasXdg) this.quietly("xdg-screensaver", ["reset"]);
			if (hasXset) this.quietly("xset", ["s", "reset"]);
		};

		poke();
		this.timer = setInterval(poke, RESET_INTERVAL_MS);
		this.timer.unref?.();
		this.deps.log("keep-awake: X11 takeover running (DPMS off, screensaver reset)");
		return true;
	}

	/** Disable DPMS blanking, remembering the timeouts to restore on stop. */
	private takeDpms(hasXset: boolean): void {
		if (!hasXset) return;
		let out: string;
		try {
			out = this.deps.execFn("xset", ["q"]);
		} catch {
			return; // X is gone or unreadable: leave DPMS alone
		}
		if (!/DPMS is Enabled/.test(out)) return;
		const m = out.match(/Standby:\s*(\d+)\s+Suspend:\s*(\d+)\s+Off:\s*(\d+)/);
		if (!m) return;
		const saved = {
			standby: Number.parseInt(m[1]!, 10),
			suspend: Number.parseInt(m[2]!, 10),
			off: Number.parseInt(m[3]!, 10),
		};
		if (saved.standby === 0 && saved.suspend === 0 && saved.off === 0) return; // already off
		this.dpmsSaved = saved;
		this.quietly("xset", ["dpms", "0", "0", "0"]);
	}

	private restoreDpms(): void {
		const saved = this.dpmsSaved;
		if (!saved) return;
		this.dpmsSaved = undefined;
		this.quietly("xset", ["dpms", String(saved.standby), String(saved.suspend), String(saved.off)]);
	}

	private quietly(cmd: string, args: string[]): void {
		try {
			this.deps.execFn(cmd, args);
		} catch {
			/* best effort: X may be gone, a tool may fail */
		}
	}

	/** Is a screen locker process running right now? */
	private lockerRunning(): boolean {
		return LOCKERS.some((name) => this.processRunning(name));
	}

	/** pgrep exits non-zero (and execFn throws) when nothing matches. */
	private processRunning(name: string): boolean {
		try {
			this.deps.execFn("pgrep", ["-x", name]);
			return true;
		} catch {
			return false;
		}
	}

	private appendDetail(extra: string): void {
		this.state = { ...this.state, detail: `${this.state.detail}${extra}` };
	}
}

function defaultExec(cmd: string, args: string[]): string {
	return execFileSync(cmd, args, { encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] });
}

/** Is the binary on PATH? Checked once per strategy, cached by the OS page cache. */
function binExists(cmd: string, exec: (c: string, a: string[]) => string): boolean {
	try {
		exec("sh", ["-c", `command -v ${cmd}`]);
		return true;
	} catch {
		return false;
	}
}
