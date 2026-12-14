import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piShortContext from "../index.ts";
import { END_HANDOFF_MARKER, HANDOFF_SECTIONS } from "../src/handoff.ts";

function makeValidHandoffText(): string {
	return `${HANDOFF_SECTIONS.map((s) => `## ${s}\n- item for ${s}`).join("\n\n")}\n${END_HANDOFF_MARKER}`;
}

function makeSseResponse(text: string): Response {
	const encoder = new TextEncoder();
	const sse = `data: ${JSON.stringify({
		choices: [{ delta: { content: text }, finish_reason: "stop" }],
		usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
	})}\ndata: [DONE]\n`;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(sse));
			controller.close();
		},
	});
	return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

interface FakePiHarness {
	pi: ExtensionAPI;
	flags: Map<string, unknown>;
	emit: (event: string, payload: unknown, ctx: unknown) => Promise<unknown>;
}

function createFakePi(flagOverrides: Record<string, unknown> = {}): FakePiHarness {
	const flags = new Map<string, unknown>();
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const pi = {
		registerFlag(name: string, opts: { default?: unknown }) {
			flags.set(name, name in flagOverrides ? flagOverrides[name] : opts.default);
		},
		getFlag(name: string) {
			return flags.get(name);
		},
		registerTool() {},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	} as unknown as ExtensionAPI;

	piShortContext(pi);

	return {
		pi,
		flags,
		async emit(event: string, payload: unknown, ctx: unknown) {
			const list = handlers.get(event) ?? [];
			let last: unknown;
			for (const fn of list) {
				last = await fn(payload, ctx);
			}
			return last;
		},
	};
}

function createFakeCtx(cwd: string, opts: { sessionId?: string; api?: string; entries?: unknown[] } = {}) {
	const sessionId = opts.sessionId ?? "sess-1";
	const entries = opts.entries ?? [
		{ id: "e1", type: "message", timestamp: "2026-12-05T00:00:00Z", message: { role: "user", content: "Do task" } },
	];
	return {
		cwd,
		hasUI: false,
		ui: { notify() {} },
		model: { id: "test-model", api: opts.api ?? "openai-completions", baseUrl: "http://127.0.0.1:8080/v1" },
		modelRegistry: {
			async getApiKeyAndHeaders() {
				return { ok: true, apiKey: "k" };
			},
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getLeafId: () => "e1",
			getBranch: () => entries,
		},
		signal: undefined,
	};
}

test("index.ts skips nested tool calls (parentToolCallId) in both tool_call and tool_result", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-idx-nested-"));
	try {
		const h = createFakePi();
		const ctx = createFakeCtx(dir);

		// Repeated nested tool calls must never be blocked
		for (let i = 0; i < 6; i++) {
			const res = await h.emit("tool_call", { toolName: "bash", input: { command: "ls" }, parentToolCallId: "parent-1" }, ctx);
			assert.equal(res, undefined);
		}

		// Oversized nested tool_result must pass through untouched
		const tr = await h.emit(
			"tool_result",
			{
				toolName: "read",
				toolCallId: "child-1",
				parentToolCallId: "parent-1",
				input: { path: "big.txt", offset: 1 },
				content: [{ type: "text", text: "x".repeat(20000) }],
			},
			ctx,
		);
		assert.equal(tr, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("index.ts gates Stage 2 before_provider_request overrides to openai-completions", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-idx-api-"));
	try {
		const h = createFakePi();
		const anthropicCtx = createFakeCtx(dir, { api: "anthropic-messages" });
		const cmd = { toolName: "bash", input: { command: "pytest" } };

		// Trigger Stage 2 (2 allowed + 3 blocked)
		for (let i = 0; i < 5; i++) {
			await h.emit("tool_call", cmd, anthropicCtx);
		}

		// Non-OpenAI provider must NOT receive tool_choice / presence_penalty
		const overridden = await h.emit("before_provider_request", { payload: { model: "claude", messages: [] } }, anthropicCtx);
		assert.equal(overridden, undefined);

		// And turn_end must not emit reflect_continue since Stage 2 override was discarded
		const te = await h.emit("turn_end", { outcome: "completed", entries: [] }, anthropicCtx);
		assert.equal(te, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("index.ts does not burn Stage 3 slot on non-completed turn_end and runs Stage 3 compaction on completed turn", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-idx-s3-"));
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async () => makeSseResponse(makeValidHandoffText())) as typeof fetch;
	try {
		const h = createFakePi();
		const ctx = createFakeCtx(dir);
		const cmd = { toolName: "bash", input: { command: "pytest" } };

		// 2 allowed + 4 blocked -> arms Stage 3
		for (let i = 0; i < 6; i++) {
			await h.emit("tool_call", cmd, ctx);
		}

		// Aborted turn must NOT consume pendingStage3
		const abortedTurn = await h.emit("turn_end", { outcome: "aborted", entries: [] }, ctx);
		assert.equal(abortedTurn, undefined);

		// Subsequent completed turn executes Stage 3 clean-reset compaction
		const completedTurn = (await h.emit("turn_end", { outcome: "completed", entries: [] }, ctx)) as {
			entries: Array<{ type: string; firstKeptEntryId?: null }>;
			continue?: boolean;
		};
		assert.ok(completedTurn);
		assert.equal(completedTurn.continue, true);
		const compactEntry = completedTurn.entries.find((e) => e.type === "compaction");
		assert.ok(compactEntry);
		assert.equal(compactEntry.firstKeptEntryId, null);
	} finally {
		globalThis.fetch = origFetch;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("index.ts handles keep=none, fallback=cancel, and resets pendingAfter on session_start", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-idx-compact-"));
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async () => makeSseResponse(makeValidHandoffText())) as typeof fetch;
	try {
		const h = createFakePi({ "sc-keep": "none" });
		const ctx = createFakeCtx(dir, { sessionId: "sess-a" });
		const entries = ctx.sessionManager.getBranch();
		const compactEvent = {
			preparation: {
				firstKeptEntryId: "e1",
				tokensBefore: 10000,
				messagesToSummarize: [(entries[0] as { message: unknown }).message],
				turnPrefixMessages: [],
				settings: { keepRecentTokens: 3500 },
			},
			branchEntries: entries,
			reason: "threshold",
			signal: undefined,
			customInstructions: undefined,
		};

		const res = (await h.emit("session_before_compact", compactEvent, ctx)) as {
			compaction?: { firstKeptEntryId: unknown; summary: string };
		};
		assert.ok(res?.compaction);
		assert.equal(res.compaction.firstKeptEntryId, undefined);
		assert.ok(existsSync(join(dir, ".pi", "context", ".gitignore")));

		// Verify keep=pi preserves Pi's firstKeptEntryId verbatim
		const hKeepPi = createFakePi({ "sc-keep": "pi" });
		const keepPiRes = (await hKeepPi.emit("session_before_compact", compactEvent, ctx)) as {
			compaction?: { firstKeptEntryId: unknown; summary: string };
		};
		assert.ok(keepPiRes?.compaction);
		assert.equal(keepPiRes.compaction.firstKeptEntryId, "e1");

		// Reset session before any assistant message_end arrives
		await h.emit("session_start", {}, ctx);
		await h.emit(
			"message_end",
			{ message: { role: "assistant", usage: { input: 500, cacheRead: 0 } } },
			createFakeCtx(dir, { sessionId: "sess-b" }),
		);
		const logPath = join(dir, ".pi", "context", "compaction-log.jsonl");
		assert.ok(existsSync(logPath));
		const lines = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.equal(lines.some((l) => l.event === "after"), false);

		// Test sc-fallback=cancel on non-OpenAI model
		const hCancel = createFakePi({ "sc-fallback": "cancel" });
		const cancelRes = (await hCancel.emit(
			"session_before_compact",
			compactEvent,
			createFakeCtx(dir, { sessionId: "sess-c", api: "anthropic-messages" }),
		)) as { cancel?: boolean };
		assert.deepEqual(cancelRes, { cancel: true });
	} finally {
		globalThis.fetch = origFetch;
		rmSync(dir, { recursive: true, force: true });
	}
});
