/**
 * pi-short-context: Short-context coding-agent plugin for Pi.
 *
 * Combines short-context compaction, persistent history recall, tool output bounds,
 * and a 3-stage Loop Guard for local coding models:
 *
 *   1. eocc-compactor  - Concise 7-section handoffs, prompt-cache reuse, adaptive tail retention (keep=auto; clean reset on oversized tail or loop recovery).
 *   2. history-archive - Append-only verbatim task/steering + full searchable turn history (`recall_history`).
 *   3. output-guard    - Bounds read/bash/web_search outputs to ~8K chars, spills full text to `.pi/context/logs/`.
 *   4. loop-guard      - 3-stage escalation: block -> text-only reflection -> clean-reset compaction.
 *   5. web-search      - Optional pluggable web_search tool (enabled via PI_WEB_SEARCH_URL / --sc-web-search-url).
 *
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Type } from "typebox";
import {
	convertToLlm,
	estimateTokens as estimateMessageTokens,
	serializeConversation,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { type CapturedRequest, generateHandoff } from "./src/compactor.ts";
import { DEFAULT_MAX_TOKENS } from "./src/handoff.ts";
import { archiveBranchEntries, chmodPrivate, ensureStateRoot, PRIVATE_FILE_MODE, searchHistory, sessionPaths } from "./src/history.ts";
import { LoopGuard } from "./src/loop-guard.ts";
import { DEFAULT_OUTPUT_LIMIT, guardToolResult } from "./src/output-guard.ts";
import { runWebSearch } from "./src/web-search.ts";

export default function piShortContext(pi: ExtensionAPI) {
	// Compaction flags
	pi.registerFlag("sc-mode", { description: "Handoff request mode: conversation (cache-hit) or serialized", type: "string", default: "conversation" });
	pi.registerFlag("sc-max-tokens", { description: "Hard output cap for handoff generation, in tokens", type: "string", default: String(DEFAULT_MAX_TOKENS) });
	pi.registerFlag("sc-thinking", { description: "Enable model thinking during handoff generation", type: "boolean", default: false });
	pi.registerFlag("sc-fallback", { description: "On handoff failure: builtin (Pi summarizer) or cancel", type: "string", default: "builtin" });
	pi.registerFlag("sc-keep", { description: "Kept tail policy: auto (default: keep Pi tail unless oversized), pi, or none (clean reset)", type: "string", default: "auto" });
	pi.registerFlag("sc-task-inject-tokens", { description: "Verbatim task re-injection cap after compaction, in tokens", type: "string", default: "2000" });
	pi.registerFlag("sc-archive-prompt-tokens", { description: "Budget for archived user wording in the handoff prompt", type: "string", default: "4000" });
	pi.registerFlag("sc-off", { description: "Keep archives/guards active but delegate compaction summary to Pi built-in", type: "boolean", default: false });

	// Output guard, loop guard, and optional web search flags
	pi.registerFlag("sc-output-limit", { description: "Max characters of tool output returned to the model", type: "string", default: String(DEFAULT_OUTPUT_LIMIT) });
	pi.registerFlag("sc-loop-guard-off", { description: "Disable the 3-stage loop guard", type: "boolean", default: false });
	pi.registerFlag("sc-no-recall-tool", { description: "Disable registering the recall_history tool (for A/B ablation)", type: "boolean", default: false });
	pi.registerFlag("sc-web-search-url", { description: "Local/remote WebSearch gateway URL (or env PI_WEB_SEARCH_URL)", type: "string", default: "" });

	const loopGuard = new LoopGuard();
	let lastRequest: CapturedRequest | undefined;
	let pendingAfter: { session: string; ts: string } | undefined;

	const flagNum = (name: string, fallback: number, min = 1) => {
		const v = Number(pi.getFlag(name));
		return Number.isFinite(v) && v >= min ? v : fallback;
	};

	const getPaths = (ctx: ExtensionContext) => sessionPaths(ctx.cwd, ctx.sessionManager.getSessionId());
	const historyToolResultCap = () => flagNum("sc-output-limit", DEFAULT_OUTPUT_LIMIT, 2000) + 1000;

	const appendJsonl = (filePath: string, stateRoot: string, record: Record<string, unknown>) => {
		try {
			ensureStateRoot(stateRoot);
			appendFileSync(filePath, `${JSON.stringify(record)}\n`, { mode: PRIVATE_FILE_MODE });
			chmodPrivate(filePath);
		} catch {
			/* telemetry must never break the agent */
		}
	};

	const notify = (ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info") => {
		try {
			if (ctx.hasUI) ctx.ui.notify(text, level);
		} catch {
			/* headless */
		}
	};

	const saveRejected = (p: ReturnType<typeof sessionPaths>, cwd: string, ts: string, why: string, text: string): string | undefined => {
		if (!text?.trim()) return undefined;
		try {
			ensureStateRoot(p.stateRoot);
			mkdirSync(p.handoffsDir, { recursive: true });
			const name = `rejected-${ts.replace(/[:.]/g, "-")}.md`;
			const full = join(p.handoffsDir, name);
			writeFileSync(full, `<!-- rejected: ${why} -->\n${text}\n`, { mode: PRIVATE_FILE_MODE });
			chmodPrivate(full);
			return relative(cwd, full);
		} catch {
			return undefined;
		}
	};

	// --- Tool 1: recall_history (searchable session turn archive) ---
	const disableRecallTool =
		process.env.PI_SC_NO_RECALL_TOOL === "1" || process.argv.includes("--sc-no-recall-tool");
	if (!disableRecallTool) {
		pi.registerTool({
			name: "recall_history",
			label: "Recall History",
			description:
				"Search or inspect earlier turns of this session (including turns before compaction). " +
				"Use a regex/keyword query or a sequence range (from_seq/to_seq) to retrieve prior observations, errors, or user instructions without keeping the full history in context.",
			parameters: Type.Object({
				query: Type.Optional(Type.String({ description: "Case-insensitive regex or keyword to filter history entries" })),
				from_seq: Type.Optional(Type.Integer({ minimum: 1, description: "Start sequence number (1-based inclusive)" })),
				to_seq: Type.Optional(Type.Integer({ minimum: 1, description: "End sequence number (1-based inclusive)" })),
				role: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("toolResult")])),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const p = getPaths(ctx);
				try {
					archiveBranchEntries(p, ctx.sessionManager.getBranch(), historyToolResultCap());
				} catch {
					/* best effort sync before reading */
				}
				const text = searchHistory(p.historyJsonl, {
					query: params.query,
					fromSeq: params.from_seq,
					toSeq: params.to_seq,
					role: params.role,
					maxChars: 6000,
				});
				return { content: [{ type: "text", text }], details: { historyPath: p.relHistory } };
			},
		});
	}

	// --- Tool 2: optional web_search (registered only when configured, zero overhead otherwise) ---
	const hasWebSearchConfigured =
		Boolean(process.env.PI_WEB_SEARCH_URL) || process.argv.some((a) => a === "--sc-web-search-url" || a.startsWith("--sc-web-search-url="));
	if (hasWebSearchConfigured) {
		pi.registerTool({
			name: "web_search",
			label: "Web Search",
			description: "Search the web via the configured local/remote search gateway and return concise results.",
			parameters: Type.Object({
				query: Type.String({ description: "Search query" }),
				max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Max results (default 5)" })),
			}),
			async execute(_toolCallId, params, signal) {
				const url = String(pi.getFlag("sc-web-search-url") || process.env.PI_WEB_SEARCH_URL || "").trim();
				if (!url) {
					return {
						content: [{ type: "text", text: "web_search is not configured (set PI_WEB_SEARCH_URL or --sc-web-search-url)." }],
						details: { query: params.query },
					};
				}
				const text = await runWebSearch(
					{ url, apiKey: process.env.PI_WEB_SEARCH_KEY },
					String(params.query ?? ""),
					Number(params.max_results ?? 5),
					signal,
				);
				return { content: [{ type: "text", text }], details: { query: params.query } };
			},
		});
	}

	// --- Lifecycle hooks ---
	pi.on("session_start", () => {
		loopGuard.resetAll();
		lastRequest = undefined;
		pendingAfter = undefined;
	});

	pi.on("session_compact", () => {
		loopGuard.onStateChange();
		lastRequest = undefined;
	});

	pi.on("before_provider_request", (event, ctx) => {
		// Capture clean payload before any one-shot loop-guard mutation.
		try {
			lastRequest = {
				sessionId: ctx.sessionManager.getSessionId(),
				payload: structuredClone(event.payload),
				leafId: ctx.sessionManager.getLeafId(),
				modelId: ctx.model?.id,
			};
		} catch {
			lastRequest = undefined;
		}

		if (pi.getFlag("sc-loop-guard-off")) return undefined;
		if (ctx.model?.api !== "openai-completions") {
			loopGuard.discardReflectOverrides();
			return undefined;
		}
		const overrides = loopGuard.consumeReflectOverrides();
		if (!overrides) return undefined;
		const payloadObj =
			event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>) : {};
		return { ...payloadObj, ...overrides };
	});

	pi.on("tool_call", (event, ctx) => {
		if (event.parentToolCallId) return undefined;
		if (pi.getFlag("sc-loop-guard-off")) return undefined;
		const decision = loopGuard.evaluateToolCall(String(event.toolName ?? ""), event.input as Record<string, unknown> | undefined);
		if (!decision.block) return undefined;
		const p = getPaths(ctx);
		appendJsonl(p.loopLog, p.stateRoot, {
			ts: new Date().toISOString(),
			session: p.id,
			stage: decision.stage,
			tool: event.toolName,
			consecutiveBlocks: decision.consecutiveBlocks,
			preview: decision.preview,
		});
		return { block: true, reason: decision.reason };
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.parentToolCallId) return undefined;
		const limit = flagNum("sc-output-limit", DEFAULT_OUTPUT_LIMIT, 2000);
		const p = getPaths(ctx);
		return guardToolResult({
			toolName: String(event.toolName ?? ""),
			toolCallId: event.toolCallId,
			input: event.input as Record<string, unknown> | undefined,
			content: event.content,
			isError: event.isError,
			details: (event.details && typeof event.details === "object" ? event.details : undefined) as Record<string, unknown> | undefined,
			cwd: ctx.cwd,
			limit,
			logsDir: p.logsDir,
			stateRoot: p.stateRoot,
		});
	});

	pi.on("message_end", (event, ctx) => {
		const m = event.message;
		if (!pendingAfter || m?.role !== "assistant" || !("usage" in m) || !m.usage) return;
		const p = getPaths(ctx);
		appendJsonl(p.compactionLog, p.stateRoot, {
			event: "after",
			ts: new Date().toISOString(),
			session: pendingAfter.session,
			compactionTs: pendingAfter.ts,
			tokensAfter: (m.usage.input ?? 0) + (m.usage.cacheRead ?? 0),
			promptUncached: m.usage.input,
			promptCached: m.usage.cacheRead,
			durationMs: "durationMs" in m ? m.durationMs : undefined,
		});
		pendingAfter = undefined;
	});

	pi.on("turn_end", async (event, ctx) => {
		const p = getPaths(ctx);
		try {
			archiveBranchEntries(p, ctx.sessionManager.getBranch(), historyToolResultCap());
		} catch (err) {
			notify(ctx, `pi-short-context: archiving failed: ${err}`, "warning");
		}

		if (pi.getFlag("sc-loop-guard-off")) return undefined;
		if (event.outcome !== "completed") return undefined;
		const action = loopGuard.consumeTurnEndAction();
		if (action.type === "none") return undefined;

		if (action.type === "halt") {
			notify(ctx, action.message, "error");
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: "loop-guard-halt",
						content: action.message,
						display: true,
					},
				],
			};
		}

		if (action.type === "reflect_continue") {
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: "loop-guard-continue",
						content: action.message,
						display: false,
					},
				],
				continue: true,
			};
		}

		// Stage 3: clean-reset compaction directly in turn_end to physically clear the loop attractor.
		const t0 = Date.now();
		const ts = new Date(t0).toISOString();
		try {
			const model = ctx.model;
			const auth = model ? await ctx.modelRegistry.getApiKeyAndHeaders(model) : undefined;
			const branchEntries = ctx.sessionManager.getBranch();
			const msgs = branchEntries
				.filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message")
				.map((e) => e.message);
			const res = await generateHandoff({
				paths: p,
				cwd: ctx.cwd,
				model,
				auth,
				branchEntries,
				lastRequest,
				serializedTranscript: serializeConversation(convertToLlm(msgs)),
				reason: "loop-recovery",
				customInstructions:
					`The agent got stuck repeating this blocked ${action.tool} call:\n${action.preview}\n` +
					`Record this exact command and why it failed under "## Dead ends", and specify a concrete different next action under "## Remaining plan".`,
				modeRequested: String(pi.getFlag("sc-mode") ?? "conversation") === "serialized" ? "serialized" : "conversation",
				maxTokens: flagNum("sc-max-tokens", DEFAULT_MAX_TOKENS),
				thinking: Boolean(pi.getFlag("sc-thinking")),
				archivePromptTokens: flagNum("sc-archive-prompt-tokens", 4000),
				taskInjectTokens: flagNum("sc-task-inject-tokens", 2000),
				signal: ctx.signal,
			});
			if (res.ok && res.summary) {
				appendJsonl(p.compactionLog, p.stateRoot, {
					event: "compaction",
					ts,
					session: p.id,
					...res.telemetry,
					keep: "none",
					status: "ok",
					elapsedMs: Date.now() - t0,
					handoffPath: p.relHandoff,
					handoffNumber: res.handoffNumber,
				});
				pendingAfter = { session: p.id, ts };
				lastRequest = undefined;
				notify(ctx, `Loop guard Stage 3: clean-reset handoff written (${res.handoffTokens} tok).`, "warning");
				return {
					entries: [
						...event.entries,
						{
							type: "compaction",
							summary: res.summary,
							firstKeptEntryId: null,
							details: {
								handoff: p.relHandoff,
								task: p.relTask,
								userInstructions: p.relInstr,
								history: p.relHistory,
								mode: res.mode,
								handoffTokens: res.handoffTokens,
								reason: "loop-recovery",
							},
							usage: res.usage,
						},
						{
							type: "custom_message",
							customType: "loop-guard-reset",
							content: "Context reset to break a repeated tool loop. Follow ## Remaining plan using a different approach; do not repeat anything listed under ## Dead ends.",
							display: false,
						},
					],
					continue: true,
				};
			}
			const aborted = ctx.signal?.aborted === true;
			const rejectedPath = saveRejected(p, ctx.cwd, ts, res.error ?? "unknown", res.rejectedText ?? "");
			appendJsonl(p.compactionLog, p.stateRoot, {
				event: "compaction",
				ts,
				session: p.id,
				...res.telemetry,
				rejectedPath,
				status: aborted ? "aborted" : "loop-recovery-failed",
				error: res.error,
				elapsedMs: Date.now() - t0,
			});
			if (aborted) return undefined;
		} catch (err) {
			const aborted = ctx.signal?.aborted === true;
			appendJsonl(p.compactionLog, p.stateRoot, {
				event: "compaction",
				ts,
				session: p.id,
				reason: "loop-recovery",
				status: aborted ? "aborted" : "loop-recovery-failed",
				error: err instanceof Error ? err.message : String(err),
				elapsedMs: Date.now() - t0,
			});
			if (aborted) return undefined;
		}
		// Fallback if Stage-3 compaction itself fails: push a firm steering message and continue.
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: "loop-guard-fallback",
					content: `Stop repeating ${action.tool} (${action.preview.slice(0, 120)}). Read a different file/line range or directly edit the code to test a new hypothesis.`,
					display: false,
				},
			],
			continue: true,
		};
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const t0 = Date.now();
		const ts = new Date(t0).toISOString();
		const { preparation, branchEntries, reason, signal, customInstructions } = event;
		const p = getPaths(ctx);

		const maxTokens = flagNum("sc-max-tokens", DEFAULT_MAX_TOKENS);
		const thinking = Boolean(pi.getFlag("sc-thinking"));
		const fallback = String(pi.getFlag("sc-fallback") ?? "builtin") === "cancel" ? "cancel" : "builtin";
		const modeRequested = String(pi.getFlag("sc-mode") ?? "conversation") === "serialized" ? "serialized" : "conversation";
		const keepFlag = String(pi.getFlag("sc-keep") ?? "auto");

		const rec: Record<string, unknown> = {
			event: "compaction",
			ts,
			session: p.id,
			reason,
			modeRequested,
			thinking,
			maxTokens,
			tokensBefore: preparation.tokensBefore,
			firstKeptEntryId: preparation.firstKeptEntryId,
		};

		try {
			const counts = archiveBranchEntries(p, branchEntries, historyToolResultCap());
			rec.archivedUserMessages = counts.userMessages;
			rec.archivedTotalEntries = counts.totalArchived;
		} catch (err) {
			rec.archiveError = String(err);
			notify(ctx, `pi-short-context: archiving failed (${err}); continuing`, "warning");
		}

		const cutIdx = branchEntries.findIndex((e) => e.id === preparation.firstKeptEntryId);
		const keptMessages =
			cutIdx < 0
				? []
				: branchEntries
						.slice(cutIdx)
						.filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message")
						.map((e) => e.message);
		const keptTokens = keptMessages.reduce((s, m) => s + estimateMessageTokens(m), 0);
		const keepLimit = 2 * (preparation.settings?.keepRecentTokens ?? 3500);
		const keepNone = keepFlag === "none" || (keepFlag === "auto" && keptTokens > keepLimit);
		rec.keptTokensEstimate = keptTokens;
		rec.keep = keepNone ? "none" : "pi";

		if (pi.getFlag("sc-off")) {
			appendJsonl(p.compactionLog, p.stateRoot, { ...rec, status: "off", elapsedMs: Date.now() - t0 });
			pendingAfter = { session: p.id, ts };
			return undefined;
		}

		const fail = (why: string, extra: Record<string, unknown> = {}, rejectedText = "") => {
			const aborted = signal?.aborted === true;
			const rejectedPath = saveRejected(p, ctx.cwd, ts, why, rejectedText);
			appendJsonl(p.compactionLog, p.stateRoot, {
				...rec,
				...extra,
				rejectedPath,
				status: aborted ? "aborted" : fallback === "cancel" ? "cancelled" : "fallback-builtin",
				error: why,
				elapsedMs: Date.now() - t0,
			});
			if (aborted) return undefined;
			if (fallback === "cancel") {
				notify(ctx, `Handoff compaction failed (${why}); cancelled.`, "error");
				return { cancel: true };
			}
			notify(ctx, `Handoff compaction failed (${why}); falling back to Pi built-in summary.`, "warning");
			pendingAfter = { session: p.id, ts };
			return undefined;
		};

		try {
			const model = ctx.model;
			const auth = model ? await ctx.modelRegistry.getApiKeyAndHeaders(model) : undefined;
			const msgs = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages, ...(keepNone ? keptMessages : [])];
			notify(ctx, `Writing handoff (${modeRequested})…`);

			const res = await generateHandoff({
				paths: p,
				cwd: ctx.cwd,
				model,
				auth,
				branchEntries,
				lastRequest,
				serializedTranscript: serializeConversation(convertToLlm(msgs)),
				previousSummary: preparation.previousSummary,
				reason,
				customInstructions,
				modeRequested,
				maxTokens,
				thinking,
				archivePromptTokens: flagNum("sc-archive-prompt-tokens", 4000),
				taskInjectTokens: flagNum("sc-task-inject-tokens", 2000),
				signal,
			});

			if (!res.ok || !res.summary) {
				return fail(res.error ?? "handoff failed", res.telemetry, res.rejectedText ?? "");
			}

			const elapsedMs = Date.now() - t0;
			appendJsonl(p.compactionLog, p.stateRoot, {
				...rec,
				...res.telemetry,
				status: "ok",
				elapsedMs,
				handoffPath: p.relHandoff,
				handoffNumber: res.handoffNumber,
			});
			notify(
				ctx,
				`Handoff #${res.handoffNumber}: ${res.handoffTokens} tok in ${(elapsedMs / 1000).toFixed(1)}s (${res.mode}, keep=${rec.keep}).`,
			);
			pendingAfter = { session: p.id, ts };
			loopGuard.onStateChange();

			return {
				compaction: {
					summary: res.summary,
					// Pi's runtime appendCompaction coerces undefined/null to the compaction entry's own ID (clean reset),
					// even though CompactionResult currently types firstKeptEntryId as string.
					firstKeptEntryId: (keepNone ? undefined : preparation.firstKeptEntryId) as unknown as string,
					tokensBefore: preparation.tokensBefore,
					usage: res.usage,
					details: {
						handoff: p.relHandoff,
						task: p.relTask,
						userInstructions: p.relInstr,
						history: p.relHistory,
						mode: res.mode,
						handoffTokens: res.handoffTokens,
					},
				},
			};
		} catch (err) {
			return fail(err instanceof Error ? err.message : String(err));
		}
	});
}
