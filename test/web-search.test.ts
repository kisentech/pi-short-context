import assert from "node:assert/strict";
import test from "node:test";
import { formatSearchResults, runWebSearch } from "../src/web-search.ts";

test("formatSearchResults formats empty and populated results cleanly", () => {
	assert.equal(formatSearchResults("foo", []), "No web search results for: foo");
	const out = formatSearchResults("pi agent", [
		{ title: "Pi Docs", url: "https://pi.dev", snippet: "Line 1\n  Line 2" },
	]);
	assert.ok(out.includes("1. Pi Docs"));
	assert.ok(out.includes("URL: https://pi.dev"));
	assert.ok(out.includes("Line 1 Line 2"));
});

test("runWebSearch rejects immediately when passed an already-aborted signal", async () => {
	const ac = new AbortController();
	ac.abort();
	const t0 = Date.now();
	await assert.rejects(
		() => runWebSearch({ url: "http://127.0.0.1:1/search", timeoutMs: 5000 }, "test", 5, ac.signal),
		(err: any) => err?.name === "AbortError",
	);
	assert.ok(Date.now() - t0 < 500, "already-aborted signal must reject immediately");
});
