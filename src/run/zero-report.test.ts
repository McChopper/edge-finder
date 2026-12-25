import { describe, expect, it } from "vitest";
import { DEFAULT_PARAMS, generate } from "../gcode/generate";
import type { Operation } from "../gcode/types";
import { sendableLines } from "./executor";
import { multiPlaces, singlePlaces, zeroLines, zeroReport, zeroSummary } from "./zero-report";

const report = (op: Operation, wcs: 0 | 2 = 0, active?: string) => {
	const res = generate(op, { ...DEFAULT_PARAMS, wcs });
	return zeroReport(sendableLines(res.gcode), active);
};

describe("zero point confirmation", () => {
	it("names exactly the axes every single program writes, each with its place", () => {
		const cases: Array<[Operation, string[]]> = [
			[{ kind: "edge", direction: "X+" }, ["X0: left edge", "Y, Z: not changed"]],
			[{ kind: "edge", direction: "X-" }, ["X0: right edge", "Y, Z: not changed"]],
			[{ kind: "edge", direction: "Y+" }, ["Y0: front edge", "X, Z: not changed"]],
			[{ kind: "edge", direction: "Y-" }, ["Y0: back edge", "X, Z: not changed"]],
			[{ kind: "z" }, ["Z0: workpiece surface", "X, Y: not changed"]],
			[{ kind: "outside-edge", direction: "Y-" }, ["Y0: back edge", "Z0: workpiece surface", "X: not changed"]],
			[{ kind: "outside-corner", corner: "front-right" }, ["X0: right edge", "Y0: front edge", "Z0: workpiece surface"]],
			[{ kind: "inside-corner", corner: "back-left" }, ["X0: left wall", "Y0: back wall", "Z: not changed"]],
		];
		for (const [op, lines] of cases) {
			const r = report(op);
			expect(r).not.toBeNull();
			expect(zeroLines(r!, singlePlaces(op))).toEqual(lines);
		}
	});

	it("names the coordinate system: chosen, active, or unknown", () => {
		expect(report({ kind: "z" }, 2, "G54")?.system).toBe("G55");
		expect(report({ kind: "z" }, 0, "G57")?.system).toBe("G57");
		expect(report({ kind: "z" }, 0)?.system).toBe("the active coordinate system");
		expect(report({ kind: "z" }, 0, "nonsense")?.system).toBe("the active coordinate system");
		expect(zeroSummary(report({ kind: "outside-corner", corner: "front-left" }, 2)!)).toBe("X0 Y0 Z0 set in G55");
	});

	it("reads the G10 L2 line of a multi-step sequence and reports nothing without one", () => {
		const r = zeroReport(["G90", "G10 L2 P1 X-120.5 Y-80.25"])!;
		expect(zeroSummary(r)).toBe("X0 Y0 set in G54");
		expect(zeroLines(r, multiPlaces("bore"))).toEqual(["X0: center of the bore", "Y0: center of the bore", "Z: not changed"]);
		expect(zeroReport(["G91", "G0 Z5", "G90"])).toBeNull();
	});
});
