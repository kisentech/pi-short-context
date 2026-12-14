import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { convertTail, generateHandoff, streamChat } from "../src/compactor.ts";
import { END_HANDOFF_MARKER, HANDOFF_SECTIONS } from "../src/handoff.ts";
import { archiveBranchEntries, sessionPaths } from "../src/history.ts";

function makeValidHandoffText(): string {
	return `${HANDOFF_SECTIONS.map((s) => `## ${s}\n- item for ${s}`).join("\n\n")}\n${END_HANDOFF_MARKER}`;
}

function makeSseResponse(chunks: string[], status = 200): Response {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const c of chunks) controller.enqueue(encoder.encode(c));
			controller.close();
		},
	});
	return new Response(stream, { status, headers: { "Content-Type": "text/event-stream" } });
}

test("convertTail respects imageInput flag for both user and toolResult messages", () => {
	const entries = [
		{
			type: "message",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Look at this" },
					{ type: "image", mimeType: "image/png", data: "AAAA" },
				],
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "t1",
				content: [{ type: "image", mimeType: "image/png", data: "BBBB" }],
			},
		},
	];

	const noImg = convertTail(entries, false);
	assert.ok(noImg);
	assert.equal(noImg.length, 2); // no extra attached-image user message
	assert.deepEqual(noImg[0].content, [
		{ type: "text", text: "Look at this" },
		{ type: "text", text: "[image omitted]" },
	]);

	const withImg = convertTail(entries, true);
	assert.ok(withImg);
	assert.equal(withImg.length, 3); // user + tool + attached image user message
	assert.equal(withImg[0].content[1].type, "image_url");
	assert.equal(withImg[2].role, "user");
});

test("convertTail returns undefined on aborted/error assistant messages or unknown entries", () => {
	assert.equal(
		convertTail([{ type: "message", message: { role: "assistant", stopReason: "aborted", content: [] } }], true),
		undefined,
	);
	assert.equal(convertTail([{ type: "compaction" }], true), undefined);
	assert.deepEqual(convertTail([{ type: "label" }], true), []);
});

test("streamChat parses SSE content, reasoning, timings, and usage across chunk boundaries", async () => {
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		makeSseResponse([
			'data: {"choices":[{"delta":{"reasoning_content":"plan"}}]}\n',
			'data: {"choices":[{"delta":{"content":"## Objec',
			'tive\\n- done"},"finish_reason":"stop"}],"timings":{"cache_n":100,"prompt_n":20,"predicted_n":12},"usage":{"prompt_tokens":120,"completion_tokens":12,"total_tokens":132}}\n',
			"data: [DONE]\n",
		])) as typeof fetch;
	try {
		const res = await streamChat("http://127.0.0.1:8080/v1/chat/completions", {}, { model: "m" });
		assert.equal(res.reasoning, "plan");
		assert.equal(res.content, "## Objective\n- done");
		assert.equal(res.finish, "stop");
		assert.equal(res.timings.cache_n, 100);
		assert.equal(res.usage.total_tokens, 132);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("streamChat ignores malformed SSE data lines instead of aborting the stream", async () => {
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		makeSseResponse([
			"data: {not-valid-json\n",
			'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n',
			"data: [DONE]\n",
		])) as typeof fetch;
	try {
		const res = await streamChat("http://127.0.0.1:8080/v1/chat/completions", {}, { model: "m" });
		assert.equal(res.content, "ok");
		assert.equal(res.finish, "stop");
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("generateHandoff preserves chat_template_kwargs keys and omits them for strict OpenAI endpoints", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-comp-"));
	const origFetch = globalThis.fetch;
	const sentBodies: Record<string, unknown>[] = [];
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		sentBodies.push(JSON.parse(String(init?.body ?? "{}")));
		const sse = `data: ${JSON.stringify({
			choices: [{ delta: { content: makeValidHandoffText() }, finish_reason: "stop" }],
			usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
		})}\ndata: [DONE]\n`;
		return makeSseResponse([sse]);
	}) as typeof fetch;

	try {
		const p = sessionPaths(dir, "s1");
		const entries = [
			{ id: "e1", type: "message", timestamp: "2026-12-05T00:00:00Z", message: { role: "user", content: "Ship v2" } },
		];
		archiveBranchEntries(p, entries);

		// 1. When lastRequest carries chat_template_kwargs (e.g. Qwen preserve_thinking), preserve sibling keys
		const r1 = await generateHandoff({
			paths: p,
			cwd: dir,
			model: { id: "qwen", api: "openai-completions", baseUrl: "http://127.0.0.1:8080/v1" },
			auth: { ok: true, apiKey: "k" },
			branchEntries: entries,
			lastRequest: {
				sessionId: "s1",
				leafId: "e1",
				modelId: "qwen",
				payload: {
					model: "qwen",
					messages: [{ role: "user", content: "Ship v2" }],
					chat_template_kwargs: { enable_thinking: true, preserve_thinking: true },
				},
			},
			reason: "threshold",
			modeRequested: "conversation",
			maxTokens: 1500,
			thinking: false,
			archivePromptTokens: 2000,
			taskInjectTokens: 2000,
		});
		assert.equal(r1.ok, true);
		assert.equal(r1.mode, "conversation");
		assert.deepEqual(sentBodies[0].chat_template_kwargs, { enable_thinking: false, preserve_thinking: true });
		assert.ok(readFileSync(p.handoff, "utf8").includes("## Objective"));

		// 2. When lastRequest has no chat_template_kwargs (e.g. api.openai.com), do not inject it
		const r2 = await generateHandoff({
			paths: p,
			cwd: dir,
			model: { id: "gpt-4o", api: "openai-completions", baseUrl: "https://api.openai.com/v1" },
			auth: { ok: true, apiKey: "k" },
			branchEntries: entries,
			lastRequest: {
				sessionId: "s1",
				leafId: "e1",
				modelId: "gpt-4o",
				payload: { model: "gpt-4o", messages: [{ role: "user", content: "Ship v2" }] },
			},
			reason: "threshold",
			modeRequested: "conversation",
			maxTokens: 1500,
			thinking: false,
			archivePromptTokens: 2000,
			taskInjectTokens: 2000,
		});
		assert.equal(r2.ok, true);
		assert.equal("chat_template_kwargs" in sentBodies[1], false);
	} finally {
		globalThis.fetch = origFetch;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("generateHandoff falls back from conversation to serialized on HTTP error (e.g. Stage 3 overflow)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-sc-comp-fb-"));
	const origFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (async () => {
		calls++;
		if (calls === 1) {
			return new Response("context length exceeded", { status: 400 });
		}
		const sse = `data: ${JSON.stringify({
			choices: [{ delta: { content: makeValidHandoffText() }, finish_reason: "stop" }],
			usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
		})}\ndata: [DONE]\n`;
		return makeSseResponse([sse]);
	}) as typeof fetch;

	try {
		const p = sessionPaths(dir, "s2");
		const entries = [
			{ id: "e1", type: "message", timestamp: "2026-12-05T00:00:00Z", message: { role: "user", content: "Fix loop" } },
		];
		archiveBranchEntries(p, entries);

		const res = await generateHandoff({
			paths: p,
			cwd: dir,
			model: { id: "qwen", api: "openai-completions", baseUrl: "http://127.0.0.1:8080/v1" },
			auth: { ok: true, apiKey: "k" },
			branchEntries: entries,
			lastRequest: {
				sessionId: "s2",
				leafId: "e1",
				modelId: "qwen",
				payload: { model: "qwen", messages: [{ role: "user", content: "Fix loop" }] },
			},
			serializedTranscript: "user: Fix loop",
			reason: "loop-recovery",
			modeRequested: "conversation",
			maxTokens: 1500,
			thinking: false,
			archivePromptTokens: 2000,
			taskInjectTokens: 2000,
		});
		assert.equal(calls, 2);
		assert.equal(res.ok, true);
		assert.equal(res.mode, "serialized");
		assert.match(String(res.telemetry.conversationRetryReason), /HTTP 400/);
	} finally {
		globalThis.fetch = origFetch;
		rmSync(dir, { recursive: true, force: true });
	}
});
