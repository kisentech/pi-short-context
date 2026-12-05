/**
 * Pluggable WebSearch client adapter.
 *
 * Talks to a local HTTP gateway (e.g., http://127.0.0.1:8081/search, keeping DNS and API keys
 * isolated on the host) or any compatible JSON search endpoint.
 *
 * Expected gateway contract:
 *   POST <url>  JSON body: { "query": "...", "max_results": 5 }
 *   Response:   { "results": [{ "title": "...", "url": "...", "snippet": "..." }] }
 *   (or plain text / markdown body if Content-Type is text/*)
 */

export interface SearchResultItem {
	title: string;
	url: string;
	snippet?: string;
}

export interface WebSearchConfig {
	url: string;
	apiKey?: string;
	timeoutMs?: number;
}

export function formatSearchResults(query: string, items: SearchResultItem[]): string {
	if (!items.length) return `No web search results for: ${query}`;
	const lines = [`Web search results for: ${query}`, ""];
	items.forEach((item, idx) => {
		lines.push(`${idx + 1}. ${item.title || "(untitled)"}`);
		if (item.url) lines.push(`   URL: ${item.url}`);
		if (item.snippet) lines.push(`   ${item.snippet.replace(/\s+/g, " ").trim()}`);
	});
	return lines.join("\n");
}

export async function runWebSearch(
	cfg: WebSearchConfig,
	query: string,
	maxResults = 5,
	signal?: AbortSignal,
): Promise<string> {
	if (signal?.aborted) {
		throw signal.reason instanceof Error
			? signal.reason
			: new DOMException("The operation was aborted.", "AbortError");
	}
	const clamped = Math.max(1, Math.min(maxResults, 10));
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 20_000);
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		const res = await fetch(cfg.url, {
			method: "POST",
			headers,
			body: JSON.stringify({ query, max_results: clamped }),
			signal: controller.signal,
		});
		if (!res.ok) {
			const errText = await res.text().catch(() => "");
			throw new Error(`web_search gateway HTTP ${res.status}: ${errText.slice(0, 200)}`);
		}
		const ct = res.headers.get("content-type") ?? "";
		if (ct.includes("application/json")) {
			const data: any = await res.json();
			const items: SearchResultItem[] = Array.isArray(data)
				? data
				: Array.isArray(data?.results)
					? data.results
					: [];
			return formatSearchResults(query, items.slice(0, clamped));
		}
		return await res.text();
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", onAbort);
	}
}
