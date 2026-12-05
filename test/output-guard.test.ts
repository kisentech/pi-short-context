import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { guardToolResult } from "../src/output-guard.ts";

test("guardToolResult passes short outputs through unchanged", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-og-"));
	try {
		const res = guardToolResult({
			toolName: "bash",
			content: [{ type: "text", text: "ok\n" }],
			cwd: dir,
			limit: 8000,
		});
		assert.equal(res, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("guardToolResult for read uses native read(offset=...) and quotes path, no bread mention", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-og-"));
	try {
		const f = join(dir, "my file.py");
		const lines = Array.from({ length: 200 }, (_, i) => `line_${i + 1} = ${"x".repeat(60)}`).join("\n") + "\n";
		writeFileSync(f, lines);
		const res = guardToolResult({
			toolName: "read",
			input: { path: "my file.py", offset: 1 },
			content: [{ type: "text", text: lines }],
			cwd: dir,
			limit: 3000,
		});
		assert.ok(res);
		const out = res.content[0].text;
		assert.ok(!out.includes("bread"));
		assert.ok(out.includes(`read(path="my file.py", offset=`));
		assert.ok(out.includes(`'my file.py'`));
		assert.ok(out.includes("of 200"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("guardToolResult for read detects overlong single line without skipping it silently", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-og-"));
	try {
		const hugeLine = "a".repeat(12000);
		const res = guardToolResult({
			toolName: "read",
			input: { path: "min.js", offset: 5 },
			content: [{ type: "text", text: hugeLine }],
			cwd: dir,
			limit: 3000,
		});
		assert.ok(res);
		const out = res.content[0].text;
		assert.match(out, /line 5.*cut mid-line/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("guardToolResult for read detects mid-line cut on a long line following short lines", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-og-"));
	try {
		const mixed = "line1\nline2\nline3\nline4\nline5\nline6\n" + "z".repeat(8000) + "\nline8\n";
		const res = guardToolResult({
			toolName: "read",
			input: { path: "mixed.txt", offset: 1 },
			content: [{ type: "text", text: mixed }],
			cwd: dir,
			limit: 3000,
		});
		assert.ok(res);
		const out = res.content[0].text;
		assert.match(out, /showing lines 1-7.*line 7 was cut mid-line/);
		assert.ok(out.includes("offset=8"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("guardToolResult spills bash and web_search outputs to logsDir and preserves error context", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-og-"));
	try {
		const payload =
			"start line\n" +
			"noise\n".repeat(400) +
			"AssertionError: expected 42 got 41\n" +
			"more noise\n".repeat(400) +
			"Command exited with code 1";
		const res = guardToolResult({
			toolName: "bash",
			toolCallId: "call1234",
			content: [{ type: "text", text: payload }],
			isError: true,
			cwd: dir,
			limit: 3000,
		});
		assert.ok(res);
		const out = res.content[0].text;
		assert.ok(out.length <= 3200);
		assert.ok(out.includes("AssertionError: expected 42 got 41"));
		assert.ok(out.includes("Command exited with code 1"));
		const m = /Full output saved at ([^\s]+)/.exec(out);
		assert.ok(m);
		const saved = join(dir, m[1]);
		assert.ok(existsSync(saved));
		assert.equal(readFileSync(saved, "utf8"), payload);

		// Also guards web_search outputs
		const wsOut = "result line\n".repeat(500);
		const wsRes = guardToolResult({
			toolName: "web_search",
			toolCallId: "ws1",
			content: [{ type: "text", text: wsOut }],
			isError: false,
			cwd: dir,
			limit: 2500,
		});
		assert.ok(wsRes);
		assert.ok(wsRes.content[0].text.includes("[web_search output:"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
