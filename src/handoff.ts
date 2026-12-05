/**
 * Concise EoCC handoff prompt, validation, and trimming.
 *
 * A handoff is a brief for future execution, not a narrative summary of the past.
 * Keeping it to 7 concise sections (~750-1200 tokens target) cuts compaction latency
 * dramatically while preserving exact facts, dead ends, user steering, and next steps.
 */
import { estimateTokens, headWithin } from "./tokens.ts";

export const HANDOFF_SECTIONS = [
	"Objective",
	"Active user constraints",
	"Established facts",
	"Applied changes",
	"Verification",
	"Dead ends",
	"Remaining plan",
] as const;

export const NON_EMPTY_SECTIONS = ["Objective", "Remaining plan"] as const;
export const TOO_LONG_MARKER = "HANDOFF-TOO-LONG";
export const END_HANDOFF_MARKER = "<!-- END_HANDOFF -->";
export const DEFAULT_MAX_TOKENS = 4500; // headroom over PROMPT_TARGET_TOKENS to avoid discarding valid handoffs
export const PROMPT_TARGET_TOKENS = 1000;
export const TOOL_CALL_OPEN = "<tool_call>";

// Match each heading on its first word (or first two words when multi-word), case-insensitively,
// allowing optional numbering ("1.", "1)") so minor rewording does not reject a valid handoff.
export function sectionRegex(name: string): RegExp {
	const words = name.split(/\s+/).slice(0, 2);
	const key = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
	return new RegExp(`^##\\s+(?:\\d+[.)]\\s*)?${key}\\b`, "mi");
}

export function sectionBody(text: string, name: string): string {
	const m = sectionRegex(name).exec(text);
	if (!m) return "";
	const rest = text.slice(m.index + m[0].length);
	// Strip the remainder of the heading line even if there is no trailing newline at EOF.
	const afterHeading = rest.replace(/^[^\n]*(?:\n|$)/, "");
	const lines = afterHeading.split("\n");
	let inFence = false;
	const bodyLines: string[] = [];
	for (const line of lines) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			bodyLines.push(line);
			continue;
		}
		if (!inFence && /^##\s+/.test(line) && HANDOFF_SECTIONS.some((s) => sectionRegex(s).test(line))) {
			break;
		}
		bodyLines.push(line);
	}
	return bodyLines.join("\n").trim();
}

export function trimJunk(text: string): { text: string; droppedSections: number; removedChars: number } {
	let t = text;
	// Strip explicit end marker and anything trailing after it (in case server did not stop on it).
	const endIdx = t.indexOf(END_HANDOFF_MARKER);
	if (endIdx >= 0) t = t.slice(0, endIdx);
	t = t.replace(/^[ \t]*(?:<\/(?:parameter|function|tool_call)>[ \t]*)+$\n?/gm, "");

	const heads = [...t.matchAll(/^##\s+[^\n]*/gm)];
	const seen = new Set<string>();
	// Once all 7 required sections have appeared, any repeat of an already-seen section
	// (e.g. "## Objective (dup guard)" starting a 2nd pass) is truncated along with everything after it.
	// If a duplicate appears before all 7 sections are seen, drop only that duplicate section slice.
	const dropRanges: Array<[number, number]> = [];
	let droppedSections = 0;
	for (let i = 0; i < heads.length; i++) {
		const h = heads[i];
		const s = HANDOFF_SECTIONS.find((name) => sectionRegex(name).test(h[0]));
		if (!s) continue;
		if (seen.has(s)) {
			if (seen.size === HANDOFF_SECTIONS.length) {
				dropRanges.push([h.index!, t.length]);
				droppedSections += heads.length - i;
				break;
			}
			const nextIdx = i + 1 < heads.length ? heads[i + 1].index! : t.length;
			dropRanges.push([h.index!, nextIdx]);
			droppedSections++;
			continue;
		}
		seen.add(s);
	}
	if (dropRanges.length > 0) {
		let rebuilt = "";
		let cursor = 0;
		for (const [start, end] of dropRanges) {
			if (start > cursor) rebuilt += t.slice(cursor, start);
			cursor = Math.max(cursor, end);
		}
		if (cursor < t.length) rebuilt += t.slice(cursor);
		t = rebuilt;
	}
	t = t.trim();
	return { text: t, droppedSections, removedChars: text.length - t.length };
}

export interface HandoffValidation {
	ok: boolean;
	text?: string;
	reason?: string;
	strippedToolCallText?: boolean;
	trimmed?: { droppedSections: number; removedChars: number };
}

export function validateHandoffOutput(raw: string): HandoffValidation {
	let text = raw.replace(/<think>[\s\S]*?<\/think>/g, "");
	let strippedToolCallText = false;
	const junkIdx = text.search(/<tool_call>|<function=/);
	if (junkIdx >= 0) {
		strippedToolCallText = true;
		text = text.slice(0, junkIdx);
	}
	text = text.trim();
	if (!text) return { ok: false, reason: "empty handoff output" };
	if (text.includes(TOO_LONG_MARKER)) {
		return { ok: false, reason: "model reported that the handoff does not fit" };
	}
	const start = text.search(sectionRegex(HANDOFF_SECTIONS[0]));
	if (start < 0) return { ok: false, reason: `no '## ${HANDOFF_SECTIONS[0]}' heading` };
	text = text.slice(start).trim();

	const trimmed = trimJunk(text);
	if (trimmed.removedChars > 0) text = trimmed.text;

	const missing = HANDOFF_SECTIONS.filter((s) => !sectionRegex(s).test(text));
	if (missing.length > 0) return { ok: false, reason: `missing sections: ${missing.join(", ")}` };

	const empty = NON_EMPTY_SECTIONS.filter((s) => sectionBody(text, s).length === 0);
	if (empty.length > 0) return { ok: false, reason: `empty sections: ${empty.join(", ")}` };

	return {
		ok: true,
		text,
		strippedToolCallText: strippedToolCallText || undefined,
		trimmed: trimmed.removedChars > 0 ? { droppedSections: trimmed.droppedSections, removedChars: trimmed.removedChars } : undefined,
	};
}

export function buildHandoffRules(opts: {
	maxTokens: number;
	relTask: string;
	relInstr: string;
	relHistory: string;
}): string {
	const stated = Math.min(opts.maxTokens, PROMPT_TARGET_TOKENS);
	const targetWords = Math.max(250, Math.round((stated * 0.65 * 0.75) / 50) * 50);
	return `Write a concise work handoff for the next fresh context. Do NOT narrate history; record only what is needed to resume and finish accurately.

Rules:
- If a previous handoff exists, rewrite it completely (do not append). Drop completed or obsolete noise.
- Target ~${targetWords} words (~${stated} tokens) or fewer; concise bullets, no prose paragraphs. Hard limit: ${opts.maxTokens} tokens (anything longer is discarded). Only if a valid handoff cannot fit in ${opts.maxTokens} tokens, output only: ${TOO_LONG_MARKER}.
- Do not copy large file contents or long logs. Reference them as "path:line — fact".
- Do NOT catalog every function, regex, or implementation detail of files already on disk (they can be read directly). Record only file paths, key invariants/gotchas, unresolved bugs, and exact failing cases.
- Archives (maintained by the harness):
  - Original task (verbatim): ${opts.relTask}
  - Later user instructions (verbatim): ${opts.relInstr}
  - Full searchable turn history: ${opts.relHistory} (use recall_history or rg/read if past details are needed)
- Do not reproduce the "Original task (verbatim)" section; the harness appends it automatically.
- Separate verified observations from guesses.

Required structure (use these exact ## headings):
## Objective
- One or two lines stating the required end result.
## Active user constraints
- Every active requirement, correction, or preference from the user (including follow-up messages).
## Established facts
- ONLY direct, verified observations (exact file:line, command outputs, values). Keep to concise bullets; omit routine implementation details of files on disk. NEVER record unverified guesses, "likely"/"maybe" hypotheses, or speculative environment/tool bugs as established facts.
## Applied changes
- Each modified/created file, what changed, and whether verified.
## Verification
- Exact test/check commands run, current pass/fail counts, and remaining failing cases.
## Dead ends
- Failed approaches, disproved hypotheses, or repeated commands NOT to try again.
## Remaining plan
- Ordered remaining subgoals, the exact immediate next edit or command, and completion criteria.

Output ONLY the 7 sections above once, starting with "## Objective" and ending with the exact line:
${END_HANDOFF_MARKER}
Do not repeat any section. No preamble, no closing remarks, no tool calls.`;
}

/** Pick the next sequential handoff number strictly from NNN.md files (ignoring rejected-*.md). */
export function nextHandoffNumber(filenames: string[]): number {
	let max = 0;
	for (const f of filenames) {
		const m = /^(\d+)\.md$/.exec(f);
		if (m) {
			const v = Number(m[1]);
			if (Number.isFinite(v) && v > max) max = v;
		}
	}
	return max + 1;
}

/** Keep the latest whole entries of user-instructions.md within maxTokens, or the head of the latest. */
export function latestEntriesWithin(instr: string, maxTokens: number): { text: string; whole: boolean } {
	if (!instr || maxTokens <= 0) return { text: "", whole: true };
	const entries = instr.split(/^(?=<!-- user message \d+, verbatim;)/m).filter(Boolean);
	if (entries.length === 0) return { text: "", whole: true };
	let kept = "";
	for (let i = entries.length - 1; i >= 0; i--) {
		const candidate = entries[i] + kept;
		if (estimateTokens(candidate) > maxTokens) break;
		kept = candidate;
	}
	if (kept) return { text: kept, whole: true };
	return { text: headWithin(entries[entries.length - 1], maxTokens), whole: false };
}

/** Build the budgeted <task> and <user-instructions> prompt block. */
export function buildArchiveBlock(opts: {
	task: string;
	instr: string;
	relTask: string;
	relInstr: string;
	budgetTokens: number;
}): {
	block: string;
	cut?: { taskTokens: number; instrTokens: number; taskSent: number; instrSent: number };
} {
	const { task, instr, relTask, relInstr, budgetTokens } = opts;
	const taskTokens = estimateTokens(task);
	const instrTokens = estimateTokens(instr);
	let promptTask = task;
	let promptInstr = instr;
	let taskNote = "";
	let instrNote = "";

	if (taskTokens + instrTokens > budgetTokens) {
		const taskShare = Math.min(taskTokens, Math.max(budgetTokens - instrTokens, Math.floor(budgetTokens / 2)));
		if (taskShare < taskTokens) {
			promptTask = headWithin(task, taskShare);
			taskNote = `truncated here; read ${relTask} for full text`;
		}
		const instrShare = Math.max(0, budgetTokens - estimateTokens(promptTask));
		if (instrTokens > instrShare) {
			const kept = latestEntriesWithin(instr, instrShare);
			promptInstr = kept.text;
			instrNote = kept.whole
				? `earlier entries omitted; read ${relInstr} for all`
				: `earlier entries omitted and latest truncated; read ${relInstr} for all`;
		}
	}

	const block =
		`Archived user wording (verbatim, read-only):\n` +
		`<task path="${relTask}"${taskNote ? ` note="${taskNote}"` : ""}>\n${promptTask}\n</task>\n` +
		`<user-instructions path="${relInstr}"${instrNote ? ` note="${instrNote}"` : ""}>\n${promptInstr || "(none yet)"}\n</user-instructions>`;

	const cut =
		taskNote || instrNote
			? { taskTokens, instrTokens, taskSent: estimateTokens(promptTask), instrSent: estimateTokens(promptInstr) }
			: undefined;

	return { block, cut };
}
