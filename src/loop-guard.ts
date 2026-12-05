/**
 * 3-Stage Escalating Loop Guard.
 *
 * Empirically derived from Thinking-OFF local 27B coding runs:
 *   - Stage 1 (block 1-2): return `{ block: true, reason }` to break early loops immediately.
 *   - Stage 2 (block 3): force one text-only reflection turn (`tool_choice: "none"` + temporary
 *     `presence_penalty`) via `before_provider_request`, followed by a `turn_end` continuation.
 *   - Stage 3 (block 4+, or recurrence immediately after Stage 2): trigger a clean-reset EoCC
 *     compaction (`keep = none`) in `turn_end` to physically erase the repetition attractor from
 *     the KV context and record the stuck command under `## Dead ends`.
 */

type Any = any;

export interface LoopGuardOptions {
	/** Number of prior matching calls (without an edit/write) before blocking. Default: 2 (blocks 3rd call). */
	maxPriorMatches?: number;
	/** Sliding window of recent non-mutating calls. Default: 10. */
	windowSize?: number;
	/** Max forced Stage-3 compactions allowed within `stage3CooldownMs`. Default: 2. */
	maxStage3PerWindow?: number;
	/** Cooldown window for Stage-3 rate limit in ms. Default: 10 min. */
	stage3CooldownMs?: number;
	/** Hard cap on consecutive forced `turn_end` continuations before halting. Default: 6. */
	maxConsecutiveContinuations?: number;
}

export interface LoopDecision {
	block: boolean;
	stage: 0 | 1 | 2 | 3;
	consecutiveBlocks: number;
	reason?: string;
	signature?: string;
	preview?: string;
}

/** Deterministic JSON stringification with sorted keys for stable call signatures. */
export function canonicalJson(val: Any): string {
	if (val === null || typeof val !== "object") return JSON.stringify(val);
	if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`;
	const keys = Object.keys(val).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(",")}}`;
}

/** Collapse runs of horizontal whitespace outside single/double quotes. */
function collapseUnquotedWhitespace(s: string): string {
	let out = "";
	let quote: "'" | '"' | null = null;
	let inWs = false;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (quote === null) {
			if (ch === "\\" && i + 1 < s.length) {
				if (inWs) {
					out += " ";
					inWs = false;
				}
				out += ch + s[++i];
				continue;
			}
			if (ch === "'" || ch === '"') {
				if (inWs) {
					out += " ";
					inWs = false;
				}
				quote = ch;
				out += ch;
			} else if (ch === " " || ch === "\t") {
				inWs = true;
			} else {
				if (inWs) {
					out += " ";
					inWs = false;
				}
				out += ch;
			}
		} else {
			out += ch;
			if (quote === '"' && ch === "\\" && i + 1 < s.length) {
				out += s[++i];
			} else if (ch === quote) {
				quote = null;
			}
		}
	}
	return out.trim();
}

/**
 * Normalize a tool call to catch both exact repeats and trivial cosmetic mutations
 * (e.g. changing heredoc delimiter `<<'EOF'` to `<<'PYEOF'` or extra whitespace in bash).
 */
export function normalizeCallSignature(toolName: string, input: Record<string, Any> | undefined): string {
	const inp = input ?? {};
	if (toolName === "bash" && typeof inp.command === "string") {
		const norm = collapseUnquotedWhitespace(
			inp.command
				// Normalize heredoc delimiters (`<<'EOF' ... EOF` / `<<'PYEOF' ... PYEOF`)
				.replace(/<<\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1([\s\S]*?)\n\2(?=\s*(?:$|[;&|]))/g, "<<'__HD__'$3\n__HD__"),
		);
		return `bash:${norm}`;
	}
	return `${toolName}:${canonicalJson(inp)}`;
}

export class LoopGuard {
	private readonly maxPriorMatches: number;
	private readonly windowSize: number;
	private readonly maxStage3PerWindow: number;
	private readonly stage3CooldownMs: number;
	private readonly maxConsecutiveContinuations: number;

	private recent: string[] = [];
	private consecutiveBlocks = 0;
	private consecutiveContinuations = 0;
	private turnsSinceStage2 = Infinity;
	private forceReflectPending = false;
	private awaitingReflectContinue = false;
	private pendingStage3: { tool: string; preview: string } | undefined;
	private stage3Timestamps: number[] = [];

	constructor(opts: LoopGuardOptions = {}) {
		this.maxPriorMatches = opts.maxPriorMatches ?? 2;
		this.windowSize = opts.windowSize ?? 10;
		this.maxStage3PerWindow = opts.maxStage3PerWindow ?? 2;
		this.stage3CooldownMs = opts.stage3CooldownMs ?? 10 * 60 * 1000;
		this.maxConsecutiveContinuations = opts.maxConsecutiveContinuations ?? 6;
	}

	resetAll(): void {
		this.recent = [];
		this.consecutiveBlocks = 0;
		this.consecutiveContinuations = 0;
		this.turnsSinceStage2 = Infinity;
		this.forceReflectPending = false;
		this.awaitingReflectContinue = false;
		this.pendingStage3 = undefined;
	}

	/** Reset recent call history after a mutating file edit/write or compaction. */
	onStateChange(): void {
		this.recent = [];
		this.consecutiveBlocks = 0;
		this.pendingStage3 = undefined;
	}

	/** Evaluate an incoming tool call in `tool_call`. */
	evaluateToolCall(toolName: string, input: Record<string, Any> | undefined, now = Date.now()): LoopDecision {
		if (toolName === "edit" || toolName === "write") {
			this.onStateChange();
			this.consecutiveContinuations = 0;
			return { block: false, stage: 0, consecutiveBlocks: 0 };
		}

		const sig = normalizeCallSignature(toolName, input);
		const priorCount = this.recent.filter((x) => x === sig).length;
		const preview =
			toolName === "bash" && typeof input?.command === "string"
				? input.command.slice(0, 240)
				: JSON.stringify(input ?? {}).slice(0, 240);

		if (priorCount >= this.maxPriorMatches) {
			this.consecutiveBlocks++;
			// Escalate straight to Stage 3 if the model fell back into a loop right after Stage 2 reflection,
			// or after 4+ consecutive blocks.
			const recentStage2Recurrence = this.turnsSinceStage2 <= 3 && this.consecutiveBlocks >= 2;

			if (this.consecutiveBlocks >= 4 || recentStage2Recurrence) {
				if (this.canTriggerStage3(now)) {
					this.pendingStage3 = { tool: toolName, preview };
					return {
						block: true,
						stage: 3,
						consecutiveBlocks: this.consecutiveBlocks,
						signature: sig,
						preview,
						reason:
							`Loop guard (Stage 3): repeated ${toolName} call blocked ${this.consecutiveBlocks}x. ` +
							`Triggering clean-reset compaction to clear the loop and record this dead end.`,
					};
				}
				// Rate-limited: fall back to Stage 2 reflection
				this.forceReflectPending = true;
				return {
					block: true,
					stage: 2,
					consecutiveBlocks: this.consecutiveBlocks,
					signature: sig,
					preview,
					reason:
						`Loop guard (Stage 2): DO NOT call ${toolName} with these arguments again. ` +
						`Tools will be disabled on the next turn so you can diagnose the root cause in plain text.`,
				};
			}

			if (this.consecutiveBlocks === 3) {
				this.forceReflectPending = true;
				return {
					block: true,
					stage: 2,
					consecutiveBlocks: this.consecutiveBlocks,
					signature: sig,
					preview,
					reason:
						`Loop guard (Stage 2): blocked ${this.consecutiveBlocks}x. Tools are disabled on the next turn. ` +
						`Explain in 3 concise bullets what failed, what assumption is wrong, and the exact different file edit or inspection you will do next.`,
				};
			}

			return {
				block: true,
				stage: 1,
				consecutiveBlocks: this.consecutiveBlocks,
				signature: sig,
				preview,
				reason:
					`Loop guard: you already ran this exact ${toolName} call ${priorCount} times with no edit/write in between. ` +
					`Stop repeating it. Analyze the previous output, inspect a different part of the code or spec, and make a concrete edit or run a different command.`,
			};
		}

		// Non-repeating call
		this.consecutiveBlocks = 0;
		this.recent.push(sig);
		if (this.recent.length > this.windowSize) this.recent.shift();
		return { block: false, stage: 0, consecutiveBlocks: 0, signature: sig, preview };
	}

	/** Called in `before_provider_request`: returns payload overrides if Stage 2 reflection is armed. */
	consumeReflectOverrides(): { tool_choice: "none"; presence_penalty: number } | undefined {
		if (!this.forceReflectPending) return undefined;
		this.forceReflectPending = false;
		this.awaitingReflectContinue = true;
		this.turnsSinceStage2 = 0;
		return { tool_choice: "none", presence_penalty: 1.0 };
	}

	/** Clear any armed Stage 2 overrides without arming continuation (e.g. non-OpenAI provider API). */
	discardReflectOverrides(): void {
		this.forceReflectPending = false;
	}

	/** Called in `turn_end` to check whether we must continue after Stage 2, execute Stage 3 compaction, or halt. */
	consumeTurnEndAction(now = Date.now()):
		| { type: "none" }
		| { type: "reflect_continue"; message: string }
		| { type: "stage3_compact"; tool: string; preview: string }
		| { type: "halt"; message: string } {
		if (this.turnsSinceStage2 < Infinity) this.turnsSinceStage2++;

		if (this.pendingStage3) {
			const info = this.pendingStage3;
			this.pendingStage3 = undefined;
			if (this.consecutiveContinuations >= this.maxConsecutiveContinuations) {
				this.awaitingReflectContinue = false;
				this.forceReflectPending = false;
				return {
					type: "halt",
					message:
						`Loop guard halted automatic recovery after ${this.consecutiveContinuations} consecutive forced continuations ` +
						`(last blocked ${info.tool}: ${info.preview.slice(0, 120)}). Stop and report the blocker to the user.`,
				};
			}
			this.consecutiveContinuations++;
			this.stage3Timestamps.push(now);
			this.stage3Timestamps = this.stage3Timestamps.filter((t) => now - t < this.stage3CooldownMs);
			this.onStateChange();
			return { type: "stage3_compact", tool: info.tool, preview: info.preview };
		}

		if (this.awaitingReflectContinue) {
			this.awaitingReflectContinue = false;
			if (this.consecutiveContinuations >= this.maxConsecutiveContinuations) {
				this.forceReflectPending = false;
				return {
					type: "halt",
					message:
						`Loop guard halted automatic recovery after ${this.consecutiveContinuations} consecutive forced continuations. ` +
						`Stop and report the blocker to the user.`,
				};
			}
			this.consecutiveContinuations++;
			return {
				type: "reflect_continue",
				message:
					"Now execute the concrete different approach you just diagnosed. Do NOT repeat the previously blocked command; either edit the source code directly or inspect a different section.",
			};
		}

		return { type: "none" };
	}

	private canTriggerStage3(now: number): boolean {
		const recent = this.stage3Timestamps.filter((t) => now - t < this.stage3CooldownMs);
		return recent.length < this.maxStage3PerWindow;
	}
}
