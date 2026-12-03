import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	charWidth,
	formatAge,
	padToWidth,
	rule,
	stripAnsi,
	truncateToWidth,
	visibleWidth,
	wrapClamped,
	wrapText,
} from "../src/text.ts";

describe("stripAnsi / visibleWidth", () => {
	it("ignores SGR sequences", () => {
		assert.equal(stripAnsi("\u001b[31mred\u001b[0m"), "red");
		assert.equal(visibleWidth("\u001b[1;38;5;214mBUSY\u001b[0m"), 4);
	});

	it("counts wide characters as two columns", () => {
		assert.equal(visibleWidth("漢字"), 4);
		assert.equal(visibleWidth("🔥"), 2);
		assert.equal(visibleWidth("é"), 1);
	});

	it("treats combining marks as zero width", () => {
		assert.equal(visibleWidth("e\u0301"), 1);
		assert.equal(charWidth(0x0301), 0);
	});
});

describe("truncateToWidth", () => {
	it("leaves short text untouched", () => {
		assert.equal(truncateToWidth("hello", 10), "hello");
	});

	it("ellipsizes to the exact width", () => {
		const out = truncateToWidth("hello world", 8);
		assert.equal(out, "hello w…");
		assert.equal(visibleWidth(out), 8);
	});

	it("never splits a wide character", () => {
		const out = truncateToWidth("漢字漢字", 5);
		assert.equal(visibleWidth(out), 5);
		assert.ok(out.startsWith("漢字"));
	});

	it("keeps styling balanced when cut", () => {
		const out = truncateToWidth("\u001b[31mabcdefghij\u001b[0m", 4);
		assert.ok(out.includes("\u001b[0m"), "a reset must be emitted so colour cannot bleed");
		assert.equal(visibleWidth(out), 4);
	});

	it("returns empty for zero width", () => {
		assert.equal(truncateToWidth("anything", 0), "");
	});
});

describe("padToWidth", () => {
	it("pads left, right and centre", () => {
		assert.equal(padToWidth("ab", 5), "ab   ");
		assert.equal(padToWidth("ab", 5, "right"), "   ab");
		assert.equal(padToWidth("ab", 5, "center"), " ab  ");
	});

	it("pads styled text by visible width", () => {
		const padded = padToWidth("\u001b[32mab\u001b[0m", 4);
		assert.equal(visibleWidth(padded), 4);
	});

	it("truncates instead of overflowing", () => {
		assert.equal(padToWidth("abcdef", 3), "abc");
	});
});

describe("wrapText / wrapClamped", () => {
	it("wraps on word boundaries", () => {
		assert.deepEqual(wrapText("the quick brown fox", 9), ["the quick", "brown fox"]);
	});

	it("hard-breaks a word longer than the width", () => {
		assert.deepEqual(wrapText("abcdefghij", 4), ["abcd", "efgh", "ij"]);
	});

	it("never exceeds the width", () => {
		for (const line of wrapText("a moderately long sentence that should wrap several times", 12)) {
			assert.ok(visibleWidth(line) <= 12, line);
		}
	});

	it("clamps to N lines with an ellipsis", () => {
		const lines = wrapClamped("one two three four five six seven eight nine ten", 10, 2);
		assert.equal(lines.length, 2);
		assert.ok(lines[1]!.endsWith("…"));
		assert.ok(visibleWidth(lines[1]!) <= 10);
	});

	it("returns fewer lines when the text is short", () => {
		assert.deepEqual(wrapClamped("hi", 10, 4), ["hi"]);
	});
});

describe("formatAge", () => {
	it("scales from seconds to days", () => {
		assert.equal(formatAge(0), "0s");
		assert.equal(formatAge(4_400), "4s");
		assert.equal(formatAge(90_000), "1m");
		assert.equal(formatAge(3 * 3_600_000), "3h");
		assert.equal(formatAge(50 * 3_600_000), "2d");
	});
});

describe("rule", () => {
	it("builds a full-width rule", () => {
		assert.equal(visibleWidth(rule(10, "╭", "─", "╮")), 10);
	});
});
