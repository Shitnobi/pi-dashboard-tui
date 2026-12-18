/**
 * The dashboard's contract with the pi-qwen4-thinking extension.
 *
 * The extension owns the actual per-session config. The dashboard only names
 * the levels, recognises Qwen4 models, and sends a command to the selected
 * chat's pi child. Keeping the command name/status key here means the picker,
 * host, and tests cannot drift apart.
 */

export type Qwen4ThinkingLevel = "off" | "low" | "high" | "xhigh";
export type Qwen4ThinkingSetting = Qwen4ThinkingLevel | "default";

export const QWEN4_THINK_COMMAND = "qwen4-think";
export const QWEN4_THINK_STATUS_KEY = "qwen4-think";

export interface Qwen4ThinkingChoice {
	value: Qwen4ThinkingSetting;
	label: string;
	hint: string;
}

export const QWEN4_THINKING_CHOICES: readonly Qwen4ThinkingChoice[] = [
	{ value: "default", label: "default", hint: "the model's own setting (high)" },
	{ value: "off", label: "off", hint: "no thinking" },
	{ value: "low", label: "low", hint: "brief thinking" },
	{ value: "high", label: "high", hint: "deep thinking" },
	{ value: "xhigh", label: "xhigh", hint: "deeper" },
];

/** qwen4:35b-a3b-nvfp4 and future qwen4 tags, not qwen3.8. */
export function isQwen4Model(id: string | undefined): boolean {
	if (!id) return false;
	return /(^|[/\:_-])qwen4(?=$|[/\:_-])/i.test(id);
}

export function isQwen4ThinkingSetting(raw: unknown): raw is Qwen4ThinkingSetting {
	return raw === "default" || raw === "off" || raw === "low" || raw === "high" || raw === "xhigh";
}

/** Read the level out of the extension's `qwen4-think: <level>` status line. */
export function qwen4ThinkingFromStatus(status: string | undefined): Qwen4ThinkingSetting {
	if (!status) return "default";
	const match = /qwen4-think:\s*([a-z]+)/i.exec(status);
	const value = match?.[1]?.toLowerCase();
	return isQwen4ThinkingSetting(value) ? value : "default";
}