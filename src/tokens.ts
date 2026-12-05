/**
 * Token estimation and bounded text utilities.
 *
 * Qwen's tokenizer fits ~3 ASCII characters per token and ~1.5 non-ASCII (CJK, emoji) code units
 * per token. Weighing ASCII at 1/3 and non-ASCII at 2/3 avoids under-counting multilingual text
 * while keeping English accurate.
 */

export const ASCII_TOKENS = 1 / 3;
export const OTHER_TOKENS = 2 / 3;

export function estimateTokens(text: string): number {
	if (!text) return 0;
	let ascii = 0;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) < 0x80) ascii++;
	}
	return Math.ceil(ascii * ASCII_TOKENS + (text.length - ascii) * OTHER_TOKENS);
}

/** Longest prefix of `text` within `maxTokens` (estimated), snapping to a newline when nearby. */
export function headWithin(text: string, maxTokens: number): string {
	if (maxTokens <= 0 || !text) return "";
	let tokens = 0;
	let i = 0;
	for (; i < text.length; i++) {
		tokens += text.charCodeAt(i) < 0x80 ? ASCII_TOKENS : OTHER_TOKENS;
		if (tokens > maxTokens) break;
	}
	if (i >= text.length) return text;
	if (i === 0) return "";
	const code = text.charCodeAt(i - 1);
	if (code >= 0xd800 && code <= 0xdbff) i--; // avoid splitting UTF-16 surrogate pair
	if (i <= 0) return "";
	const nl = text.lastIndexOf("\n", i - 1);
	return text.slice(0, nl > i / 2 ? nl + 1 : i);
}

/** Line count with `wc -l` semantics: a trailing newline does not start a new line. */
export function lineCount(s: string): number {
	if (!s) return 0;
	return s.split("\n").length - (s.endsWith("\n") ? 1 : 0);
}

export function headChars(s: string, n: number): string {
	if (n <= 0) return "";
	if (s.length <= n) return s;
	const cut = s.lastIndexOf("\n", n);
	return s.slice(0, cut > n / 2 ? cut : n);
}

export function tailChars(s: string, n: number): string {
	if (n <= 0) return "";
	if (s.length <= n) return s;
	const from = s.length - n;
	const nl = s.indexOf("\n", from);
	return s.slice(nl >= 0 && nl < from + n / 2 ? nl + 1 : from);
}

/** POSIX single-quote escaping for command hints shown to the agent. */
export function shellQuote(arg: string): string {
	if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
	return `'${arg.replace(/'/g, `'\\''`)}'`;
}
