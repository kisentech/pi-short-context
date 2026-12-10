import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { archiveBranchEntries, readUserArchives, searchHistory, sessionPaths } from "../src/history.ts";

test("archiveBranchEntries is idempotent and searchHistory recalls pre-compaction turns", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-hist-"));
	try {
		const p = sessionPaths(dir, "sess-1");
		const entries = [
			{ id: "e1", type: "message", timestamp: "2026-11-23T00:00:00Z", message: { role: "user", content: "Build parser X" } },
			{
				id: "e2",
				type: "message",
				timestamp: "2026-11-23T00:00:05Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Checking spec for interpolation rules." },
						{ type: "toolCall", name: "read", arguments: { path: "SPEC.md", offset: 1, limit: 50 } },
					],
				},
			},
			{
				id: "e3",
				type: "message",
				timestamp: "2026-11-23T00:00:06Z",
				message: {
					role: "toolResult",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "Rule 42: inline tables allow comments." }],
				},
			},
			{ id: "e4", type: "message", timestamp: "2026-11-23T00:01:00Z", message: { role: "user", content: "Also support Python 3.12." } },
		];

		const c1 = archiveBranchEntries(p, entries);
		assert.equal(c1.userMessages, 2);
		assert.equal(c1.totalArchived, 4);

		// Re-archiving same entries must be a no-op
		const c2 = archiveBranchEntries(p, entries);
		assert.equal(c2.userMessages, 2);
		assert.equal(c2.totalArchived, 4);

		const { task, instr } = readUserArchives(p);
		assert.equal(task.trim(), "Build parser X");
		assert.ok(instr.includes("Also support Python 3.12."));

		const found = searchHistory(p.historyJsonl, { query: "Rule 42" });
		assert.ok(found.includes("1 match(es)"));
		assert.ok(found.includes("inline tables allow comments"));

		const userOnly = searchHistory(p.historyJsonl, { role: "user" });
		assert.ok(userOnly.includes("2 match(es)"));

		// Verify JSONL has exactly 4 lines (no duplicates)
		const lines = readFileSync(p.historyJsonl, "utf8").trim().split("\n");
		assert.equal(lines.length, 4);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("archiveBranchEntries preserves 3K-8K tool outputs verbatim and searchHistory centers long matches", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-hist-mid-"));
	try {
		const p = sessionPaths(dir, "sess-mid");
		const bigBody = `${"A".repeat(2500)}\nNEEDLE_MIDDLE_7741\n${"B".repeat(2500)}`;
		archiveBranchEntries(p, [
			{
				id: "e1",
				type: "message",
				timestamp: "2026-11-25T00:00:00Z",
				message: {
					role: "toolResult",
					toolName: "bash",
					isError: false,
					content: [{ type: "text", text: bigBody }],
				},
			},
		]);

		const raw = readFileSync(p.historyJsonl, "utf8");
		assert.ok(!raw.includes("chars omitted"), "5K tool output must not omit middle");
		assert.ok(raw.includes("NEEDLE_MIDDLE_7741"));

		const found = searchHistory(p.historyJsonl, { query: "NEEDLE_MIDDLE_7741" });
		assert.ok(found.includes("1 match(es)"));
		assert.ok(found.includes("NEEDLE_MIDDLE_7741"), "excerpt must include matched middle region");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("searchHistory aborts catastrophic backtracking regexes within timeout and still supports normal regexes", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-hist-redos-"));
	try {
		const p = sessionPaths(dir, "sess-redos");
		archiveBranchEntries(p, [
			{
				id: "e1",
				type: "message",
				timestamp: "2026-11-25T00:00:00Z",
				message: {
					role: "toolResult",
					toolName: "bash",
					isError: false,
					content: [{ type: "text", text: `${"a".repeat(3000)}! OP_07 = FLUX_ETA_754` }],
				},
			},
		]);

		const t0 = Date.now();
		const res = searchHistory(p.historyJsonl, { query: "(a+)+$", regexTimeoutMs: 120 });
		const elapsed = Date.now() - t0;
		assert.ok(res.includes("timed out"), `expected timeout message, got: ${res}`);
		assert.ok(elapsed < 1500, `expected fast abort, took ${elapsed}ms`);

		// Normal regex still works
		const ok = searchHistory(p.historyJsonl, { query: "OP_0[78]\\s*=\\s*FLUX_\\w+" });
		assert.ok(ok.includes("1 match(es)"));
		assert.ok(ok.includes("FLUX_ETA_754"));

		// Invalid regex falls back to literal match
		const lit = searchHistory(p.historyJsonl, { query: "[unclosed" });
		assert.ok(lit.includes("No history entries matched"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("archiveBranchEntries creates .pi/context/.gitignore and restricts archive file permissions", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-hist-sec-"));
	try {
		const p = sessionPaths(dir, "sess-sec");
		archiveBranchEntries(p, [
			{ id: "e1", type: "message", timestamp: "2026-12-10T00:00:00Z", message: { role: "user", content: "Secret token=abc" } },
		]);

		const giPath = join(p.stateRoot, ".gitignore");
		assert.ok(existsSync(giPath), ".pi/context/.gitignore should be auto-generated");
		assert.ok(readFileSync(giPath, "utf8").split("\n").includes("*"));

		if (process.platform !== "win32") {
			assert.equal(statSync(p.task).mode & 0o777, 0o600);
			assert.equal(statSync(p.historyJsonl).mode & 0o777, 0o600);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
