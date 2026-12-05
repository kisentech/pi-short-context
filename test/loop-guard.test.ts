import assert from "node:assert/strict";
import test from "node:test";
import { LoopGuard, normalizeCallSignature } from "../src/loop-guard.ts";

test("normalizeCallSignature collapses heredoc delimiter renames and whitespace", () => {
	const a = normalizeCallSignature("bash", { command: "python3 - <<'EOF'\nprint(1)\nEOF" });
	const b = normalizeCallSignature("bash", { command: "python3  -  <<'PYEOF'\nprint(1)\nPYEOF" });
	assert.equal(a, b);
});

test("LoopGuard escalates Stage 1 -> Stage 2 -> Stage 3 and resets on edit", () => {
	const lg = new LoopGuard({ maxPriorMatches: 2 });
	const cmd = { command: "python3 -c 'import foo'" };

	// Calls 1 and 2 allowed
	assert.equal(lg.evaluateToolCall("bash", cmd).block, false);
	assert.equal(lg.evaluateToolCall("bash", cmd).block, false);

	// Call 3 -> Stage 1 block
	const d3 = lg.evaluateToolCall("bash", cmd);
	assert.equal(d3.block, true);
	assert.equal(d3.stage, 1);

	// Call 4 -> Stage 1 block (2nd consecutive)
	const d4 = lg.evaluateToolCall("bash", cmd);
	assert.equal(d4.block, true);
	assert.equal(d4.stage, 1);

	// Call 5 -> Stage 2 block + arms text-only reflection
	const d5 = lg.evaluateToolCall("bash", cmd);
	assert.equal(d5.block, true);
	assert.equal(d5.stage, 2);

	const ov = lg.consumeReflectOverrides();
	assert.deepEqual(ov, { tool_choice: "none", presence_penalty: 1.0 });
	// Second consume is one-shot
	assert.equal(lg.consumeReflectOverrides(), undefined);

	const te = lg.consumeTurnEndAction();
	assert.equal(te.type, "reflect_continue");

	// Call 6 (still looping immediately after Stage 2) -> Stage 3 clean-reset compaction
	const d6 = lg.evaluateToolCall("bash", cmd);
	assert.equal(d6.block, true);
	assert.equal(d6.stage, 3);

	const te3 = lg.consumeTurnEndAction();
	assert.equal(te3.type, "stage3_compact");

	// After Stage 3 reset, fresh calls are allowed again
	assert.equal(lg.evaluateToolCall("bash", cmd).block, false);

	// An edit resets the history
	assert.equal(lg.evaluateToolCall("bash", cmd).block, false);
	assert.equal(lg.evaluateToolCall("edit", { path: "foo.py" }).block, false);
	assert.equal(lg.evaluateToolCall("bash", cmd).block, false);
	assert.equal(lg.evaluateToolCall("bash", cmd).block, false);
});

test("normalizeCallSignature preserves whitespace inside quoted strings", () => {
	const a = normalizeCallSignature("bash", { command: 'echo   "a  b"' });
	const b = normalizeCallSignature("bash", { command: 'echo "a  b"' });
	const c = normalizeCallSignature("bash", { command: 'echo "a b"' });
	assert.equal(a, b);
	assert.notEqual(a, c);
});

test("LoopGuard halts after maxConsecutiveContinuations instead of looping forever", () => {
	const lg = new LoopGuard({ maxPriorMatches: 2, maxStage3PerWindow: 2, maxConsecutiveContinuations: 3 });
	const cmd = { command: "pytest -q" };
	let continuations = 0;
	let halted = false;

	for (let i = 0; i < 40; i++) {
		lg.evaluateToolCall("bash", cmd, 1000);
		lg.consumeReflectOverrides();
		const action = lg.consumeTurnEndAction(1000);
		if (action.type === "reflect_continue" || action.type === "stage3_compact") {
			continuations++;
		} else if (action.type === "halt") {
			halted = true;
			break;
		}
	}

	assert.equal(halted, true);
	assert.equal(continuations, 3);

	// An edit resets the continuation counter
	lg.evaluateToolCall("edit", { path: "app.py" }, 2000);
	assert.equal(lg.evaluateToolCall("bash", cmd, 2000).block, false);
});

test("discardReflectOverrides clears pending reflection without arming continuation", () => {
	const lg = new LoopGuard({ maxPriorMatches: 1 });
	const cmd = { command: "ls" };
	lg.evaluateToolCall("bash", cmd);
	lg.evaluateToolCall("bash", cmd); // block 1
	lg.evaluateToolCall("bash", cmd); // block 2
	const d3 = lg.evaluateToolCall("bash", cmd); // block 3 -> Stage 2
	assert.equal(d3.stage, 2);

	lg.discardReflectOverrides();
	assert.equal(lg.consumeReflectOverrides(), undefined);
	assert.equal(lg.consumeTurnEndAction().type, "none");
});
