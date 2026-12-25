import { describe, expect, it } from "vitest";
import { checkAnswer } from "./executor";
import { clearNote, explainAbort } from "./explain";
import { zeroAfterAbort, zeroAbortNote } from "./zero-report";

describe("abort in plain words", () => {
	const raw = (line: string, ...lines: string[]) => checkAnswer(line, { lines, complete: true })!;
	it("explains the real executor messages without machine code and keeps the raw text", () => {
		const cases: Array<[string, RegExp]> = [
			[raw("G38.2 X20 F300", "[PRB:0.000,0.000,0.000:0]", "ALARM:5"), /found nothing.*the start position/],
			[raw("G38.2 X20 F300", "ALARM:5"), /found nothing/],
			[raw("G38.2 X20 F300", "ALARM:4"), /already touching/],
			[raw("G1 Z-3 F600", "error:20"), /did not accept/],
			[raw("G38.3 X40 F300", "[PRB:1.000,0.000,0.000:1]", "ok"), /touched the edge/],
			[raw("G38.3 Z-8 F300", "[PRB:1.000,0.000,0.000:1]", "ok"), /way down beside it/],
			["GRBL reports positions in mm ([PRB:1.000,0.000,0.000:1]), but this is wrong.", /positions in mm.*to mm/],
			[raw("G90", "Grbl 1.1h ['$' for help]"), /did not answer/],
			["Chord X measured 50 mm, expected 47.9 mm ± tolerance. Wrong workpiece.", /measured size \(50 mm\).*entered size \(47\.9 mm\)/],
		];
		for (const [r, text] of cases) {
			const e = explainAbort(r, "the start position");
			expect(e.text).toMatch(text);
			expect(e.text).not.toMatch(/PRB|G38|ALARM|error:/);
			expect(e.detail).toBe(r);
		}
	});
	it("passes unknown messages through", () => expect(explainAbort("Something else.", "x")).toEqual({ text: "Something else." }));
});

describe("zero points after an abort", () => {
	const lines = ["G91", "G38.2 Z-20 F300", "G10 L20 P0 Z0", "G38.2 X20 F300", "G10 L20 P0 X-1"];
	const note = (answers: string[], sent: number) => zeroAbortNote(zeroAfterAbort(lines, answers, sent, "G54"));
	it("names what was already written", () => {
		expect(note(["ok", "[PRB:0,0,0:1]\nok", "ok", "[PRB:0,0,0:0]\nALARM:5"], 4)).toBe("Already changed: Z0 in G54. Set the zero points again before you work.");
	});
	it("says so when nothing was written, also when GRBL refused the line", () => {
		expect(note(["ok", "ALARM:5"], 2)).toBe("No zero point was changed.");
		expect(note(["ok", "ok", "error:9"], 3)).toBe("No zero point was changed.");
	});
	it("does not claim to know when the answer is missing", () => {
		expect(note(["ok", "ok"], 3)).toBe("Possibly changed: Z0 in G54. Set the zero points again before you work.");
		expect(note(["ok", "ok", ""], 3)).toMatch(/^Possibly changed/);
	});
});

describe("which way the probe comes clear", () => {
	const hit = "[PRB:1.000,0.000,0.000:1]\nok";
	it("is opposite to the last probing move that touched", () => {
		expect(clearNote(["G91", "G38.2 X20 F300", "G90"], ["ok", hit, "ok"], 3)).toMatch(/still touches.*to the left \(X-\)/);
		expect(clearNote(["G91", "G38.3 Z-8 F300"], ["ok", hit], 2)).toMatch(/up \(Z\+\)/);
	});
	it("is only a hint when the answer is missing (Stop)", () => expect(clearNote(["G38.2 Y-20 F300"], [], 1)).toMatch(/^If the probe touches.*to the back/));
	it("says nothing without contact or after another move", () => {
		expect(clearNote(["G38.2 X20 F300"], ["ALARM:5"], 1)).toBe("");
		expect(clearNote(["G38.2 X20 F300", "G1 X-2 F600"], [hit, "ok"], 2)).toBe("");
		expect(clearNote(["G53 G0 X-9", "G21"], [], 1)).toBe("");
	});
});
