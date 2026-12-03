/**
 * Token speed for agents that do not forward the pi-tokens-per-second footer.
 *
 * The reporter publishes a cumulative `tokens` counter; a dashboard can turn
 * the growth of that counter between snapshots into a reading, the same way the
 * chat page estimates a hosted chat's speed when its host is too old to pass
 * `ctx.ui.setStatus` through. Chat snapshots that do carry the plugin's exact
 * status win over the estimate.
 */

/** How long a reading stays on screen after its last sample. */
export const TOKEN_SPEED_TTL_MS = 6000;

/** Compact token counts for context sizes: "812", "32.8k", "200k", "1.2M". */
export function formatTokenCount(tokens: number | undefined): string | undefined {
	if (tokens === undefined || !Number.isFinite(tokens) || tokens < 0) return undefined;
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}M`;
	if (tokens >= 100_000) return `${Math.round(tokens / 1000)}k`;
	if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
	return `${Math.round(tokens)}`;
}

/** "42 tok/s", "1.2k tok/s", or undefined when the number is unusable. */
export function formatTokenSpeed(tps: number | undefined): string | undefined {
	if (tps === undefined || !Number.isFinite(tps) || tps <= 0) return undefined;
	if (tps >= 1000) return `${(tps / 1000).toFixed(1)}k tok/s`;
	if (tps >= 10) return `${Math.round(tps)} tok/s`;
	return `${tps.toFixed(1)} tok/s`;
}

/**
 * Pull the numeric rate out of the pi-tokens-per-second footer text.
 * Accepts the live "~275 tok/s" and final "273 tok/s · 38 tok in 0.1s" forms,
 * including the plugin's "1.2k tok/s" magnitudes.
 */
export function parseTokenSpeedStatus(text: string | undefined): number | undefined {
	if (!text) return undefined;
	const match = /([0-9]+(?:\.[0-9]+)?)\s*(k)?\s*tok\/s/i.exec(text);
	if (!match) return undefined;
	const value = Number(match[1]);
	if (!Number.isFinite(value) || value <= 0) return undefined;
	return match[2] ? value * 1000 : value;
}

interface Sample {
	tokens: number;
	at: number;
}

interface Reading {
	tps: number;
	at: number;
}

/**
 * Per-session token meter.
 *
 * `observe()` is fed every snapshot. A reading needs two samples with a growing
 * counter; using the snapshot's own `updatedAt` (rather than poll time) keeps
 * the rate independent of how often the dashboard happens to redraw. When the
 * counter stops growing the last reading is kept for `TOKEN_SPEED_TTL_MS`, so a
 * finished reply still shows its measured speed briefly instead of blinking
 * away between heartbeats.
 */
export class TokenSpeedMeter {
	private readonly samples = new Map<string, Sample>();
	private readonly readings = new Map<string, Reading>();

	/**
	 * Record one observation. `exactTps` is an already-measured rate (for
	 * example the tokens-per-second plugin's status text) and takes precedence.
	 */
	observe(key: string, tokens: number | undefined, at: number, exactTps?: number): void {
		if (exactTps !== undefined && Number.isFinite(exactTps) && exactTps > 0 && Number.isFinite(at)) {
			this.readings.set(key, { tps: exactTps, at });
		}
		if (tokens === undefined || !Number.isFinite(tokens) || tokens < 0 || !Number.isFinite(at)) return;

		const prior = this.samples.get(key);
		if (!prior) {
			this.samples.set(key, { tokens, at });
			return;
		}
		// A new turn may restart the counter. Treat that as a fresh baseline.
		if (tokens < prior.tokens) {
			this.samples.set(key, { tokens, at });
			this.readings.delete(key);
			return;
		}
		if (tokens === prior.tokens) return;
		if (at <= prior.at) {
			// Same timestamp (or a clock step backwards): keep the earlier anchor
			// when it is equal, reset it when the clock went backwards.
			this.samples.set(key, { tokens, at: at < prior.at ? at : prior.at });
			return;
		}
		const seconds = (at - prior.at) / 1000;
		this.readings.set(key, { tps: (tokens - prior.tokens) / seconds, at });
		this.samples.set(key, { tokens, at });
	}

	/**
	 * End the current measuring window without discarding the last reading. A
	 * session that goes idle keeps its final speed for the TTL, but the next
	 * turn starts from a fresh token baseline instead of measuring across the
	 * idle gap.
	 */
	pause(key: string): void {
		this.samples.delete(key);
	}

	/** The latest reading for `key`, if it is still fresh. */
	get(key: string, now: number): number | undefined {
		const reading = this.readings.get(key);
		if (!reading) return undefined;
		if (now - reading.at > TOKEN_SPEED_TTL_MS || reading.at - now > TOKEN_SPEED_TTL_MS) {
			this.readings.delete(key);
			return undefined;
		}
		return reading.tps;
	}

	/** Forget sessions that are no longer in the fleet. */
	retain(keys: Set<string>, now: number): void {
		for (const key of this.samples.keys()) {
			if (!keys.has(key)) this.samples.delete(key);
		}
		for (const [key, reading] of this.readings) {
			if (!keys.has(key) || now - reading.at > TOKEN_SPEED_TTL_MS) this.readings.delete(key);
		}
	}
}
