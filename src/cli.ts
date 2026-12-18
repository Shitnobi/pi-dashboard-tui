/**
 * Command-line parsing. Kept separate from `index.ts` so it can be unit-tested
 * and so `--help` works even when the state directory is unreadable.
 *
 * Resolution order (lowest to highest): built-in defaults → config file →
 * environment variables → flags. `--no-config` drops the file from the chain,
 * `--config <path>` points it somewhere else.
 */
import { DEFAULT_INTERVAL_MS, DEFAULT_TTL_MS, intEnv, stateDir } from "./protocol.ts";
import { CHAT_HOSTS, configPath, loadConfig, type ChatHost, type ConfigValues, type LoadedConfig, type Palette } from "./config.ts";
import type { SortMode } from "./store.ts";

export interface CliOptions {
	dir: string;
	once: boolean;
	plain: boolean;
	color: boolean;
	keepAwake: boolean;
	readOnly: boolean;
	ttlMs: number;
	intervalMs: number;
	sort: SortMode;
	filter: string;
	palette: Palette;
	/** Chat tabs: on unless the config or a flag says otherwise. */
	chat: boolean;
	chatHost: ChatHost;
	/** Stop a live pi-dashboardd and start a fresh one when the TUI starts. */
	restartHost: boolean;
	chatCwd?: string;
	chatModel?: string;
	chatRole?: string;
	/** Page to open first (agents, events, swarms, settings, help). */
	page?: string;
}

export interface ParsedCli {
	action: "run" | "help" | "version" | "doctor";
	options: CliOptions;
	errors: string[];
	/** The config file (and its problems) this run used. */
	config: LoadedConfig;
}

const SORTS: SortMode[] = ["spawn", "busy", "name"];
const PALETTES: Palette[] = ["default", "mono"];
/**
 * Tab pages, for `--page`. The page registry is authoritative; this list only
 * lets a typo fail at parse time instead of after the alt screen is up
 * (App.setPage still refuses an unknown id, as the backstop).
 */
const PAGE_IDS = ["chat", "agents", "events", "swarms", "settings", "help"];

export const USAGE = `pi-dashboard-tui — a live terminal dashboard for pi agent sessions

USAGE
  pi-dashboard-tui [options]
  pi-dashboard-tui --doctor

OPTIONS
  -d, --dir <path>        state directory written by the pi-dashboard extension
                          (default: $PI_DASHBOARD_DIR, config dir, or ~/.pi/agent/dashboard)
      --once              render a single frame and exit (good for pipes/tests)
      --doctor            probe the state directory, config and reporter, then exit
      --plain             strip colours (implies --once output has no ANSI)
      --no-color          same as --plain for the interactive display
      --mono              monochrome palette: borders and weights only
      --no-keepawake      do not inhibit screen blanking
      --read-only         never delete snapshots, even provably dead ones
      --ttl <ms>          treat a snapshot as stale after this long
                          (default: $PI_DASHBOARD_TTL_MS or ${DEFAULT_TTL_MS})
      --interval <ms>     refresh interval floor (default: ${DEFAULT_INTERVAL_MS})
      --sort <mode>       spawn | busy | name  (default: spawn)
      --filter <text>     start with a filter applied
      --page <id>         open this page first (chat | agents | events | swarms |
                          settings | help)
      --no-chat           disable chat tabs entirely (tiles only)
      --chat-host <mode>  auto | manual — start the chat host for you (default auto)
      --restart-host      restart a running pi-dashboardd on start (suspends open
                          chats briefly while the new host resumes them)
      --chat-cwd <path>   working directory for chats started here
      --chat-model <p/m>  provider/model for new chats
      --role <text>       label this instance ("screen", "tmux", …)
      --config <path>     settings file (default: $PI_DASHBOARD_CONFIG or
                          ~/.config/pi-dashboard/config.json)
      --no-config         ignore the settings file entirely
  -h, --help              show this help
  -v, --version           print the version

CONFIGURATION
  Settings live in JSON; the Settings page edits and saves them (press w).
  Recognised keys: dir, ttlMs, intervalMs, sort, palette, color, keepAwake,
  readOnly, chatEnabled, chatHost, chatCwd, chatModel, chatRole.
  Precedence: defaults < config file < environment < flags.

CHAT TABS
  The chat page holds real pi conversations, one tab each. A small host daemon
  (pi-dashboardd) owns the pi processes, so several dashboards - the local
  screen and a tmux pane, say - can read and drive the same chats. Chats live in
  <dir>/chats; the host starts with the first message and the settings above
  control it.

KEYS
  q quit · ? help · 1-5 pages · c chat · ↑↓←→ move · enter detail · / filter
  s sort · p pause · r reload · esc back · K keep-awake · w save settings

ENVIRONMENT
  PI_DASHBOARD_DIR, PI_DASHBOARD_TTL_MS, PI_DASHBOARD_INTERVAL_MS,
  PI_DASHBOARD_CONFIG, PI_DASHBOARD_CHAT, PI_DASHBOARD_CHAT_HOST,
  PI_DASHBOARD_CHAT_CWD, PI_DASHBOARD_CHAT_MODEL, PI_DASHBOARD_CHAT_ROLE,
  PI_DASHBOARD_PI, PI_DASHBOARD_NODE, XDG_CONFIG_HOME, NO_COLOR, COLUMNS, LINES
`;

function takeValue(
	argv: string[],
	index: number,
	inline: string | undefined,
	flag: string,
	errors: string[],
): string | undefined {
	if (inline !== undefined) return inline;
	const next = argv[index + 1];
	if (next === undefined || next.startsWith("-")) {
		errors.push(`${flag} needs a value`);
		return undefined;
	}
	return next;
}

/**
 * Build the effective options: defaults, then whatever the config file says,
 * then the environment, then the flags. `flags` only contains keys the user
 * actually typed, which is what lets config and env keep their own precedence.
 */
function resolveOptions(flags: Partial<CliOptions>, config: ConfigValues, env: NodeJS.ProcessEnv): CliOptions {
	const envTtl = intEnv("PI_DASHBOARD_TTL_MS", 0, env);
	const envInterval = intEnv("PI_DASHBOARD_INTERVAL_MS", 0, env);
	const explicitDir = env.PI_DASHBOARD_DIR?.trim();
	const envChat = env.PI_DASHBOARD_CHAT?.trim().toLowerCase();
	const envChatHost = env.PI_DASHBOARD_CHAT_HOST?.trim();

	const options: CliOptions = {
		dir: explicitDir ? stateDir(env) : (config.dir ?? stateDir(env)),
		once: false,
		plain: false,
		color: config.color ?? true,
		keepAwake: config.keepAwake ?? true,
		readOnly: config.readOnly ?? false,
		ttlMs: envTtl || config.ttlMs || DEFAULT_TTL_MS,
		intervalMs: envInterval || config.intervalMs || DEFAULT_INTERVAL_MS,
		sort: config.sort ?? "spawn",
		filter: "",
		palette: config.palette ?? "default",
		chat: envChat ? !["0", "off", "false", "no"].includes(envChat) : (config.chatEnabled ?? true),
		chatHost:
			envChatHost && CHAT_HOSTS.includes(envChatHost as ChatHost)
				? (envChatHost as ChatHost)
				: (config.chatHost ?? "auto"),
		restartHost: false,
		chatCwd: env.PI_DASHBOARD_CHAT_CWD?.trim() || config.chatCwd,
		chatModel: env.PI_DASHBOARD_CHAT_MODEL?.trim() || config.chatModel,
		chatRole: env.PI_DASHBOARD_CHAT_ROLE?.trim() || config.chatRole,
	};

	for (const key of Object.keys(flags) as Array<keyof CliOptions>) {
		const value = flags[key];
		if (value !== undefined) (options as any)[key] = value;
	}
	return options;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ParsedCli {
	const flags: Partial<CliOptions> = {};
	const errors: string[] = [];
	let action: ParsedCli["action"] = "run";
	let configFile: string | undefined;
	let useConfig = true;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		const eq = arg.indexOf("=");
		const flag = eq > 0 ? arg.slice(0, eq) : arg;
		const inline = eq > 0 ? arg.slice(eq + 1) : undefined;

		switch (flag) {
			case "-h":
			case "--help":
				action = "help";
				break;
			case "-v":
			case "--version":
				action = "version";
				break;
			case "--doctor":
				action = "doctor";
				break;
			case "--config": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					configFile = value;
					if (inline === undefined) i += 1;
				}
				break;
			}
			case "--no-config":
				useConfig = false;
				break;
			case "-d":
			case "--dir": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					flags.dir = value;
					if (inline === undefined) i += 1;
				}
				break;
			}
			case "--once":
				flags.once = true;
				break;
			case "--plain":
				flags.plain = true;
				break;
			case "--no-color":
				flags.color = false;
				break;
			case "--mono":
				flags.palette = "mono";
				break;
			case "--no-keepawake":
				flags.keepAwake = false;
				break;
			case "--read-only":
				flags.readOnly = true;
				break;
			case "--no-chat":
				flags.chat = false;
				break;
			case "--chat":
				flags.chat = true;
				break;
			case "--restart-host":
				flags.restartHost = true;
				break;
			case "--chat-host": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					if (CHAT_HOSTS.includes(value as ChatHost)) flags.chatHost = value as ChatHost;
					else errors.push(`--chat-host must be one of ${CHAT_HOSTS.join(", ")}, got “${value}”`);
					if (inline === undefined) i += 1;
				}
				break;
			}
			case "--chat-cwd": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					flags.chatCwd = value;
					if (inline === undefined) i += 1;
				}
				break;
			}
			case "--chat-model": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					flags.chatModel = value;
					if (inline === undefined) i += 1;
				}
				break;
			}
			case "--role": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					flags.chatRole = value;
					if (inline === undefined) i += 1;
				}
				break;
			}
			case "--ttl": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					const n = Number.parseInt(value, 10);
					if (!Number.isFinite(n) || n <= 0) errors.push(`--ttl needs a positive number, got “${value}”`);
					else flags.ttlMs = n;
					if (inline === undefined) i += 1;
				}
				break;
			}
			case "--interval": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					const n = Number.parseInt(value, 10);
					if (!Number.isFinite(n) || n < 100) errors.push(`--interval needs a number >= 100, got “${value}”`);
					else flags.intervalMs = n;
					if (inline === undefined) i += 1;
				}
				break;
			}
			case "--sort": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					if (!SORTS.includes(value as SortMode)) errors.push(`--sort must be one of ${SORTS.join(", ")}, got “${value}”`);
					else flags.sort = value as SortMode;
					if (inline === undefined) i += 1;
				}
				break;
			}
			case "--palette": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					if (!PALETTES.includes(value as Palette)) {
						errors.push(`--palette must be one of ${PALETTES.join(", ")}, got “${value}”`);
					} else flags.palette = value as Palette;
					if (inline === undefined) i += 1;
				}
				break;
			}
			case "--filter": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					flags.filter = value;
					if (inline === undefined) i += 1;
				}
				break;
			}
			case "--page": {
				const value = takeValue(argv, i, inline, flag, errors);
				if (value !== undefined) {
					if (PAGE_IDS.includes(value)) flags.page = value;
					else errors.push(`unknown page \u201c${value}\u201d (${PAGE_IDS.join(", ")})`);
					if (inline === undefined) i += 1;
				}
				break;
			}
			default:
				errors.push(`unknown option “${arg}”`);
				break;
		}
	}

	const config: LoadedConfig = useConfig
		? loadConfig(configFile ?? configPath(env))
		: { path: configFile ?? configPath(env), exists: false, ok: true, values: {}, warnings: [] };

	return { action, options: resolveOptions(flags, config.values, env), errors, config };
}
