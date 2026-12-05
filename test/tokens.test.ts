import assert from "node:assert/strict";
import test from "node:test";
import { estimateTokens, headChars, headWithin, lineCount, shellQuote, tailChars } from "../src/tokens.ts";

test("estimateTokens handles empty, ASCII, and CJK", () => {
	assert.equal(estimateTokens(""), 0);
	assert.equal(estimateTokens("abcdef"), 2);
	assert.equal(estimateTokens("日本語"), 2); // 3 * 2/3 = 2
	assert.equal(estimateTokens("abc日本語"), 3); // 1 + 2 = 3
});

test("headWithin guards <= 0 budget and preserves surrogate pairs", () => {
	assert.equal(headWithin("hello world", 0), "");
	assert.equal(headWithin("hello world", -5), "");
	assert.equal(headWithin("short", 100), "short");
	// Emoji is 2 UTF-16 code units (surrogate pair) -> must never produce lone surrogate
	const s = "😀".repeat(10);
	const cut = headWithin(s, 3);
	assert.equal(cut.length % 2, 0);
	assert.ok(cut.length > 0);
});

test("lineCount follows wc -l semantics", () => {
	assert.equal(lineCount(""), 0);
	assert.equal(lineCount("a"), 1);
	assert.equal(lineCount("a\n"), 1);
	assert.equal(lineCount("a\nb\n"), 2);
	assert.equal(lineCount("a\nb"), 2);
});

test("headChars / tailChars and shellQuote handle edge cases", () => {
	assert.equal(headChars("abc", 0), "");
	assert.equal(tailChars("abc", 0), "");
	assert.equal(shellQuote("plain/path-1.txt"), "plain/path-1.txt");
	assert.equal(shellQuote("with space's.txt"), "'with space'\\''s.txt'");
});
