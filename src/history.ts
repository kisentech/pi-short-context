/**
 * History Archive.
 *
 * Persists:
 *   - task.md               first user message, verbatim (write-once)
 *   - user-instructions.md  subsequent user messages, verbatim (append-only)
 *   - history.jsonl         append-only searchable log of every turn/message (user, assistant, toolResult)
 *   - .archived-ids         deduplication index so archiving is idempotent
 *
 * Also provides bounded search/range retrieval (`searchHistory`) so the agent can selectively
 * recall any pre-compaction fact, error, or decision without carrying the full history in context.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

type Any = any;

/**
 * Maximum chars archived per toolResult in history.jsonl.
 * Kept above output-guard's 8,000-char default limit (+ guard header/note) so outputs that are NOT
 * spilled to `.pi/context/logs/` are archived verbatim without silently omitting their middle.
 */
export const MAX_HISTORY_TOOL_RESULT_CHARS = 9000;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/;

export interface SessionPaths {
	id: string;
	stateRoot: string;
	dir: string;
	task: string;
	instr: string;
	historyJsonl: string;
	ids: string;
	handoff: string;
	handoffsDir: string;
	logsDir: string;
	compactionLog: string;
	loopLog: string;
	relTask: string;
	relInstr: string;
	relHistory: string;
	relHandoff: string;
}

export function sessionPaths(cwd: string, sessionId: string, stateRelDir = join(".pi", "context")): SessionPaths {
	const stateRoot = join(cwd, stateRelDir);
	const relSession = join(stateRelDir, "sessions", sessionId);
	const dir = join(cwd, relSession);
	return {
		id: sessionId,
		stateRoot,
		dir,
		task: join(dir, "task.md"),
		instr: join(dir, "user-instructions.md"),
		historyJsonl: join(dir, "history.jsonl"),
		ids: join(dir, ".archived-ids"),
		handoff: join(dir, "handoff.md"),
		handoffsDir: join(dir, "handoffs"),
		logsDir: join(stateRoot, "logs"),
		compactionLog: join(stateRoot, "compaction-log.jsonl"),
		loopLog: join(stateRoot, "loop-guard.jsonl"),
		relTask: join(relSession, "task.md"),
		relInstr: join(relSession, "user-instructions.md"),
		relHistory: join(relSession, "history.jsonl"),
		relHandoff: join(relSession, "handoff.md"),
	};
}

export function extractUserText(message: Any): string {
	if (typeof message?.content === "string") return message.content;
	const parts: string[] = [];
	let images = 0;
	for (const b of message?.content ?? []) {
		if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
		else if (b.type === "image") images++;
	}
	const text = parts.join("\n");
	return images ? `${text}${text ? "\n" : ""}[${images} image(s) attached; not archived]` : text;
}

export interface HistoryRecord {
	seq: number;
	id: string;
	ts: string;
	role: string;
	text?: string;
	toolCalls?: Array<{ name: string; preview: string }>;
	toolName?: string;
	isError?: boolean;
}

function summarizeEntryForHistory(entry: Any, seq: number, maxToolResultChars = MAX_HISTORY_TOOL_RESULT_CHARS): HistoryRecord | undefined {
	if (entry?.type !== "message" || !entry.message) return undefined;
	const m = entry.message;
	const base: HistoryRecord = {
		seq,
		id: String(entry.id ?? ""),
		ts: String(entry.timestamp ?? ""),
		role: String(m.role ?? "unknown"),
	};
	if (m.role === "user") {
		base.text = extractUserText(m);
		return base;
	}
	if (m.role === "assistant") {
		const content = Array.isArray(m.content) ? m.content : [];
		const text = content
			.filter((b: Any) => b.type === "text" && typeof b.text === "string")
			.map((b: Any) => b.text)
			.join("\n")
			.trim();
		const calls = content
			.filter((b: Any) => b.type === "toolCall")
			.map((c: Any) => ({
				name: String(c.name ?? ""),
				preview: JSON.stringify(c.arguments ?? {}).slice(0, 400),
			}));
		if (text) base.text = text.slice(0, 4000);
		if (calls.length > 0) base.toolCalls = calls;
		return base;
	}
	if (m.role === "toolResult") {
		const content = Array.isArray(m.content) ? m.content : [];
		const text = content
			.filter((b: Any) => b.type === "text" && typeof b.text === "string")
			.map((b: Any) => b.text)
			.join("\n");
		base.toolName = String(m.toolName ?? "");
		base.isError = Boolean(m.isError);
		// Preserve outputs up to maxToolResultChars verbatim so tool results under
		// output-guard's spill threshold never lose their middle in history.jsonl.
		const cap = Math.max(MAX_HISTORY_TOOL_RESULT_CHARS, maxToolResultChars);
		const half = Math.floor(cap / 2);
		base.text =
			text.length > cap
				? `${text.slice(0, half)}\n...[${text.length - cap} chars omitted]...\n${text.slice(-half)}`
				: text;
		return base;
	}
	return undefined;
}

interface ArchiveCacheEntry {
	done: Set<string>;
	userCount: number;
	seq: number;
	hasTask: boolean;
}

const archiveCache = new Map<string, ArchiveCacheEntry>();

function loadArchiveState(p: SessionPaths): ArchiveCacheEntry {
	const cached = archiveCache.get(p.dir);
	if (cached && (cached.done.size === 0 || existsSync(p.ids))) {
		return cached;
	}
	const rawIds = existsSync(p.ids) ? readFileSync(p.ids, "utf8").split("\n").filter(Boolean) : [];
	const done = new Set<string>(rawIds);
	const hasTask = existsSync(p.task);
	let userCount = hasTask ? 1 : 0;
	if (existsSync(p.instr)) {
		const matches = readFileSync(p.instr, "utf8").match(/^<!-- user message \d+, verbatim;/gm);
		if (matches) userCount += matches.length;
	}
	const seq = existsSync(p.historyJsonl)
		? readFileSync(p.historyJsonl, "utf8").split("\n").filter(Boolean).length
		: 0;
	const state: ArchiveCacheEntry = { done, userCount, seq, hasTask };
	archiveCache.set(p.dir, state);
	return state;
}

/**
 * Append any unarchived branch entries into:
 * - task.md / user-instructions.md (user messages, verbatim)
 * - history.jsonl (all messages: user, assistant, toolResult)
 */
export function archiveBranchEntries(
	p: SessionPaths,
	entries: Any[],
	maxToolResultChars = MAX_HISTORY_TOOL_RESULT_CHARS,
): { userMessages: number; totalArchived: number } {
	mkdirSync(p.dir, { recursive: true });
	const state = loadArchiveState(p);

	for (const e of entries) {
		if (!e?.id || state.done.has(e.id)) continue;
		if (e.type !== "message") continue;

		if (e.message?.role === "user") {
			const text = extractUserText(e.message);
			if (!state.hasTask && !existsSync(p.task)) {
				writeFileSync(p.task, `<!-- original task, verbatim; session ${p.id}, entry ${e.id}, ${e.timestamp} -->\n${text}\n`, { flag: "wx" });
				state.hasTask = true;
				state.userCount = 1;
			} else {
				state.hasTask = true;
				const n = state.userCount; // task is 0, first follow-up is 1
				appendFileSync(p.instr, `${n === 1 ? "" : "\n"}<!-- user message ${n}, verbatim; entry ${e.id}, ${e.timestamp} -->\n${text}\n`);
				state.userCount++;
			}
		}

		const rec = summarizeEntryForHistory(e, ++state.seq, maxToolResultChars);
		if (rec) {
			appendFileSync(p.historyJsonl, `${JSON.stringify(rec)}\n`);
		}
		appendFileSync(p.ids, `${e.id}\n`);
		state.done.add(e.id);
	}

	return { userMessages: state.userCount, totalArchived: state.done.size };
}

export function readUserArchives(p: SessionPaths): { task: string; instr: string } {
	const task = existsSync(p.task) ? readFileSync(p.task, "utf8").replace(/^<!--[^\n]*-->\n/, "") : "";
	const instr = existsSync(p.instr) ? readFileSync(p.instr, "utf8") : "";
	return { task, instr };
}

export interface HistorySearchOptions {
	query?: string;
	fromSeq?: number;
	toSeq?: number;
	role?: "user" | "assistant" | "toolResult";
	maxChars?: number;
	/** Hard timeout in ms for regex matching across history records (guards against ReDoS). Default: 500. */
	regexTimeoutMs?: number;
}

/** Selective search/read over history.jsonl, strictly bounded to `maxChars` (default 6000). */
export function searchHistory(historyJsonlPath: string, opts: HistorySearchOptions): string {
	if (!existsSync(historyJsonlPath)) {
		return "No archived history yet for this session.";
	}
	const maxChars = Math.max(500, Math.min(opts.maxChars ?? 6000, 12000));
	const lines = readFileSync(historyJsonlPath, "utf8").split("\n").filter(Boolean);
	const records: HistoryRecord[] = [];
	for (const line of lines) {
		try {
			records.push(JSON.parse(line));
		} catch {
			/* ignore malformed line */
		}
	}
	if (records.length === 0) return "Archived history is empty.";

	const candidates: HistoryRecord[] = [];
	for (const r of records) {
		if (opts.fromSeq !== undefined && r.seq < opts.fromSeq) continue;
		if (opts.toSeq !== undefined && r.seq > opts.toSeq) continue;
		if (opts.role && r.role !== opts.role) continue;
		candidates.push(r);
	}

	const matched: Array<{ record: HistoryRecord; offset?: number }> = [];
	const rawQuery = opts.query?.trim() ? opts.query : "";
	if (!rawQuery) {
		for (const r of candidates) matched.push({ record: r });
	} else {
		const haystacks = candidates.map((r) =>
			[r.text ?? "", r.toolName ?? "", ...(r.toolCalls ?? []).map((c) => `${c.name} ${c.preview}`)].join("\n"),
		);

		let useRegex = REGEX_META_RE.test(rawQuery);
		if (useRegex) {
			try {
				new RegExp(rawQuery, "i");
			} catch {
				// Invalid regex falls back to case-insensitive literal substring match.
				useRegex = false;
			}
		}

		if (!useRegex) {
			const needle = rawQuery.toLowerCase();
			for (let i = 0; i < candidates.length; i++) {
				const offset = haystacks[i].toLowerCase().indexOf(needle);
				if (offset >= 0) matched.push({ record: candidates[i], offset });
			}
		} else {
			const timeoutMs = Math.max(50, Math.min(opts.regexTimeoutMs ?? 500, 5000));
			try {
				const hits = runInNewContext(
					`(() => {
						const re = new RegExp(pattern, "i");
						const out = [];
						for (let i = 0; i < haystacks.length; i++) {
							const m = re.exec(haystacks[i]);
							if (m) out.push({ idx: i, offset: m.index });
						}
						return out;
					})()`,
					{ pattern: rawQuery, haystacks },
					{ timeout: timeoutMs },
				) as Array<{ idx: number; offset: number }>;
				for (const h of hits) {
					matched.push({ record: candidates[h.idx], offset: h.offset });
				}
			} catch (err: Any) {
				if (err?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || /timed out/i.test(String(err?.message ?? ""))) {
					return `History search regex timed out after ${timeoutMs}ms (possible catastrophic backtracking). Retry with a simpler pattern or literal keyword.`;
				}
				throw err;
			}
		}
	}

	if (matched.length === 0) {
		return `No history entries matched (total entries: ${records.length}).`;
	}

	let out = `[history: ${matched.length} match(es) out of ${records.length} total entries]\n`;
	let shown = 0;
	for (const { record: r, offset } of matched) {
		const parts: string[] = [];
		const tag = r.toolName ? `${r.role}:${r.toolName}${r.isError ? " (ERROR)" : ""}` : r.role;
		parts.push(`#${r.seq} [${tag}] ${r.ts}`);
		if (r.toolCalls && r.toolCalls.length > 0) {
			for (const c of r.toolCalls) parts.push(`  call ${c.name}: ${c.preview}`);
		}
		if (r.text) {
			if (r.text.length <= 1000) {
				parts.push(r.text);
			} else if (offset !== undefined && offset >= 800 && offset < r.text.length) {
				const start = Math.max(0, offset - 200);
				const end = Math.min(r.text.length, start + 1000);
				parts.push(`${start > 0 ? "..." : ""}${r.text.slice(start, end)}${end < r.text.length ? "..." : ""}`);
			} else {
				parts.push(`${r.text.slice(0, 1000)}...`);
			}
		}
		const block = `${parts.join("\n")}\n---\n`;
		if (out.length + block.length > maxChars) {
			out += `[truncated at ${maxChars} chars: showed ${shown} of ${matched.length} matches; narrow query or use fromSeq=${r.seq}]`;
			return out;
		}
		out += block;
		shown++;
	}
	return out.trimEnd();
}
