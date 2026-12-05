import assert from "node:assert/strict";
import test from "node:test";
import {
	buildArchiveBlock,
	END_HANDOFF_MARKER,
	HANDOFF_SECTIONS,
	latestEntriesWithin,
	nextHandoffNumber,
	sectionBody,
	TOO_LONG_MARKER,
	validateHandoffOutput,
} from "../src/handoff.ts";

function makeValidHandoff(overrides: Partial<Record<(typeof HANDOFF_SECTIONS)[number], string>> = {}): string {
	return HANDOFF_SECTIONS.map((s) => `## ${s}\n${overrides[s] ?? `- item for ${s}`}`).join("\n\n");
}

test("sectionBody handles EOF heading without trailing newline", () => {
	const text = "## Objective\nReal goal\n\n## Remaining plan (none)";
	assert.equal(sectionBody(text, "Objective"), "Real goal");
	assert.equal(sectionBody(text, "Remaining plan"), "");
});

test("validateHandoffOutput accepts valid 7-section handoff and strips junk and 2nd-pass duplicates", () => {
	const raw =
		`Preamble text\n\n` +
		makeValidHandoff() +
		`\n</parameter></tool_call>\n\n## Objective (dup guard)\nRepeated prose that should be dropped.\n\n## Verification\nMore repeated text\n`;
	const res = validateHandoffOutput(raw);
	assert.equal(res.ok, true);
	assert.ok(res.text?.startsWith("## Objective"));
	assert.ok(!res.text?.includes("</parameter>"));
	assert.ok(!res.text?.includes("dup guard"));
	assert.ok(!res.text?.includes("Repeated prose"));
	assert.equal(res.trimmed?.droppedSections, 2);

	const withMarker = `${makeValidHandoff()}\n${END_HANDOFF_MARKER}\nTrailing junk after marker`;
	const res2 = validateHandoffOutput(withMarker);
	assert.equal(res2.ok, true);
	assert.ok(!res2.text?.includes(END_HANDOFF_MARKER));
	assert.ok(!res2.text?.includes("Trailing junk"));
});

test("validateHandoffOutput rejects missing or empty required sections and TOO_LONG", () => {
	assert.equal(validateHandoffOutput(TOO_LONG_MARKER).ok, false);
	const emptyPlan = makeValidHandoff({ "Remaining plan": "" });
	const res = validateHandoffOutput(emptyPlan);
	assert.equal(res.ok, false);
	assert.match(res.reason ?? "", /empty sections: Remaining plan/);

	const eofEmptyPlan = HANDOFF_SECTIONS.slice(0, -1)
		.map((s) => `## ${s}\n- ok`)
		.join("\n\n") + "\n\n## Remaining plan (nothing)";
	const res2 = validateHandoffOutput(eofEmptyPlan);
	assert.equal(res2.ok, false);
	assert.match(res2.reason ?? "", /empty sections: Remaining plan/);
});

test("sectionBody allows unknown ## subheadings and fenced ## lines inside a section", () => {
	const handoff = makeValidHandoff({
		Objective: "## Details\nBuild parser\n```md\n## Remaining plan\n```\nFinish cleanly",
		"Remaining plan": "## Step 1\n- Run tests",
	});
	const res = validateHandoffOutput(handoff);
	assert.equal(res.ok, true);
	assert.ok(sectionBody(handoff, "Objective").includes("Finish cleanly"));
	assert.ok(sectionBody(handoff, "Remaining plan").includes("- Run tests"));
});

test("trimJunk drops duplicated section appearing before all 7 sections are seen", () => {
	const raw =
		"## Objective\n- First objective\n\n" +
		"## Objective\n- Duplicate early objective\n\n" +
		HANDOFF_SECTIONS.slice(1)
			.map((s) => `## ${s}\n- item for ${s}`)
			.join("\n\n");
	const res = validateHandoffOutput(raw);
	assert.equal(res.ok, true);
	assert.ok(res.text?.includes("First objective"));
	assert.ok(!res.text?.includes("Duplicate early objective"));
	assert.equal(res.trimmed?.droppedSections, 1);
});

test("nextHandoffNumber ignores rejected-*.md files", () => {
	assert.equal(nextHandoffNumber([]), 1);
	assert.equal(nextHandoffNumber(["rejected-2026-11-22.md"]), 1);
	assert.equal(nextHandoffNumber(["001.md", "rejected-a.md", "002.md", "rejected-b.md"]), 3);
	assert.equal(nextHandoffNumber(["001.md", "005.md", "notes.md"]), 6);
});

test("buildArchiveBlock splits budget fairly between long task and instructions", () => {
	const task = "T".repeat(6000); // ~2000 tokens
	const instr =
		"<!-- user message 1, verbatim; entry e1, t1 -->\n" +
		"A".repeat(3000) +
		"\n\n<!-- user message 2, verbatim; entry e2, t2 -->\nkeep latest rule\n";
	const { block, cut } = buildArchiveBlock({
		task,
		instr,
		relTask: ".pi/context/sessions/s1/task.md",
		relInstr: ".pi/context/sessions/s1/user-instructions.md",
		budgetTokens: 500,
	});
	assert.ok(cut);
	assert.ok(block.includes("keep latest rule"));
	assert.ok(block.includes("truncated here"));
	assert.ok(block.includes("earlier entries omitted"));
});

test("latestEntriesWithin handles empty and tiny budget", () => {
	assert.deepEqual(latestEntriesWithin("", 100), { text: "", whole: true });
	const res = latestEntriesWithin("<!-- user message 1, verbatim; entry a, t -->\n" + "x".repeat(900), 20);
	assert.equal(res.whole, false);
	assert.ok(res.text.length > 0 && res.text.length <= 65);
});
