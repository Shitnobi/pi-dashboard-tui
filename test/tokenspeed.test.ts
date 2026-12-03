import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	TOKEN_SPEED_TTL_MS,
	TokenSpeedMeter,
	formatTokenCount,
	formatTokenSpeed,
	parseTokenSpeedStatus,
} from "../src/tokenspeed.ts";

describe("formatTokenCount", () => {
	it("compacts context sizes", () => {
		assert.equal(formatTokenCount(812), "812");
		assert.equal(formatTokenCount(1234), "1.2k");
		assert.equal(formatTokenCount(32_768), "32.8k");
		assert.equal(formatTokenCount(128_000), "128k");
		assert.equal(formatTokenCount(1_200_000), "1.2M");
		assert.equal(formatTokenCount(undefined), undefined);
	});
});

describe("formatTokenSpeed", () => {
	it("formats magnitudes like the tokens-per-second plugin", () => {
		assert.equal(formatTokenSpeed(undefined), undefined);
		assert.equal(formatTokenSpeed(0), undefined);
		assert.equal(formatTokenSpeed(9.5), "9.5 tok/s");
		assert.equal(formatTokenSpeed(42), "42 tok/s");
		assert.equal(formatTokenSpeed(1250), "1.3k tok/s");
	});
});

describe("parseTokenSpeedStatus", () => {
	it("reads the live and final footer forms", () => {
		assert.equal(parseTokenSpeedStatus("⚡ ~275 tok/s"), 275);
		assert.equal(parseTokenSpeedStatus("\u001b[36m⚡ 273 tok/s\u001b[0m · 38 tok in 0.1s"), 273);
		assert.equal(parseTokenSpeedStatus("⚡ 1.2k tok/s"), 1200);
		assert.equal(parseTokenSpeedStatus("⚡ …"), undefined);
		assert.equal(parseTokenSpeedStatus(undefined), undefined);
	});
});

describe("TokenSpeedMeter", () => {
	it("turns a growing token counter into a rate", () => {
		const meter = new TokenSpeedMeter();
		meter.observe("s1", 1000, 10_000);
		meter.observe("s1", 1200, 12_000);
		assert.equal(meter.get("s1", 12_500), 100);
	});

	it("uses the snapshot timestamp, not the poll time", () => {
		const meter = new TokenSpeedMeter();
		meter.observe("s1", 100, 1_000);
		meter.observe("s1", 100, 2_000); // an unchanged heartbeat
		meter.observe("s1", 300, 3_000); // four seconds after the real sample
		assert.equal(meter.get("s1", 3_100), 100);
	});

	it("prefers an exact reading over the estimate", () => {
		const meter = new TokenSpeedMeter();
		meter.observe("s1", 100, 1_000);
		meter.observe("s1", 200, 2_000);
		meter.observe("s1", 200, 2_000, 273);
		assert.equal(meter.get("s1", 2_100), 273);
	});

	it("resets when a counter starts over", () => {
		const meter = new TokenSpeedMeter();
		meter.observe("s1", 1000, 1_000);
		meter.observe("s1", 1100, 2_000);
		meter.observe("s1", 10, 3_000);
		assert.equal(meter.get("s1", 3_100), undefined);
		meter.observe("s1", 60, 3_500);
		assert.equal(meter.get("s1", 3_600), 100);
	});

	it("does not measure the next turn across an idle gap", () => {
		const meter = new TokenSpeedMeter();
		meter.observe("s1", 100, 1_000);
		meter.observe("s1", 200, 2_000);
		meter.pause("s1"); // the turn ended
		meter.observe("s1", 900, 30_000); // the next turn's first snapshot
		assert.equal(meter.get("s1", 30_100), undefined);
	});

	it("expires a reading that stopped updating", () => {
		const meter = new TokenSpeedMeter();
		meter.observe("s1", 100, 1_000);
		meter.observe("s1", 200, 2_000);
		assert.equal(meter.get("s1", 2_000 + TOKEN_SPEED_TTL_MS), 100);
		assert.equal(meter.get("s1", 2_000 + TOKEN_SPEED_TTL_MS + 1), undefined);
	});

	it("forgets sessions that left the fleet", () => {
		const meter = new TokenSpeedMeter();
		meter.observe("s1", 100, 1_000);
		meter.observe("s1", 200, 2_000);
		meter.retain(new Set(["s2"]), 2_100);
		assert.equal(meter.get("s1", 2_100), undefined);
	});
});
