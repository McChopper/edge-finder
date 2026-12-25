import { describe, expect, it } from "vitest";
import { mpos } from "./frames";
import { parseProbeResponse, type ReportUnits, takeGuardReport } from "./prb";
import { bore, boss, box, type Collides, Grbl, halfPlane, plane, pocket, type V } from "../testing/virtual-grbl";
import {
	checkEffectiveDiameter,
	currentStep,
	effectiveDiameter,
	skewFromPoints,
	DEFAULT_MULTI,
	validateMulti,
	type MultiMode,
	type MultiParams,
	type Session,
	startSession,
	stepCount,
	submitResponse,
} from "./session";

// --- Driver -------------------------------------------------------------------

function run(mode: MultiMode, params: Partial<MultiParams>, world: Collides, start: V, report: ReportUnits = params.reportUnits ?? "mm") {
	const started = startSession(mode, { ...DEFAULT_MULTI, ...params });
	if (!started.ok) throw new Error(started.errors.join("; "));
	let s: Session = started.session;
	const grbl = new Grbl(world, start, report);
	const blocks: string[] = [];
	let guard = 0;
	while (s.status === "running") {
		const step = currentStep(s);
		if (!step) break;
		blocks.push(step.gcode);
		s = submitResponse(s, grbl.run(step.gcode));
		if (++guard > 20) throw new Error("state machine does not terminate");
	}
	return { s, grbl, blocks };
}

const near = (a: number | undefined, b: number, digits = 2) => expect(a).toBeCloseTo(b, digits);

// ---------------------------------------------------------------------------

describe("complete runs against virtual workpieces", () => {
	it("rectangle outside: X/Y center and Z top", () => {
		const { s, grbl, blocks } = run("rect-outside", { sizeX: 50, sizeY: 30 }, box(100, 150, 50, 80, -40), { x: 126.2, y: 64.3, z: -30 });
		expect(s.status).toBe("done");
		expect(blocks).toHaveLength(stepCount("rect-outside"));
		near(grbl.offsets[1].x, 125);
		near(grbl.offsets[1].y, 65);
		near(grbl.offsets[1].z, -40);
		near(s.results.sizeX, 50);
		near(s.results.sizeY, 30);
	});

	it("rectangle inside (pocket): X/Y center, Z untouched, lifts at the end", () => {
		const { s, grbl } = run("rect-inside", { sizeX: 60, sizeY: 40 }, pocket(0, 60, 0, 40, -10), { x: 31, y: 18.5, z: -13 });
		expect(s.status).toBe("done");
		near(grbl.offsets[1].x, 30);
		near(grbl.offsets[1].y, 20);
		expect(grbl.offsets[1].z).toBeUndefined();
		near(grbl.pos.z, -13 + DEFAULT_MULTI.finalLift);
	});

	it("bore: exact center although started off-center (chord in X)", () => {
		const { s, grbl } = run("bore", { sizeX: 20, tolerance: 1.5 }, bore(200, 100, 10, -10), { x: 200.9, y: 98.8, z: -15 });
		expect(s.status).toBe("done");
		near(grbl.offsets[1].x, 200);
		near(grbl.offsets[1].y, 100);
		near(s.results.sizeY, 20);
	});

	it("boss: exact center and top", () => {
		const { s, grbl } = run("boss", { sizeX: 30, tolerance: 1.5 }, boss(50, 50, 15, -20), { x: 50.8, y: 49.1, z: -10 });
		expect(s.status).toBe("done");
		near(grbl.offsets[1].x, 50);
		near(grbl.offsets[1].y, 50);
		near(grbl.offsets[1].z, -20);
	});

	it("z-average over a tilted plane sets Z0 to the mean height", () => {
		const world = plane(-30, 0.01, 0.005);
		const { s, grbl } = run("z-average", { spacing: 40 }, world, { x: 100, y: 100, z: -20 });
		expect(s.status).toBe("done");
		near(grbl.offsets[1].z, -30 + 1 + 0.5);
		near(s.results.zMax - s.results.zMin, 0.6);
	});

	it("single-stage probing", () => {
		const { s, grbl } = run("rect-inside", { sizeX: 60, sizeY: 40, twoStage: false }, pocket(0, 60, 0, 40, -10), { x: 30, y: 20, z: -13 });
		expect(s.status).toBe("done");
		near(grbl.offsets[1].x, 30);
		expect(s.log[0].response.match(/\[PRB/g)).toHaveLength(1);
	});

	it("writes into the chosen system (G56 = P3), not the active one", () => {
		const { grbl } = run("rect-inside", { sizeX: 60, sizeY: 40, wcs: 3 }, pocket(0, 60, 0, 40, -10), { x: 30, y: 20, z: -13 });
		expect(grbl.offsets[1]).toBeUndefined();
		near(grbl.offsets[3].x, 30);
	});
});

describe("units: program units and GRBL report units ($13) are independent", () => {
	const world = box(100, 150, 50, 80, -40);
	const start = { x: 125.5, y: 65.4, z: -30 };
	const inch: Partial<MultiParams> = {
		units: "inch", sizeX: 50 / 25.4, sizeY: 30 / 25.4, probeDiameter: 2 / 25.4, fastFeed: 6, travelFeed: 24, slowFeed: 1.2,
		retract: 2 / 25.4, searchDistance: 20 / 25.4, tolerance: 2 / 25.4, xyClearance: 5 / 25.4, probeDepth: 3 / 25.4, safeZ: 5 / 25.4,
	};
	for (const [label, params] of [
		["mm program, inch reports", { reportUnits: "inch" as const }],
		["inch program, mm reports", { ...inch, reportUnits: "mm" as const }],
		["inch program, inch reports", { ...inch, reportUnits: "inch" as const }],
	] as const) {
		it(label, () => {
			const { s, grbl, blocks } = run("rect-outside", { sizeX: 50, sizeY: 30, ...params }, world, start);
			expect(s.status).toBe("done");
			expect(blocks[0]).toContain(params.units === "inch" ? "G20" : "G21");
			near(grbl.offsets[1].x, 125, 1);
			near(grbl.offsets[1].y, 65, 1);
			near(grbl.offsets[1].z, -40, 1);
		});
	}

	it("a wrong $13 setting is detected and aborts before any zero is written", () => {
		// GRBL reports inch, session believes mm.
		const { s, grbl } = run("rect-outside", { sizeX: 50, sizeY: 30, reportUnits: "mm" }, box(100, 150, 50, 80, -40), { x: 125.5, y: 65.4, z: -30 }, "inch");
		expect(s.status).toBe("aborted");
		expect(grbl.offsets[1]).toBeUndefined();
	});
});

describe("aborts", () => {
	const start = () => {
		const r = startSession("rect-inside", { ...DEFAULT_MULTI, sizeX: 60, sizeY: 40 });
		if (!r.ok) throw new Error();
		return r.session;
	};

	it("[PRB…:0] aborts immediately and stops emitting blocks", () => {
		const s = submitResponse(start(), "[PRB:10.000,20.000,-13.000:0]\nok");
		expect(s.status).toBe("aborted");
		expect(s.error).toMatch(/without contact/);
		expect(currentStep(s)).toBeNull();
		expect(submitResponse(s, "[PRB:1.000,2.000,3.000:1]")).toBe(s);
	});
	it("ALARM aborts", () => {
		expect(submitResponse(start(), "ALARM:5").error).toMatch(/ALARM:5/);
	});
	it("error:N aborts", () => {
		expect(submitResponse(start(), "error:20").status).toBe("aborted");
	});
	it("wrong number of reports aborts", () => {
		expect(submitResponse(start(), "[PRB:28.000,20.000,-13.000:1]\nok").error).toMatch(/Expected 2/);
		expect(submitResponse(start(), "ok").status).toBe("aborted");
	});
	it("an answer from a different move (other axis changed) aborts", () => {
		let s = submitResponse(start(), "[PRB:59.000,20.000,-13.000:1]\n[PRB:59.000,20.000,-13.000:1]");
		expect(s.status).toBe("running");
		s = submitResponse(s, "[PRB:1.000,25.000,-13.000:1]\n[PRB:1.000,25.000,-13.000:1]");
		expect(s.status).toBe("aborted");
		expect(s.error).toMatch(/Y has changed/);
	});
	it("a contact beyond the search distance aborts", () => {
		let s = submitResponse(start(), "[PRB:59.000,20.000,-13.000:1]\n[PRB:59.000,20.000,-13.000:1]");
		s = submitResponse(s, "[PRB:-50.000,20.000,-13.000:1]\n[PRB:-50.000,20.000,-13.000:1]");
		expect(s.error).toMatch(/outside the search distance/);
	});
	it("measured size outside tolerance aborts (wrong workpiece)", () => {
		const { s, grbl } = run("rect-outside", { sizeX: 50, sizeY: 30 }, box(100, 154, 50, 80, -40), { x: 127, y: 65, z: -30 });
		expect(s.status).toBe("aborted");
		expect(s.error).toMatch(/Outside size X/);
		expect(grbl.offsets[1]).toBeUndefined();
	});
	it("no workpiece under the start: alarm on the first probe, nothing written", () => {
		const { s, grbl } = run("rect-outside", { sizeX: 50, sizeY: 30 }, box(100, 150, 50, 80, -40), { x: 300, y: 65, z: -30 });
		expect(s.status).toBe("aborted");
		expect(s.error).toMatch(/without contact|ALARM/);
		expect(grbl.offsets[1]).toBeUndefined();
	});
	it("invalid parameters never start a session", () => {
		const r = startSession("rect-outside", { ...DEFAULT_MULTI, xyClearance: 1, tolerance: 2 });
		expect(r.ok).toBe(false);
		expect(startSession("bore", { ...DEFAULT_MULTI, sizeX: 3 }).ok).toBe(false);
		expect(startSession("z-average", { ...DEFAULT_MULTI, searchDistance: 6 }).ok).toBe(false);
	});
});

describe("GRBL 1.1 compatibility of every emitted block", () => {
	const ALLOWED = /^(G21|G20|G94|G90|G91|G53 G0( [XYZ]-?\d+(\.\d+)?)+|G0( [XYZ]-?\d+(\.\d+)?)+|G1 [XYZ]-?\d+(\.\d+)? F\d+(\.\d+)?|G38\.2 [XYZ]-?\d+(\.\d+)? F\d+(\.\d+)?|G38\.3 ([XY]-?|Z-)\d+(\.\d+)? F\d+(\.\d+)?|G10 L2 P[0-6]( [XYZ]-?\d+(\.\d+)?)+)$/;
	const runs: Array<[MultiMode, Partial<MultiParams>, Collides, V]> = [
		["rect-outside", { sizeX: 50, sizeY: 30 }, box(100, 150, 50, 80, -40), { x: 125, y: 65, z: -30 }],
		["rect-inside", { sizeX: 60, sizeY: 40 }, pocket(0, 60, 0, 40, -10), { x: 30, y: 20, z: -13 }],
		["bore", { sizeX: 20 }, bore(0, 0, 10, -10), { x: 0, y: 0, z: -12 }],
		["boss", { sizeX: 30 }, boss(0, 0, 15, -20), { x: 0, y: 0, z: -10 }],
		["z-average", {}, plane(-30, 0, 0), { x: 0, y: 0, z: -20 }],
		["calibrate", { sizeX: 20, calibKind: "inside" }, bore(0, 0, 10, -10), { x: 0.4, y: -0.3, z: -12 }],
		["calibrate", { sizeX: 25, calibKind: "outside", calibAxis: "y" }, box(-20, 20, -12.5, 12.5, -10), { x: 0, y: 0.5, z: -5 }],
		["skew", { skewEdge: "x", skewDir: 1 }, halfPlane({ x: 0, y: 0 }, { x: 0, y: 1 }, -10), { x: 0, y: -5, z: -12 }],
	];
	for (const [mode, params, world, startPos] of runs) {
		it(`${mode}: only whitelisted GRBL 1.1 words, no variables/expressions, ASCII comments`, () => {
			const { s, blocks } = run(mode, params, world, startPos);
			expect(s.status).toBe("done");
			for (const b of blocks) {
				expect(b).toMatch(/^[\x20-\x7e\n]*$/);
				expect(b).not.toMatch(/[#[\]]|\bO\d/);
				const codes = b.split("\n").map((l) => l.replace(/\(.*?\)/g, "").trim()).filter(Boolean);
				for (const code of codes) expect(code).toMatch(ALLOWED);
				// G38.3 only as the guarded skew offset or the guarded plunge beside the part, always followed by the G38.2 probe of the same block
				const g3 = codes.findIndex((c) => c.startsWith("G38.3"));
				if (g3 >= 0) {
					expect(codes[g3]).toMatch(mode === "skew" ? /^G38\.3 [XY]/ : /^G38\.3 Z-/);
					expect(codes.slice(g3 + 1).some((c) => c.startsWith("G38.2"))).toBe(true);
				}
			}
		});
	}
});

describe("PRB parser", () => {
	it("reads machine coordinates and converts inch reports to mm", () => {
		const r = parseProbeResponse("ok\n[PRB:1.0000,-2.5000,0.1000:1]\nok", "inch");
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		near(r.reports[0].pos.x, 25.4, 6);
		near(r.reports[0].pos.y, -63.5, 6);
	});
	it("ignores ok, status reports and blank lines", () => {
		const r = parseProbeResponse("<Idle|MPos:0.000,0.000,0.000|FS:0,0>\n\nok\n[PRB:0.000,0.000,-5.123:1]", "mm");
		expect(r.ok && r.reports.length).toBe(1);
	});
	it("rejects malformed PRB lines", () => {
		expect(parseProbeResponse("[PRB:1,2:1]", "mm").ok).toBe(false);
		expect(parseProbeResponse("[PRB:a,b,c:1]", "mm").ok).toBe(false);
		expect(parseProbeResponse("[PRB:1,2,3,4,5,6,7:1]", "mm").ok).toBe(false);
		expect(parseProbeResponse("[PRB:1,2,3,:1]", "mm").ok).toBe(false);
	});
	it("accepts multi-axis builds and ignores axes after Z", () => {
		const r = parseProbeResponse("ok\n[PRB:163.895,-139.600,-9.100,0.000:1]\nok", "mm");
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.reports[0].pos).toEqual(mpos(163.895, -139.6, -9.1));
		const six = parseProbeResponse("[PRB:1.0000,2.0000,3.0000,4.0000,5.0000,6.0000:1]", "inch");
		expect(six.ok && six.reports[0].pos.z).toBeCloseTo(76.2, 6);
	});
	it("still aborts a 4-axis report without contact", () => {
		expect(parseProbeResponse("[PRB:163.895,-139.600,-9.100,0.000:0]", "mm").ok).toBe(false);
	});
	it("reads a 4-axis guard report of the G38.3 offset move", () => {
		const g = takeGuardReport("[PRB:10.000,20.000,-5.000,0.000:0]\n[PRB:12.000,20.000,-5.000,0.000:1]\nok", "mm");
		expect(g.error).toBeUndefined();
		expect(g.pos).toEqual(mpos(10, 20, -5));
		const hit = takeGuardReport("[PRB:10.000,20.000,-5.000,0.000:1]\nok", "mm");
		expect(hit.error).toMatch(/G38\.3/);
	});
});

describe("safety: no machine I/O in src/probe", () => {
	it("does not import the SDK", async () => {
		const { readFileSync, readdirSync } = await import("node:fs");
		const dir = new URL("./", import.meta.url);
		for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))) {
			expect(readFileSync(new URL(f, dir), "utf8")).not.toMatch(/gsender-plugin-sdk/);
		}
	});
});

// ---------------------------------------------------------------------------
// v0.3: effective probe diameter (D_eff) and skew measurement
// ---------------------------------------------------------------------------

const deg = (a: number) => (a * Math.PI) / 180;

describe("D_eff math", () => {
	it("inside reference: D_eff = D_ref - W", () => {
		const r = effectiveDiameter("inside", 20, 9.05, -9.05);
		expect(r.w).toBeCloseTo(18.1, 9);
		expect(r.dEff).toBeCloseTo(1.9, 9);
	});
	it("outside reference: D_eff = W - D_ref, independent of point order", () => {
		expect(effectiveDiameter("outside", 25, 13.95, -13.95).dEff).toBeCloseTo(2.9, 9);
		expect(effectiveDiameter("outside", 25, -13.95, 13.95).dEff).toBeCloseTo(2.9, 9);
	});
	it("plausibility: <= 0 is an error, strong deviation from nominal a warning", () => {
		expect(checkEffectiveDiameter(0, 2).error).toBeDefined();
		expect(checkEffectiveDiameter(-0.5, 2).error).toBeDefined();
		expect(checkEffectiveDiameter(Number.NaN, 2).error).toBeDefined();
		expect(checkEffectiveDiameter(1.5, 2).warning).toMatch(/25\.0 %/);
		expect(checkEffectiveDiameter(1.95, 2)).toEqual({});
	});
});

describe("skew math", () => {
	it("edge along X tilted 1° counter-clockwise", () => {
		const r = skewFromPoints("x", { x: 10, y: 5 }, { x: 110, y: 5 + 100 * Math.tan(deg(1)) }, 300);
		expect(r.angleDeg).toBeCloseTo(1, 9);
		expect(r.rotation).toBe("ccw");
		expect(r.along).toBeCloseTo(100, 9);
		expect(r.acrossAxis).toBe("y");
		expect(r.refShift).toBeCloseTo(300 * Math.tan(deg(1)), 9);
	});
	it("sign does not depend on the offset direction", () => {
		const a = skewFromPoints("x", { x: 0, y: 0 }, { x: 50, y: -0.5 });
		const b = skewFromPoints("x", { x: 50, y: -0.5 }, { x: 0, y: 0 });
		expect(a.angleDeg).toBeCloseTo(b.angleDeg, 12);
		expect(a.rotation).toBe("cw");
		expect(a.refShift).toBe(0); // no L_ref
	});
	it("edge along Y: counter-clockwise moves the +Y end towards X-", () => {
		const t = Math.tan(deg(2));
		const r = skewFromPoints("y", { x: 0, y: 0 }, { x: -80 * t, y: 80 }, 200);
		expect(r.angleDeg).toBeCloseTo(2, 9);
		expect(r.rotation).toBe("ccw");
		expect(r.acrossAxis).toBe("x");
		expect(r.refShift).toBeCloseTo(-200 * t, 9);
	});
	it("straight edge gives 0°", () => {
		expect(skewFromPoints("y", { x: 3, y: 0 }, { x: 3, y: 40 }).rotation).toBe("none");
	});
});

describe("D_eff calibration runs (virtual GRBL, real ball smaller than nominal)", () => {
	const R_REAL = 0.95; // nominal 2 mm, effective 1.9 mm
	it("ring gauge (inside), centering on Y first, measured in X, started off-center", () => {
		const { s, grbl, blocks } = run("calibrate", { sizeX: 20, calibKind: "inside", calibAxis: "x" }, bore(100, 50, 10, -10, R_REAL), { x: 101.2, y: 49.1, z: -14 });
		expect(s.status).toBe("done");
		expect(blocks).toHaveLength(stepCount("calibrate", { ...DEFAULT_MULTI, calibKind: "inside", calibCenter: true }));
		near(s.results.dEff, 1.9, 2);
		expect(Math.abs(s.results.dEff - 1.9)).toBeLessThan(0.003);
		expect(Object.keys(grbl.offsets)).toHaveLength(0); // nothing written
		expect(blocks.join("\n")).not.toMatch(/G10/);
		near(grbl.pos.z, -14 + DEFAULT_MULTI.finalLift);
	});
	it("without centering an off-center bore gives a chord: D_eff too large (documented limitation)", () => {
		const { s } = run("calibrate", { sizeX: 20, calibKind: "inside", calibCenter: false }, bore(0, 0, 10, -10, R_REAL), { x: 0, y: 1.5, z: -12 });
		expect(s.status).toBe("done");
		expect(s.results.dEff).toBeGreaterThan(1.9 + 0.05);
	});
	it("gauge block (outside), measured in Y", () => {
		const { s, grbl } = run("calibrate", { sizeX: 25, calibKind: "outside", calibAxis: "y" }, box(-20, 20, -12.5, 12.5, -10, R_REAL), { x: 3, y: 0.8, z: -2 });
		expect(s.status).toBe("done");
		expect(Math.abs(s.results.dEff - 1.9)).toBeLessThan(0.003);
		expect(Object.keys(grbl.offsets)).toHaveLength(0);
	});
	it("inside/outside mixed up: W does not match, aborts", () => {
		const { s } = run("calibrate", { sizeX: 20, calibKind: "outside" }, bore(0, 0, 10, -10, R_REAL), { x: 0, y: 0, z: 5 });
		expect(s.status).toBe("aborted");
	});
	it("warns when D_eff deviates strongly from nominal (tolerance allows it)", () => {
		const { s } = run("calibrate", { sizeX: 20, calibKind: "inside", tolerance: 2 }, bore(0, 0, 10, -10, 0.7), { x: 0, y: 0, z: -12 });
		expect(s.status).toBe("done");
		expect(s.warnings.join(" ")).toMatch(/deviates/);
	});
	it("inch program, inch reports", () => {
		const k = 25.4;
		const { s } = run(
			"calibrate",
			{ units: "inch", reportUnits: "inch", sizeX: 20 / k, probeDiameter: 2 / k, retract: 2 / k, tolerance: 2 / k, fastFeed: 6, travelFeed: 24, slowFeed: 1, finalLift: 0.2 },
			bore(0, 0, 10, -10, R_REAL),
			{ x: 0.3, y: 0.2, z: -12 },
		);
		expect(s.status).toBe("done");
		expect(Math.abs(s.results.dEff - 1.9)).toBeLessThan(0.01); // mm internally
	});
});

describe("skew runs (virtual GRBL, tilted wall)", () => {
	const wallX = (theta: number) => halfPlane({ x: 0, y: 0 }, { x: -Math.sin(deg(theta)), y: Math.cos(deg(theta)) }, -10);
	it("edge along X, probe Y+, offset X+: 0.5° CCW, offset on L_ref", () => {
		const { s, grbl, blocks } = run("skew", { skewEdge: "x", skewDir: 1, skewOffsetDir: 1, skewLength: 80, skewRef: 400, xyClearance: 5, tolerance: 1 }, wallX(0.5), { x: 0, y: -4, z: -12 });
		expect(s.status).toBe("done");
		expect(blocks).toHaveLength(3);
		near(s.results.angleDeg, 0.5, 3);
		near(s.results.refShift, 400 * Math.tan(deg(0.5)), 2);
		expect(Object.keys(grbl.offsets)).toHaveLength(0);
		// probe radius cancels: the result does not depend on the probe diameter setting
		const other = run("skew", { skewEdge: "x", skewDir: 1, skewLength: 80, xyClearance: 5, tolerance: 1, probeDiameter: 6 }, wallX(0.5), { x: 0, y: -4, z: -12 });
		near(other.s.results.angleDeg, s.results.angleDeg, 4);
	});
	it("offset X- gives the same angle", () => {
		const { s } = run("skew", { skewEdge: "x", skewDir: 1, skewOffsetDir: -1, skewLength: 60, xyClearance: 5, tolerance: 1 }, wallX(-0.3), { x: 30, y: -3, z: -12 });
		expect(s.status).toBe("done");
		near(s.results.angleDeg, -0.3, 3);
	});
	it("edge along Y, probe X-: CW tilt", () => {
		const t = deg(-0.8);
		// line through (10,0) along (-sin t, cos t); material on the X- side
		const world = halfPlane({ x: 10, y: 0 }, { x: -Math.cos(t), y: -Math.sin(t) }, -10);
		const { s } = run("skew", { skewEdge: "y", skewDir: -1, skewOffsetDir: 1, skewLength: 50, xyClearance: 5, tolerance: 1 }, world, { x: 15, y: 0, z: -12 });
		expect(s.status).toBe("done");
		near(s.results.angleDeg, -0.8, 3);
	});
	it("edge running away by more than the tolerance: no contact within the search → ALARM:5 → abort", () => {
		const { s } = run("skew", { skewEdge: "x", skewDir: 1, skewLength: 100, xyClearance: 5, tolerance: 0.5 }, wallX(3), { x: 0, y: -4, z: -12 });
		expect(s.status).toBe("aborted");
	});
	it("edge coming closer than the back-off distance: the guarded G38.3 offset stops on contact, no collision, abort", () => {
		const { s, grbl, blocks } = run("skew", { skewEdge: "x", skewDir: 1, skewLength: 100, xyClearance: 5, tolerance: 0.5 }, wallX(-3), { x: 0, y: -4, z: -12 });
		expect(s.status).toBe("aborted");
		expect(s.error).toMatch(/G38\.3/);
		expect(blocks).toHaveLength(2);
		expect(grbl.alarm).toBe(false); // G38.3 stops without alarm; the session refuses to continue
	});
	it("guarded offset: [PRB:…:0] of G38.3 is accepted and must end at the planned point", () => {
		const started = startSession("skew", { ...DEFAULT_MULTI, skewEdge: "x", skewDir: 1, skewLength: 50 });
		if (!started.ok) throw new Error("start");
		let s = submitResponse(started.session, "[PRB:0.000,-1.000,-5.000:1]\nok\n[PRB:0.000,-1.000,-5.000:1]\nok");
		const step = currentStep(s);
		expect(step?.guardReports).toBe(1);
		// The guarded offset may touch the edge, so it runs at the fast probing feed, not the travel feed.
		expect(step?.gcode).toMatch(new RegExp(`^G38\\.3 X50 F${DEFAULT_MULTI.fastFeed}$`, "m"));
		// wrong end point of the offset move
		expect(submitResponse(s, "[PRB:40.000,-6.000,-5.000:0]\n[PRB:50.000,-0.500,-5.000:1]\n[PRB:50.000,-0.500,-5.000:1]").status).toBe("aborted");
		// missing guard report
		expect(submitResponse(s, "[PRB:50.000,-0.500,-5.000:1]\n[PRB:50.000,-0.500,-5.000:1]").status).toBe("aborted");
		s = submitResponse(s, "ok\n[PRB:50.000,-6.000,-5.000:0]\nok\n[PRB:50.000,-0.500,-5.000:1]\nok\n[PRB:50.000,-0.500,-5.000:1]\nok");
		expect(s.status).toBe("running");
		expect(s.results.angleDeg).toBeCloseTo((Math.atan2(0.5, 50) * 180) / Math.PI, 9);
	});
	it("retract after each contact is G1 at the travel feed (two-stage)", () => {
		const { blocks } = run("skew", { skewEdge: "x", skewDir: 1, xyClearance: 5, tolerance: 1 }, wallX(0), { x: 0, y: -4, z: -12 });
		for (const b of blocks.slice(0, 2)) {
			const lines = b.split("\n");
			const i = lines.findIndex((l) => l.startsWith("G38.2"));
			expect(lines[i + 1]).toMatch(new RegExp(`^G1 Y-2 F${DEFAULT_MULTI.travelFeed}$`));
		}
	});
});

describe("inside modes: start anywhere inside, not only near the center", () => {
	it("bore D20 started 6 mm left of the center (more than 2× tolerance) finds the wall and the center", () => {
		const { s, grbl, blocks } = run("bore", { sizeX: 20 }, bore(0, 0, 10, -10), { x: -6, y: 0.5, z: -12 });
		expect(s.status).toBe("done");
		near(grbl.offsets[1].x as number, 0, 3);
		near(grbl.offsets[1].y as number, 0, 3);
		// From anywhere inside: free diameter + 2× tolerance.
		expect(blocks[0]).toMatch(/^G38\.2 X22 F/m);
	});
	it("bore D40 from the center: first search reaches across the bore", () => {
		const { s, blocks } = run("bore", { sizeX: 40 }, bore(0, 0, 20, -10), { x: 0, y: 0, z: -12 });
		expect(s.status).toBe("done");
		expect(blocks[0]).toMatch(/^G38\.2 X42 F/m);
	});
	it("bore D40 started far off-center in X and Y: center and diameter still exact", () => {
		for (const start of [{ x: 8, y: -9 }, { x: -12, y: 10 }, { x: 0, y: 14 }]) {
			const { s, grbl } = run("bore", { sizeX: 40 }, bore(0, 0, 20, -10), { ...start, z: -12 });
			expect(s.status).toBe("done");
			near(grbl.offsets[1].x as number, 0, 3);
			near(grbl.offsets[1].y as number, 0, 3);
			near(s.results.sizeY, 40, 2);
		}
	});
	it("bore: wrong nominal diameter is still caught by the full diameter through the center", () => {
		// Real bore D30, entered D40: the X chord passes the loose check, Y through the center fails.
		const { s, grbl } = run("bore", { sizeX: 40, tolerance: 2 }, bore(0, 0, 15, -10), { x: 0, y: 0, z: -12 });
		expect(s.status).toBe("aborted");
		expect(grbl.offsets[1]).toBeUndefined();
	});
	it("bore: start too close to the wall in Y (chord below half the diameter) aborts", () => {
		const { s } = run("bore", { sizeX: 40 }, bore(0, 0, 20, -10), { x: 0, y: 18, z: -12 });
		expect(s.status).toBe("aborted");
		expect(s.error).toMatch(/Chord X/);
	});
	it("rectangle inside 60×40 started near the front left corner", () => {
		const { s, grbl } = run("rect-inside", { sizeX: 60, sizeY: 40 }, pocket(0, 60, 0, 40, -10), { x: 8, y: 7, z: -13 });
		expect(s.status).toBe("done");
		near(grbl.offsets[1].x as number, 30, 3);
		near(grbl.offsets[1].y as number, 20, 3);
	});
	it("D_eff calibration in a ring gauge started off-center", () => {
		const { s } = run("calibrate", { sizeX: 20, calibKind: "inside" }, bore(0, 0, 10, -10), { x: 5, y: -5, z: -12 });
		expect(s.status).toBe("done");
	});
});

describe("end position: the probe ends on the new X/Y zero", () => {
	const runs: Array<[MultiMode, Partial<MultiParams>, Collides, V]> = [
		["rect-outside", { sizeX: 50, sizeY: 30 }, box(100, 150, 50, 80, -40), { x: 126.2, y: 64.3, z: -30 }],
		["rect-inside", { sizeX: 60, sizeY: 40 }, pocket(0, 60, 0, 40, -10), { x: 31, y: 19, z: -13 }],
		["bore", { sizeX: 20 }, bore(0, 0, 10, -10), { x: 0.6, y: -0.4, z: -12 }],
		["boss", { sizeX: 30 }, boss(0, 0, 15, -20), { x: 0.5, y: 0.7, z: -10 }],
	];
	for (const [mode, params, world, start] of runs) {
		it(`${mode}`, () => {
			const { s, grbl } = run(mode, params, world, start);
			expect(s.status).toBe("done");
			near(grbl.pos.x, grbl.offsets[1].x as number, 3);
			near(grbl.pos.y, grbl.offsets[1].y as number, 3);
		});
	}
});

describe("feeds: probe slowly, position at the travel feed", () => {
	const feeds = { fastFeed: 250, slowFeed: 40, travelFeed: 700 };
	const runs: Array<[MultiMode, Partial<MultiParams>, Collides, V]> = [
		["rect-outside", { sizeX: 50, sizeY: 30 }, box(100, 150, 50, 80, -40), { x: 125, y: 65, z: -30 }],
		["rect-inside", { sizeX: 60, sizeY: 40 }, pocket(0, 60, 0, 40, -10), { x: 30, y: 20, z: -13 }],
		["bore", { sizeX: 20 }, bore(0, 0, 10, -10), { x: 0, y: 0, z: -12 }],
		["boss", { sizeX: 30 }, boss(0, 0, 15, -20), { x: 0, y: 0, z: -10 }],
		["z-average", {}, plane(-30, 0, 0), { x: 0, y: 0, z: -20 }],
		["calibrate", { sizeX: 20, calibKind: "inside" }, bore(0, 0, 10, -10), { x: 0.4, y: -0.3, z: -12 }],
		["skew", { skewEdge: "x", skewDir: 1 }, halfPlane({ x: 0, y: 0 }, { x: 0, y: 1 }, -10), { x: 0, y: -5, z: -12 }],
	];
	for (const [mode, params, world, start] of runs) {
		it(`${mode}: G38.2 only at the probing feeds, every G1 at the travel feed`, () => {
			const { s, blocks } = run(mode, { ...params, ...feeds }, world, start);
			expect(s.status).toBe("done");
			const lines = blocks.join("\n").split("\n");
			const probes = lines.filter((l) => l.startsWith("G38.2"));
			expect(probes.length).toBeGreaterThan(0);
			// Two-stage: first touch fast, second touch slow, alternating.
			probes.forEach((l, i) => expect(l).toMatch(new RegExp(` F${i % 2 === 0 ? feeds.fastFeed : feeds.slowFeed}$`)));
			const g1 = lines.filter((x) => /^(G53 )?G1 /.test(x));
			expect(g1.length).toBeGreaterThan(0);
			for (const l of g1) expect(l).toMatch(new RegExp(` F${feeds.travelFeed}$`));
			for (const l of lines.filter((x) => x.startsWith("G38.3"))) expect(l).toMatch(new RegExp(` F${feeds.fastFeed}$`));
		});
	}
	it("validates the travel feed", () => {
		for (const travelFeed of [0, -1, Number.NaN, 5000]) {
			expect(startSession("bore", { ...DEFAULT_MULTI, travelFeed }).ok).toBe(false);
		}
	});
});

describe("plausibility limits", () => {
	it("refuses a plunge depth or a probe diameter that is almost certainly a typo", () => {
		expect(validateMulti("boss", { ...DEFAULT_MULTI, probeDepth: 60 }).join()).toMatch(/Probing depth is implausibly large \(max\. 20 mm\)/);
		expect(validateMulti("bore", { ...DEFAULT_MULTI, probeDiameter: 12 }).join()).toMatch(/Probe diameter is implausibly large \(max\. 10 mm\)/);
	});
});

describe("operator mistakes must not crash the probe", () => {
	it("wrong size or start off the center: the plunge stops on the part, abort, nothing written", () => {
		for (const [mode, params, world, start] of [
			["boss", { sizeX: 30 }, boss(0, 0, 25, -10), { x: 0, y: 0, z: -2 }],
			["boss", { sizeX: 50 }, boss(0, 0, 25, -10), { x: 9, y: 0, z: -2 }],
			["rect-outside", { sizeX: 50, sizeY: 30 }, box(-25, 25, -15, 15, -10), { x: 9, y: 0, z: -2 }],
			["calibrate", { sizeX: 30, calibKind: "outside" }, box(-25, 25, -25, 25, -10), { x: 0, y: 0, z: -2 }],
		] as Array<[MultiMode, Partial<MultiParams>, Collides, V]>) {
			const { s, grbl } = run(mode, params, world, start); // the simulator throws on a collision
			expect(s.status).toBe("aborted");
			expect(s.error).toMatch(/moving down beside it/);
			expect(grbl.offsets).toEqual({});
		}
	});
	it("wrong report units ($13) are recognised at the first contact, both ways, before any computed move", () => {
		const world = boss(0, 0, 25, -10);
		for (const [set, real] of [["inch", "mm"], ["mm", "inch"]] as const) {
			const { s, blocks } = run("boss", { sizeX: 50, reportUnits: set }, world, { x: 0, y: 0, z: -2 }, real);
			expect(s.error).toMatch(new RegExp(`reports positions in ${real}`));
			expect(blocks).toHaveLength(1);
		}
	});
	it("small bore: the retract never reaches the opposite wall, also from an off-center start", () => {
		for (const x of [-1.7, 0, 1.7]) {
			const { s, grbl } = run("bore", { sizeX: 6, tolerance: 0.5, retract: 2 }, bore(0, 0, 3, -10), { x: 0, y: x, z: -13 });
			expect(s.status, s.error).toBe("done");
			near(grbl.offsets[1].x, 0);
			near(grbl.offsets[1].y, 0);
		}
	});
	it("surface average: the travel height must clear the tolerance", () => {
		expect(validateMulti("z-average", { ...DEFAULT_MULTI, safeZ: 1.5, tolerance: 2 }).join(" ")).toMatch(/Travel height must be greater/);
	});
});
