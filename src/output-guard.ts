/**
 * Output Guard.
 *
 * Bounds tool outputs (`read`, `bash`, `web_search`, `web_fetch`, or any other verbose tool)
 * to `limit` characters (default 8000).
 *
 * - `read`: cuts cleanly at line boundaries, reports exact next `read(offset=...)` without
 *   referencing any external CLI (like `bread`), handles overlong single lines without skipping
 *   the remainder, and never loads giant files (>2 MB) into memory just for line counts.
 * - `bash` / `web_search` / other tools: saves complete output to `.pi/context/logs/`, returns
 *   head + error-context (on error) + tail, and points the agent to `rg -n` / `read`.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { headChars, lineCount, shellQuote, tailChars } from "./tokens.ts";

type Any = any;

export const DEFAULT_OUTPUT_LIMIT = 8000;
const MAX_STAT_BYTES_FOR_LINE_COUNT = 2 * 1024 * 1024; // 2 MiB cap for optional total line count

const ERROR_RE =
	/\b(error|errors|fail(?:ed|ure|ures|s)?|exception|traceback|fatal|panic|abort(?:ed)?|assert(?:ion)?(?:error)?|undefined reference|segmentation fault|no such file|not found|denied|refused)\b/i;
const STATUS_RE = /(Command (?:exited with code -?\d+|timed out[^\n]*|aborted[^\n]*|terminated[^\n]*))\s*$/;

export function errorContext(text: string, budget: number): { text: string; matches: number; shown: number } {
	if (budget <= 0) return { text: "", matches: 0, shown: 0 };
	const lines = text.split("\n");
	const hits: number[] = [];
	lines.forEach((l, i) => {
		if (ERROR_RE.test(l)) hits.push(i);
	});
	const ranges: [number, number][] = [];
	for (const i of hits) {
		const a = Math.max(0, i - 2);
		const b = Math.min(lines.length - 1, i + 2);
		const last = ranges[ranges.length - 1];
		if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
		else ranges.push([a, b]);
	}
	let out = "";
	let shown = 0;
	for (const [a, b] of ranges) {
		let block = "";
		for (let i = a; i <= b; i++) block += `L${i + 1}: ${lines[i].slice(0, 400)}\n`;
		if (out.length + block.length + 4 > budget) break;
		out += `${block}--\n`;
		shown += hits.filter((h) => h >= a && h <= b).length;
	}
	return { text: out, matches: hits.length, shown };
}

export function extractTextContent(content: Any[]): string {
	return (content ?? [])
		.filter((b: Any) => b.type === "text" && typeof b.text === "string")
		.map((b: Any) => b.text)
		.join("\n");
}

export interface GuardToolResultInput {
	toolName: string;
	toolCallId?: string;
	input?: Record<string, Any>;
	content?: Any[];
	isError?: boolean;
	details?: Record<string, Any>;
	cwd: string;
	limit: number;
	logsDir?: string;
}

export function guardToolResult(opts: GuardToolResultInput): { content: Any[] } | undefined {
	const { toolName, cwd, limit } = opts;
	// Do not re-truncate our own bounded history recall tool.
	if (toolName === "recall_history") return undefined;

	const rawContent = opts.content ?? [];
	const nonText = rawContent.filter((b: Any) => b.type !== "text");
	const text = extractTextContent(rawContent);
	if (text.length <= limit) return undefined;

	if (toolName === "read") {
		// Drop Pi's own continuation note; ours replaces it.
		const body = text.replace(/\n*\[(?:Showing lines|Line \d+ is)[^\]]*\]\s*$/, "");
		const maxBody = Math.max(400, limit - 400);
		const kept = headChars(body, maxBody);
		const path = String(opts.input?.path ?? "");
		const first = Number(opts.input?.offset ?? 1) || 1;

		let total = "";
		if (path) {
			try {
				const abs = isAbsolute(path) ? path : resolve(cwd, path);
				const st = statSync(abs);
				if (st.isFile() && st.size <= MAX_STAT_BYTES_FOR_LINE_COUNT) {
					total = ` of ${lineCount(readFileSync(abs, "utf8"))}`;
				}
			} catch {
				/* optional */
			}
		}

		// Detect any mid-line cut (single overlong line or a long line after short ones) so we never tell
		// the agent to silently skip the remainder of that line.
		const cutMidLine = body.length > kept.length && body[kept.length] !== "\n";
		const shownLines = Math.max(1, lineCount(kept));
		const last = first + shownLines - 1;
		let note: string;
		if (cutMidLine && first === last) {
			note =
				`\n\n[read: line ${first}${total} is longer than ${maxBody} chars and was cut mid-line at ${kept.length} chars. ` +
				`Inspect specific slices with bash (e.g. python3/rg) or continue to the next line with read(path=${JSON.stringify(path)}, offset=${first + 1}).]`;
		} else if (cutMidLine) {
			note =
				`\n\n[read: showing lines ${first}-${last}${total}, but line ${last} was cut mid-line at the ${limit}-char limit. ` +
				`Inspect line ${last} with bash (e.g. python3/rg) or continue to the next line with read(path=${JSON.stringify(path)}, offset=${last + 1}, limit=120).]`;
		} else {
			note =
				`\n\n[read: showing lines ${first}-${last}${total}, cut at the ${limit}-char limit. ` +
				`Continue with read(path=${JSON.stringify(path)}, offset=${last + 1}, limit=120) or search with rg -n PATTERN ${shellQuote(path)}.]`;
		}
		return { content: [{ type: "text", text: kept + note }, ...nonText] };
	}

	// bash, web_search, web_fetch, or any other verbose tool
	const statusMatch = toolName === "bash" ? STATUS_RE.exec(text.slice(-400)) : null;
	const status = statusMatch ? statusMatch[1] : opts.isError ? "error" : "ok";

	let full = text;
	const piFull = opts.details?.fullOutputPath;
	if (typeof piFull === "string" && existsSync(piFull)) {
		try {
			const st = statSync(piFull);
			if (st.size <= 20 * 1024 * 1024) {
				full = readFileSync(piFull, "utf8");
			}
		} catch {
			/* fall back to visible text */
		}
	}

	const logsDir = opts.logsDir ?? join(cwd, ".pi", "context", "logs");
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const safeTool = toolName.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 20) || "tool";
	const safeId = String(opts.toolCallId ?? "id").replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "0";
	const name = `${stamp}-${safeTool}-${safeId}.log`;

	let logRel = "(could not save full output)";
	try {
		mkdirSync(logsDir, { recursive: true });
		const logPath = join(logsDir, name);
		if (typeof piFull === "string" && existsSync(piFull) && full !== text) {
			copyFileSync(piFull, logPath);
		} else {
			writeFileSync(logPath, full);
		}
		try {
			chmodSync(logPath, 0o640);
		} catch {
			/* ignore chmod errors on non-POSIX filesystems */
		}
		logRel = relative(cwd, logPath);
	} catch {
		/* keep going with excerpt */
	}

	const lines = lineCount(full);
	const quotedLog = shellQuote(logRel);
	const header =
		`[${toolName} output: ${lines} lines, ${full.length} chars; truncated to ~${limit} chars. ` +
		`Full output saved at ${logRel} (search: rg -n PATTERN ${quotedLog}, or read with offset/limit). Status: ${status}]\n`;
	const budget = Math.max(400, limit - header.length - 200);

	let body: string;
	if (opts.isError) {
		const head = headChars(full, Math.floor(budget * 0.2));
		const errors = errorContext(full, Math.floor(budget * 0.4));
		const tailBudget = Math.max(100, budget - head.length - errors.text.length);
		const tail = tailChars(full, tailBudget);
		body =
			`--- beginning ---\n${head}\n` +
			(errors.matches
				? `--- error-like lines (${errors.shown} of ${errors.matches} shown, L = line in log) ---\n${errors.text}`
				: "--- no error-like lines found ---\n") +
			`--- end ---\n${tail}`;
	} else {
		const head = headChars(full, Math.floor(budget * 0.35));
		const tail = tailChars(full, Math.max(100, budget - head.length));
		body = `--- beginning ---\n${head}\n--- end ---\n${tail}`;
	}

	const statusSuffix = statusMatch && !body.trimEnd().endsWith(status) ? `\n\n${status}` : "";
	return { content: [{ type: "text", text: `${header}${body}${statusSuffix}` }, ...nonText] };
}
