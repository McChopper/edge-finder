// Multi-step probing as a state machine for classic GRBL 1.1.
//
// GRBL 1.1 has no variables, parameters (#5061…) or expressions, so a
// center/average cannot be computed in G-code. Instead:
//   1. each step emits ONE short block (positioning + one G38.2 probe),
//   2. the operator runs it and feeds GRBL's answer back ([PRB:x,y,z:1]),
//   3. this module parses it, checks it, computes in TypeScript and emits the
//      next block. Any :0 / ALARM / error / implausible answer aborts.
//
// Frames: everything here is machine coordinates (MPos, see frames.ts).
// Computed points are reached with G53 only; the result is written with
// G10 L2, whose value IS the machine position of the new zero.
// Internal unit is always mm; conversion happens only when text is emitted
// (program units) or parsed (GRBL report units, $13).

import { fmt, LIMITS_MM } from "../gcode/generate";
import type { Units, Wcs } from "../gcode/types";
import { type MPos, mpos, withAxis } from "./frames";
import { parseProbeResponse, type ProbeReport, type ReportUnits, takeGuardReport, unitsOfReport } from "./prb";

export type MultiMode = "rect-outside" | "rect-inside" | "bore" | "boss" | "z-average" | "calibrate" | "skew";

/** D_eff calibration: inside reference (ring gauge, bore) or outside reference (gauge block). */
export type CalibKind = "inside" | "outside";
export type PlaneAxis = "x" | "y";

export const MODE_LABEL: Record<MultiMode, string> = {
	"rect-outside": "Rectangle outside (4 sides)",
	"rect-inside": "Rectangle inside / pocket (4 sides)",
	bore: "Bore (center inside)",
	boss: "Boss (center outside)",
	"z-average": "Z surface average (5 points)",
	calibrate: "Calibrate ball diameter D_eff",
	skew: "Measure skew / angle",
};

export interface MultiParams {
	/** Units of the entered values and of the emitted G-code (G21/G20). */
	units: Units;
	/** Units GRBL uses in [PRB:…] reports: $13=0 → mm, $13=1 → inch. */
	reportUnits: ReportUnits;
	probeDiameter: number;
	/** Feed of the first (fast) search and of the guarded G38.3 moves (offset, plunge). */
	fastFeed: number;
	/** Feed for G1 moves: back-off between the two touches. */
	travelFeed: number;
	slowFeed: number;
	twoStage: boolean;
	retract: number;
	/** First Z probe search distance (outside modes, z-average). */
	searchDistance: number;
	/** Nominal size in X (rectangles) or nominal diameter (bore, boss). */
	sizeX: number;
	/** Nominal size in Y (rectangles only). */
	sizeY: number;
	/** Allowed deviation of start position / measured size from nominal. */
	tolerance: number;
	xyClearance: number;
	probeDepth: number;
	/** Safe height above the surface (outside), travel height (z-average). */
	safeZ: number;
	/** Outside modes: also write Z0 on the top surface. */
	setZ: boolean;
	/** z-average: side length of the square whose corners are probed. */
	spacing: number;
	/** Inside modes: relative Z lift after the last step (0 = none). */
	finalLift: number;
	wcs: Wcs;
	/** calibrate: reference is an inside size (D_eff = D_ref - W) or an outside size (D_eff = W - D_ref). sizeX = D_ref. */
	calibKind: CalibKind;
	/** calibrate: axis along which the two opposite points are probed. */
	calibAxis: PlaneAxis;
	/** calibrate inside: first center on the cross axis (ring gauge / bore), so the measuring axis runs through the center. */
	calibCenter: boolean;
	/** skew: the edge runs along this axis; it is probed across it (edge X → probe Y±, edge Y → probe X±). */
	skewEdge: PlaneAxis;
	/** skew: probing direction across the edge (+1 = Y+ / X+). */
	skewDir: 1 | -1;
	/** skew: direction of the parallel offset along the edge (+1 = X+ / Y+). */
	skewOffsetDir: 1 | -1;
	/** skew: distance L between the two points along the edge. */
	skewLength: number;
	/** skew: optional reference length L_ref for the offset (0 = none). */
	skewRef: number;
}

export const DEFAULT_MULTI: MultiParams = {
	units: "mm",
	reportUnits: "mm",
	probeDiameter: 2,
	fastFeed: 300,
	travelFeed: 600,
	slowFeed: 30,
	twoStage: true,
	retract: 2,
	searchDistance: 20,
	sizeX: 50,
	sizeY: 30,
	tolerance: 2,
	xyClearance: 5,
	probeDepth: 3,
	safeZ: 5,
	setZ: true,
	spacing: 40,
	finalLift: 5,
	wcs: 0,
	calibKind: "inside",
	calibAxis: "x",
	calibCenter: true,
	skewEdge: "x",
	skewDir: 1,
	skewOffsetDir: 1,
	skewLength: 50,
	skewRef: 0,
};

// ---------------------------------------------------------------------------
// Pure measurement math (all mm, machine coordinates of the probe center)
// ---------------------------------------------------------------------------

/**
 * Effective probe (ball) diameter from two opposite contacts on one axis.
 * W = |p2 - p1| is the distance of the probe CENTER positions.
 *   inside reference (bore / ring gauge):   D_eff = D_ref - W
 *   outside reference (gauge block):        D_eff = W - D_ref
 */
export function effectiveDiameter(kind: CalibKind, dRef: number, p1: number, p2: number): { w: number; dEff: number } {
	const w = Math.abs(p2 - p1);
	return { w, dEff: kind === "inside" ? dRef - w : w - dRef };
}

/** Plausibility of a calibrated diameter. Error → the value must not be used; warning → check before using it. */
export function checkEffectiveDiameter(dEff: number, nominal: number): { error?: string; warning?: string } {
	if (!Number.isFinite(dEff) || dEff <= 0) {
		return { error: "Effective diameter is 0 or less – check the reference size, inside/outside or the answer. Aborted." };
	}
	const dev = Math.abs(dEff - nominal);
	if (nominal > 0 && dev > 0.1 * nominal) {
		return { warning: `Effective diameter deviates by ${(100 * dev / nominal).toFixed(1)} % from the nominal value – check the reference size and the probe before you use it.` };
	}
	return {};
}

export interface SkewResult {
	/** Angle of the edge against the machine axis in degrees. Positive = counter-clockwise (top view, X right, Y back). */
	angleDeg: number;
	rotation: "ccw" | "cw" | "none";
	/** Measured distance along the edge (≈ L). */
	along: number;
	/** Offset across the edge between the points, in the machine axis across the edge (Y for edge X, X for edge Y). */
	across: number;
	/** Offset over L_ref in the axis across the edge (signed machine direction); 0 when no L_ref. */
	refShift: number;
	/** Machine axis of `across` / `refShift`. */
	acrossAxis: PlaneAxis;
}

/**
 * Edge angle from two contacts probed from the same side. The probe radius
 * cancels because both contacts are offset by it in the same direction.
 */
export function skewFromPoints(edge: PlaneAxis, p1: { x: number; y: number }, p2: { x: number; y: number }, lRef = 0): SkewResult {
	let dx = p2.x - p1.x;
	let dy = p2.y - p1.y;
	// Orient the edge vector toward + along its axis, so the sign does not depend on the offset direction.
	if ((edge === "x" ? dx : dy) < 0) {
		dx = -dx;
		dy = -dy;
	}
	// Angle that rotates the machine axis (+X or +Y) onto the edge; CCW positive.
	const rad = edge === "x" ? Math.atan2(dy, dx) : Math.atan2(-dx, dy);
	const angleDeg = (rad * 180) / Math.PI;
	const t = Math.tan(rad);
	return {
		angleDeg,
		rotation: Math.abs(angleDeg) < 1e-9 ? "none" : angleDeg > 0 ? "ccw" : "cw",
		along: edge === "x" ? dx : dy,
		across: edge === "x" ? dy : dx,
		refShift: lRef > 0 ? (edge === "x" ? lRef * t : -lRef * t) : 0,
		acrossAxis: edge === "x" ? "y" : "x",
	};
}

type Axis = "x" | "y" | "z";
type Sign = 1 | -1;

/** Tolerance for "the machine did not move on this axis" (GRBL reports 3 decimals). */
const EPS = 0.01;

interface ProbeSpec {
	axis: Axis;
	sign: Sign;
	/** Search distance in mm. */
	search: number;
	/** Machine position the probe move starts from; null when not known yet (first step). */
	from: MPos | null;
	/** Name under which the contact is stored. */
	key: string;
}

interface StepDef {
	title: string;
	/**
	 * Guarded positioning move after `moves`: G91 G38.3 by `dist` (mm, signed) on `axis`.
	 * Must reach its end WITHOUT contact ([PRB:…:0]); a contact ([PRB:…:1]) aborts.
	 */
	guard?: { axis: Axis; dist: number };
	/** Moves before the probe (or the whole step when there is no probe). mm, machine coordinates. */
	moves: Move[];
	probe?: ProbeSpec;
	/** Final step: G10 L2 values in mm (machine coordinates of the new zero). */
	setZero?: { x?: number; y?: number; z?: number };
	liftAfter?: number;
}

type Move = { kind: "G0"; to: MPos; axes: Axis[] };

export interface StepView {
	index: number;
	total: number;
	title: string;
	gcode: string;
	/** Number of [PRB:…:1] lines (G38.2) GRBL will print for this block. */
	expectedReports: number;
	/** 1 when the block contains a guarded G38.3 move, whose report must be [PRB:…:0]. */
	guardReports: number;
}

export interface LogEntry {
	title: string;
	gcode: string;
	response: string;
	note: string;
}

export interface Session {
	readonly mode: MultiMode;
	readonly params: MultiParams;
	readonly stepIndex: number;
	readonly contacts: Readonly<Record<string, MPos>>;
	/** Computed values in mm (machine coordinates for positions). */
	readonly results: Readonly<Record<string, number>>;
	readonly status: "running" | "done" | "aborted";
	readonly error?: string;
	readonly warnings: readonly string[];
	readonly log: readonly LogEntry[];
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function validateMulti(mode: MultiMode, p: MultiParams): string[] {
	const e: string[] = [];
	const k = p.units === "mm" ? 1 : 1 / 25.4;
	const u = p.units === "mm" ? "mm" : "in";
	const finite = (v: number, name: string) => {
		if (typeof v !== "number" || !Number.isFinite(v)) {
			e.push(`${name}: not a valid number.`);
			return false;
		}
		return true;
	};
	const positive = (v: number, name: string) => {
		if (finite(v, name) && v <= 0) e.push(`${name} must be greater than 0.`);
	};

	/** Positive and inside the plausible range (limits in mm). */
	const within = (v: number, name: string, min: number, max: number) => {
		const before = e.length;
		positive(v, name);
		if (e.length > before) return;
		if (v < min * k) e.push(`${name} is too small (min. ${fmt(min * k, p.units)} ${u}).`);
		if (v > max * k) e.push(`${name} is implausibly large (max. ${fmt(max * k, p.units)} ${u}).`);
	};

	const calib = mode === "calibrate";
	const xy = mode !== "z-average";
	const sized = mode !== "z-average" && mode !== "skew";
	const outside = mode === "rect-outside" || mode === "boss" || (calib && p.calibKind === "outside");
	const inside = isInside(mode, p);
	// Round = one size for both axes (bore/boss diameter, calibration reference D_ref).
	const round = mode === "bore" || mode === "boss" || calib;
	const sizeName = calib ? "Reference size D_ref" : round ? "Nominal diameter" : "Nominal size X";

	const lift = () => {
		if (finite(p.finalLift, "Z lift at the end") && p.finalLift < 0) e.push("Z lift at the end must not be negative.");
		if (p.finalLift > LIMITS_MM.maxLift * k) e.push(`Z lift at the end is implausibly large (max. ${fmt(LIMITS_MM.maxLift * k, p.units)} ${u}).`);
	};

	positive(p.fastFeed, "Fast probing feed");
	if (finite(p.fastFeed, "Fast probing feed") && p.fastFeed > LIMITS_MM.maxFeed * k)
		e.push(`Fast probing feed is implausibly high (max. ${fmt(LIMITS_MM.maxFeed * k, p.units)} ${u}/min).`);
	if (p.twoStage) {
		positive(p.slowFeed, "Slow probing feed");
		if (p.slowFeed > p.fastFeed) e.push("Slow probing feed must not be greater than the fast probing feed.");
	}
	positive(p.travelFeed, "Travel feed");
	if (finite(p.travelFeed, "Travel feed") && p.travelFeed > LIMITS_MM.maxFeed * k)
		e.push(`Travel feed is implausibly high (max. ${fmt(LIMITS_MM.maxFeed * k, p.units)} ${u}/min).`);
	within(p.retract, "Retract distance", LIMITS_MM.minRetract, LIMITS_MM.maxRetract);
	positive(p.tolerance, "Tolerance");
	if (!Number.isInteger(p.wcs) || p.wcs < 0 || p.wcs > 6) e.push("Coordinate system must be P0 (active) or G54–G59.");
	if (p.reportUnits !== "mm" && p.reportUnits !== "inch") e.push("Report units ($13) must be mm or inch.");

	if (xy) {
		within(p.probeDiameter, "Probe diameter", LIMITS_MM.minDiameter, LIMITS_MM.maxDiameter);
	}
	if (sized) {
		positive(p.sizeX, sizeName);
		if (!round) positive(p.sizeY, "Nominal size Y");
		const sizes = round ? [p.sizeX] : [p.sizeX, p.sizeY];
		if (sizes.some((s) => s > LIMITS_MM.maxSize * k)) e.push("Nominal size is implausibly large.");
	}
	if (calib) {
		if (p.calibKind !== "inside" && p.calibKind !== "outside") e.push("Reference must be an inside size or an outside size.");
		if (p.calibAxis !== "x" && p.calibAxis !== "y") e.push("Measuring axis must be X or Y.");
	}
	if (outside || mode === "z-average") {
		positive(p.searchDistance, "Search distance Z");
		if (p.searchDistance > LIMITS_MM.maxSearch * k)
			e.push(`Search distance Z is implausibly large (max. ${fmt(LIMITS_MM.maxSearch * k, p.units)} ${u}).`);
		within(p.safeZ, mode === "z-average" ? "Travel height" : "Safe Z", LIMITS_MM.minSafeZ, LIMITS_MM.maxSafeZ);
	}
	if (outside) {
		positive(p.probeDepth, "Probing depth");
		if (p.probeDepth > LIMITS_MM.maxDepth * k)
			e.push(`Probing depth is implausibly large (max. ${fmt(LIMITS_MM.maxDepth * k, p.units)} ${u}).`);
		within(p.xyClearance, "Side clearance", 0, LIMITS_MM.maxClearance);
		if (p.xyClearance <= p.tolerance)
			e.push("Side clearance must be greater than the tolerance, otherwise the probe can hit the workpiece while plunging.");
	}
	if (inside) {
		lift();
		const r = p.probeDiameter / 2;
		const sizes = round ? [p.sizeX] : [p.sizeX, p.sizeY];
		if (sizes.some((s) => s - 2 * r <= effectiveRetract(p, mode) + 2 * p.tolerance))
			e.push("Inside size is too small for this probe and tolerance.");
		if (round && p.tolerance > (p.sizeX / 2 - r) / 2)
			e.push("Tolerance is too large for this bore diameter (max. a quarter of the free diameter).");
	}
	if (mode === "skew") {
		if (p.skewEdge !== "x" && p.skewEdge !== "y") e.push("Edge must run along X or Y.");
		if (p.skewDir !== 1 && p.skewDir !== -1) e.push("Probing direction must be + or -.");
		if (p.skewOffsetDir !== 1 && p.skewOffsetDir !== -1) e.push("Offset direction must be + or -.");
		positive(p.searchDistance, "Search distance point 1");
		if (p.searchDistance > LIMITS_MM.maxSearch * k)
			e.push(`Search distance is implausibly large (max. ${fmt(LIMITS_MM.maxSearch * k, p.units)} ${u}).`);
		if (p.searchDistance <= p.probeDiameter / 2) e.push("Search distance must be greater than the probe radius.");
		within(p.xyClearance, "Back-off distance", 0, LIMITS_MM.maxClearance);
		if (p.xyClearance <= p.tolerance)
			e.push("Back-off distance must be greater than the tolerance (largest offset expected over L), otherwise the probe can hit the edge during the parallel move.");
		positive(p.skewLength, "Measuring distance L");
		if (p.skewLength > LIMITS_MM.maxSize * k) e.push("Measuring distance L is implausibly large.");
		if (finite(p.skewRef, "Reference length L_ref") && p.skewRef < 0) e.push("Reference length L_ref must not be negative (0 = none).");
		lift();
	}
	if (mode === "z-average") {
		within(p.spacing, "Side length of the square", 0, LIMITS_MM.maxSize);
		if (p.safeZ <= p.tolerance) e.push("Travel height must be greater than the tolerance, otherwise the probe can hit a higher spot on the way.");
		if (p.searchDistance <= p.safeZ + 2 * p.tolerance)
			e.push("Search distance Z must be greater than the travel height plus twice the tolerance.");
	}
	return e;
}

// ---------------------------------------------------------------------------
// Step plans (all values mm, all positions MPos)
// ---------------------------------------------------------------------------

function isRound(mode: MultiMode): boolean {
	return mode === "bore" || mode === "boss" || mode === "calibrate";
}

function isInside(mode: MultiMode, p: MultiParams): boolean {
	return mode === "rect-inside" || mode === "bore" || (mode === "calibrate" && p.calibKind === "inside");
}

/**
 * Retract distance (program units). Inside a small bore or pocket at most a quarter of the
 * free width: otherwise backing off from one wall could run into the opposite one.
 */
function effectiveRetract(p: MultiParams, mode: MultiMode): number {
	if (!isInside(mode, p)) return p.retract;
	const size = mode === "rect-inside" ? Math.min(p.sizeX, p.sizeY) : p.sizeX;
	return Math.min(p.retract, (size - p.probeDiameter) / 4);
}

/** Parameters converted to mm. Round features use sizeX (diameter) for both axes. */
function mm(p: MultiParams, mode: MultiMode) {
	const round = isRound(mode);
	const k = p.units === "inch" ? 25.4 : 1;
	return {
		r: (p.probeDiameter / 2) * k,
		ret: effectiveRetract(p, mode) * k,
		search: p.searchDistance * k,
		w: p.sizeX * k,
		l: (round ? p.sizeX : p.sizeY) * k,
		tol: p.tolerance * k,
		clear: p.xyClearance * k,
		depth: p.probeDepth * k,
		safe: p.safeZ * k,
		spacing: p.spacing * k,
		lift: p.finalLift * k,
		len: p.skewLength * k,
	};
}

/** Total number of steps per mode and parameters (fixed per session, so the UI can show "step i of n"). */
export function stepCount(mode: MultiMode, p: MultiParams = DEFAULT_MULTI): number {
	switch (mode) {
		case "calibrate":
			if (p.calibKind === "outside") return 4;
			return p.calibCenter ? 5 : 3;
		case "skew":
			return 3;
		case "rect-inside":
		case "bore":
			return 5;
		case "rect-outside":
		case "boss":
			return 6;
		case "z-average":
			return 6;
	}
}

/**
 * First search toward a wall from an unknown start inside a pocket/bore: from
 * anywhere inside, the + wall is at most `size − D` away. Searching that far is
 * safe because the opposite wall cannot be hit and the probe stops on contact;
 * so the start only has to be somewhere inside, not within the tolerance of the center.
 */
function insideSearch(size: number, v: ReturnType<typeof mm>): number {
	return size - 2 * v.r + 2 * v.tol;
}

const other = (a: PlaneAxis): PlaneAxis => (a === "x" ? "y" : "x");
const AX = (a: PlaneAxis) => a.toUpperCase();

const Z_POINTS: Array<[number, number, string]> = [
	[-0.5, -0.5, "front left"],
	[0.5, -0.5, "front right"],
	[0.5, 0.5, "back right"],
	[-0.5, 0.5, "back left"],
];

function planStep(s: Session): StepDef {
	const v = mm(s.params, s.mode);
	const c = s.contacts;
	const R = s.results;
	const i = s.stepIndex;

	if (s.mode === "calibrate") return planCalibrate(s, v);
	if (s.mode === "skew") return planSkew(s, v);

	if (s.mode === "rect-inside" || s.mode === "bore") {
		switch (i) {
			case 0:
				return {
					title: "Probe X+ wall",
					moves: [],
					probe: { axis: "x", sign: 1, search: insideSearch(v.w, v), from: null, key: "xp" },
				};
			case 1: {
				const from = withAxis(c.xp, "x", c.xp.x - v.ret);
				return {
					title: "Probe X- wall",
					moves: [{ kind: "G0", to: from, axes: ["x"] }],
					probe: { axis: "x", sign: -1, search: v.w - 2 * v.r - v.ret + 2 * v.tol, from, key: "xm" },
				};
			}
			case 2: {
				const from = withAxis(c.xm, "x", R.cx);
				return {
					title: "Go to X center, probe Y+ wall",
					moves: [{ kind: "G0", to: from, axes: ["x"] }],
					probe: { axis: "y", sign: 1, search: insideSearch(v.l, v), from, key: "yp" },
				};
			}
			case 3: {
				const from = withAxis(c.yp, "y", c.yp.y - v.ret);
				return {
					title: "Probe Y- wall",
					moves: [{ kind: "G0", to: from, axes: ["y"] }],
					probe: { axis: "y", sign: -1, search: v.l - 2 * v.r - v.ret + 2 * v.tol, from, key: "ym" },
				};
			}
			default:
				return {
					title: "Go to the center, set X/Y zero",
					moves: [{ kind: "G0", to: withAxis(c.ym, "y", R.cy), axes: ["y"] }],
					setZero: { x: R.cx, y: R.cy },
					liftAfter: v.lift > 0 ? v.lift : undefined,
				};
		}
	}

	if (s.mode === "rect-outside" || s.mode === "boss") {
		if (i === 0) {
			return {
				title: "Probe Z surface (start above the center)",
				moves: [],
				probe: { axis: "z", sign: -1, search: v.search, from: null, key: "top" },
			};
		}
		const surface = c.top.z;
		const zSafe = surface + v.safe;
		const zProbe = surface - v.depth;
		const x0 = c.top.x;
		const y0 = c.top.y;
		const outX = v.w / 2 + v.clear + v.r;
		const outY = v.l / 2 + v.clear + v.r;
		const search = v.clear + 2 * v.tol;
		const up = (p: MPos): Move => ({ kind: "G0", to: withAxis(p, "z", zSafe), axes: ["z"] });
		// The probe can hit the top of a larger or badly started part on the way down: guarded, stops on contact.
		const guard = { axis: "z" as Axis, dist: zProbe - zSafe };

		switch (i) {
			case 1: {
				const from = mpos(x0 - outX, y0, zProbe);
				return {
					title: "Probe left side (X+)",
					moves: [up(c.top), { kind: "G0", to: withAxis(from, "z", zSafe), axes: ["x"] }],
					guard,
					probe: { axis: "x", sign: 1, search, from, key: "xl" },
				};
			}
			case 2: {
				const back = withAxis(c.xl, "x", c.xl.x - v.ret);
				const from = mpos(x0 + outX, y0, zProbe);
				return {
					title: "Probe right side (X-)",
					moves: [
						{ kind: "G0", to: back, axes: ["x"] },
						up(back),
						{ kind: "G0", to: withAxis(from, "z", zSafe), axes: ["x"] },
					],
					guard,
					probe: { axis: "x", sign: -1, search, from, key: "xr" },
				};
			}
			case 3: {
				const back = withAxis(c.xr, "x", c.xr.x + v.ret);
				const from = mpos(R.cx, y0 - outY, zProbe);
				return {
					title: "Probe front side (Y+)",
					moves: [
						{ kind: "G0", to: back, axes: ["x"] },
						up(back),
						{ kind: "G0", to: withAxis(from, "z", zSafe), axes: ["x", "y"] },
					],
					guard,
					probe: { axis: "y", sign: 1, search, from, key: "yf" },
				};
			}
			case 4: {
				const back = withAxis(c.yf, "y", c.yf.y - v.ret);
				const from = mpos(R.cx, y0 + outY, zProbe);
				return {
					title: "Probe back side (Y-)",
					moves: [
						{ kind: "G0", to: back, axes: ["y"] },
						up(back),
						{ kind: "G0", to: withAxis(from, "z", zSafe), axes: ["y"] },
					],
					guard,
					probe: { axis: "y", sign: -1, search, from, key: "yb" },
				};
			}
			default: {
				const back = withAxis(c.yb, "y", c.yb.y + v.ret);
				const above = mpos(R.cx, R.cy, zSafe);
				return {
					title: s.params.setZ ? "Move above the center, set X/Y/Z zero" : "Move above the center, set X/Y zero",
					moves: [{ kind: "G0", to: back, axes: ["y"] }, up(back), { kind: "G0", to: above, axes: ["x", "y"] }],
					setZero: { x: R.cx, y: R.cy, z: s.params.setZ ? surface : undefined },
				};
			}
		}
	}

	// z-average
	if (i === 0) {
		return {
			title: "Probe point 1 (center)",
			moves: [],
			probe: { axis: "z", sign: -1, search: v.search, from: null, key: "p0" },
		};
	}
	const highest = Math.max(...Object.values(c).map((p) => p.z));
	const travel = highest + v.safe;
	const last = c[`p${i - 1}`];
	if (i <= Z_POINTS.length) {
		const [fx, fy, name] = Z_POINTS[i - 1];
		const from = mpos(c.p0.x + fx * v.spacing, c.p0.y + fy * v.spacing, travel);
		return {
			title: `Probe point ${i + 1} (${name})`,
			moves: [
				{ kind: "G0", to: withAxis(last, "z", travel), axes: ["z"] },
				{ kind: "G0", to: from, axes: ["x", "y"] },
			],
			probe: { axis: "z", sign: -1, search: v.safe + 2 * v.tol, from, key: `p${i}` },
		};
	}
	return {
		title: "Lift off, set Z zero to the average",
		moves: [{ kind: "G0", to: withAxis(last, "z", travel), axes: ["z"] }],
		setZero: { z: R.zAvg },
	};
}

/** D_eff calibration. sizeX = D_ref of the reference. Measuring axis a, cross axis b. */
function planCalibrate(s: Session, v: ReturnType<typeof mm>): StepDef {
	const p = s.params;
	const c = s.contacts;
	const R = s.results;
	const a = p.calibAxis;
	const b = other(a);
	const i = s.stepIndex;
	const d = v.w; // D_ref in mm

	if (p.calibKind === "inside") {
		// Optional centering on the cross axis first (exact for a ring gauge even when started off-center).
		const off = p.calibCenter ? 2 : 0;
		if (p.calibCenter && i === 0) {
			return {
				title: `Centering: probe ${AX(b)}+ wall`,
				moves: [],
				probe: { axis: b, sign: 1, search: insideSearch(d, v), from: null, key: "b1" },
			};
		}
		if (p.calibCenter && i === 1) {
			const from = withAxis(c.b1, b, c.b1[b] - v.ret);
			return {
				title: `Centering: probe ${AX(b)}- wall`,
				moves: [{ kind: "G0", to: from, axes: [b] }],
				probe: { axis: b, sign: -1, search: d - 2 * v.r - v.ret + 2 * v.tol, from, key: "b2" },
			};
		}
		if (i === off) {
			const from = p.calibCenter ? withAxis(c.b2, b, R.cb) : null;
			return {
				title: p.calibCenter ? `Go to ${AX(b)} center, measuring point 1: probe ${AX(a)}+` : `Measuring point 1: probe ${AX(a)}+ wall`,
				moves: from ? [{ kind: "G0", to: from, axes: [b] }] : [],
				probe: { axis: a, sign: 1, search: insideSearch(d, v), from, key: "a1" },
			};
		}
		if (i === off + 1) {
			const from = withAxis(c.a1, a, c.a1[a] - v.ret);
			return {
				title: `Measuring point 2: probe ${AX(a)}- wall`,
				moves: [{ kind: "G0", to: from, axes: [a] }],
				probe: { axis: a, sign: -1, search: d - 2 * v.r - v.ret + 2 * v.tol, from, key: "a2" },
			};
		}
		return {
			title: "Go to the center and move clear (no coordinates are changed)",
			moves: [{ kind: "G0", to: withAxis(c.a2, a, (c.a1[a] + c.a2[a]) / 2), axes: [a] }],
			liftAfter: v.lift > 0 ? v.lift : undefined,
		};
	}

	// Outside reference (gauge block): Z top, then both faces from outside.
	if (i === 0) {
		return {
			title: "Probe Z surface (start above the center of the reference)",
			moves: [],
			probe: { axis: "z", sign: -1, search: v.search, from: null, key: "top" },
		};
	}
	const surface = c.top.z;
	const zSafe = surface + v.safe;
	const zProbe = surface - v.depth;
	const out = d / 2 + v.clear + v.r;
	const search = v.clear + 2 * v.tol;
	const up = (q: MPos): Move => ({ kind: "G0", to: withAxis(q, "z", zSafe), axes: ["z"] });
	const guard = { axis: "z" as Axis, dist: zProbe - zSafe }; // plunge that stops on contact
	if (i === 1) {
		const from = withAxis(withAxis(c.top, a, c.top[a] - out), "z", zProbe);
		return {
			title: `Measuring point 1: probe side ${AX(a)}- from outside (${AX(a)}+)`,
			moves: [up(c.top), { kind: "G0", to: withAxis(from, "z", zSafe), axes: [a] }],
			guard,
			probe: { axis: a, sign: 1, search, from, key: "a1" },
		};
	}
	if (i === 2) {
		const back = withAxis(c.a1, a, c.a1[a] - v.ret);
		const from = withAxis(withAxis(c.top, a, c.top[a] + out), "z", zProbe);
		return {
			title: `Measuring point 2: probe side ${AX(a)}+ from outside (${AX(a)}-)`,
			moves: [{ kind: "G0", to: back, axes: [a] }, up(back), { kind: "G0", to: withAxis(from, "z", zSafe), axes: [a] }],
			guard,
			probe: { axis: a, sign: -1, search, from, key: "a2" },
		};
	}
	const back = withAxis(c.a2, a, c.a2[a] + v.ret);
	return {
		title: "Move clear and above the center (no coordinates are changed)",
		moves: [
			{ kind: "G0", to: back, axes: [a] },
			up(back),
			{ kind: "G0", to: withAxis(withAxis(back, a, (c.a1[a] + c.a2[a]) / 2), "z", zSafe), axes: [a] },
		],
	};
}

/** Skew: probe point 1 across the edge, back off, offset by L along the edge, probe point 2 from the same side. */
function planSkew(s: Session, v: ReturnType<typeof mm>): StepDef {
	const p = s.params;
	const c = s.contacts;
	const e = p.skewEdge;
	const a = other(e); // probing axis
	const sign = p.skewDir;
	const dirName = `${AX(a)}${sign > 0 ? "+" : "-"}`;
	if (s.stepIndex === 0) {
		return {
			title: `Point 1: probe the edge along ${AX(e)} (${dirName})`,
			moves: [],
			probe: { axis: a, sign, search: v.search, from: null, key: "s1" },
		};
	}
	if (s.stepIndex === 1) {
		const back = withAxis(c.s1, a, c.s1[a] - sign * v.clear);
		const from = withAxis(back, e, back[e] + p.skewOffsetDir * v.len);
		return {
			title: `Back off, guarded move by L in ${AX(e)}${p.skewOffsetDir > 0 ? "+" : "-"} (G38.3), probe point 2 (${dirName})`,
			moves: [{ kind: "G0", to: back, axes: [a] }],
			// G38.3 instead of G0: if the edge is closer than the back-off distance, the probe stops on contact instead of crashing.
			guard: { axis: e, dist: p.skewOffsetDir * v.len },
			probe: { axis: a, sign, search: v.clear + 2 * v.tol, from, key: "s2" },
		};
	}
	return {
		title: "Move clear (measurement only, no coordinates are changed)",
		moves: [{ kind: "G0", to: withAxis(c.s2, a, c.s2[a] - sign * v.clear), axes: [a] }],
		liftAfter: v.lift > 0 ? v.lift : undefined,
	};
}

// ---------------------------------------------------------------------------
// After each contact: store, compute, check (TypeScript does the math)
// ---------------------------------------------------------------------------

function afterContact(s: Session, key: string, v: ReturnType<typeof mm>): { results: Record<string, number>; error?: string; warning?: string } {
	const c = s.contacts;
	const R: Record<string, number> = { ...s.results };
	const nominalX = s.params.sizeX * (s.params.units === "inch" ? 25.4 : 1);
	const round = isRound(s.mode);
	const u = s.params.units;
	const show = (n: number) => `${fmt(n / (u === "inch" ? 25.4 : 1), u)} ${u === "mm" ? "mm" : "in"}`;

	const checkSize = (measured: number, nominal: number, label: string, chord: boolean): string | undefined => {
		// A chord of a round feature (probed off-center) is shorter than the diameter, but its
		// midpoint is still exactly the center on that axis. The full diameter is then measured
		// through that center and checked strictly, so the chord only needs to be plausible:
		// at least half the nominal (start within ~0.87 of the free radius from the center line).
		const lower = chord ? nominal / 2 : nominal - v.tol;
		if (measured < lower || measured > nominal + v.tol) {
			return `${label} measured ${show(measured)}, expected ${show(nominal)} ± tolerance. Wrong workpiece, wrong start position or wrong answer. Aborted.`;
		}
		return undefined;
	};

	if (s.mode === "calibrate") {
		const a = s.params.calibAxis;
		const b = other(a);
		const nominalD = 2 * v.r;
		if (key === "b2") {
			R.cb = (c.b1[b] + c.b2[b]) / 2;
			return { results: R, error: checkSize(Math.abs(c.b1[b] - c.b2[b]) + nominalD, nominalX, `Chord ${AX(b)}`, true) };
		}
		if (key === "a2") {
			const { w, dEff } = effectiveDiameter(s.params.calibKind, nominalX, c.a1[a], c.a2[a]);
			R.w = w;
			R.dEff = dEff;
			R.dNominal = nominalD;
			const expectedW = s.params.calibKind === "inside" ? nominalX - nominalD : nominalX + nominalD;
			if (Math.abs(w - expectedW) > v.tol) {
				return {
					results: R,
					error: `Center distance W measured ${show(w)}, expected ${show(expectedW)} ± tolerance. Wrong reference size, inside/outside mixed up or wrong answer. Aborted.`,
				};
			}
			const chk = checkEffectiveDiameter(dEff, nominalD);
			return { results: R, error: chk.error, warning: chk.warning };
		}
		return { results: R };
	}
	if (s.mode === "skew") {
		if (key === "s2") {
			const lRef = s.params.skewRef * (u === "inch" ? 25.4 : 1);
			const r = skewFromPoints(s.params.skewEdge, c.s1, c.s2, lRef);
			R.angleDeg = r.angleDeg;
			R.along = r.along;
			R.across = r.across;
			R.refShift = r.refShift;
			R.lRef = lRef;
			if (Math.abs(r.along - v.len) > EPS) {
				return { results: R, error: `Measuring distance along the edge is ${show(r.along)} instead of ${show(v.len)} – the answer does not match this step. Aborted.` };
			}
		}
		return { results: R };
	}

	switch (key) {
		case "xm": {
			R.cx = (c.xp.x + c.xm.x) / 2;
			R.sizeX = c.xp.x - c.xm.x + 2 * v.r;
			return { results: R, error: checkSize(R.sizeX, nominalX, round ? "Chord X" : "Inside size X", round) };
		}
		case "ym": {
			R.cy = (c.yp.y + c.ym.y) / 2;
			R.sizeY = c.yp.y - c.ym.y + 2 * v.r;
			return { results: R, error: checkSize(R.sizeY, v.l, round ? "Diameter (through the X center)" : "Inside size Y", false) };
		}
		case "xr": {
			R.cx = (c.xl.x + c.xr.x) / 2;
			R.sizeX = c.xr.x - c.xl.x - 2 * v.r;
			return { results: R, error: checkSize(R.sizeX, nominalX, round ? "Chord X" : "Outside size X", round) };
		}
		case "yb": {
			R.cy = (c.yf.y + c.yb.y) / 2;
			R.sizeY = c.yb.y - c.yf.y - 2 * v.r;
			return { results: R, error: checkSize(R.sizeY, v.l, round ? "Diameter (through the X center)" : "Outside size Y", false) };
		}
		case "p4": {
			const zs = [0, 1, 2, 3, 4].map((n) => c[`p${n}`].z);
			R.zAvg = zs.reduce((a, b) => a + b, 0) / zs.length;
			R.zMin = Math.min(...zs);
			R.zMax = Math.max(...zs);
			const spread = R.zMax - R.zMin;
			return {
				results: R,
				warning: spread > v.tol ? `Height difference of the points ${show(spread)} is greater than the tolerance – surface tilted or uneven?` : undefined,
			};
		}
		default:
			return { results: R };
	}
}

// ---------------------------------------------------------------------------
// G-code emission (mm → program units; machine coordinates only via G53/G10 L2)
// ---------------------------------------------------------------------------

/** G-code comments: ASCII only, no parentheses. */
function ascii(text: string): string {
	// Only a safety net: all texts used here are ASCII already.
	return text.replace(/[()]/g, "").replace(/[^\x20-\x7e]/g, "?");
}

function emit(s: Session, step: StepDef): string {
	const p = s.params;
	const k = p.units === "inch" ? 25.4 : 1;
	const n = (vmm: number) => fmt(vmm / k, p.units);
	const L: string[] = [];
	const total = stepCount(s.mode, s.params);

	L.push(`(${ascii(`Edge Finder - ${MODE_LABEL[s.mode]} - Step ${s.stepIndex + 1}/${total}`)})`);
	L.push(`(${ascii(step.title)})`);
	L.push("(UNVERIFIED - check before sending. Positions in machine coordinates G53)");
	L.push(p.units === "mm" ? "G21" : "G20");
	L.push("G94");
	L.push("G90");

	for (const m of step.moves) {
		const words = m.axes.map((a) => `${a.toUpperCase()}${n(m.to[a])}`).join(" ");
		L.push(`G53 G0 ${words}`);
	}

	if (step.guard) {
		// Guarded offset or plunge: a probing move that stops on contact without alarm (GRBL then reports :1 → abort).
		L.push("G91");
		L.push(`G38.3 ${step.guard.axis.toUpperCase()}${n(step.guard.dist)} F${n(p.fastFeed * k)}`);
	}
	if (step.probe) {
		const { axis, sign, search } = step.probe;
		const A = axis.toUpperCase();
		const ret = mm(p, s.mode).ret;
		L.push("G91");
		L.push(`G38.2 ${A}${n(sign * search)} F${n(p.fastFeed * k)}`);
		if (p.twoStage) {
			L.push(`G1 ${A}${n(-sign * ret)} F${n(p.travelFeed * k)}`); // retract as a feed move, not a rapid
			L.push(`G38.2 ${A}${n(sign * 2 * ret)} F${n(p.slowFeed * k)}`);
		}
		L.push("G90");
	}

	if (step.setZero) {
		const z = step.setZero;
		const words = (["x", "y", "z"] as const)
			.filter((a) => z[a] !== undefined)
			.map((a) => `${a.toUpperCase()}${n(z[a] as number)}`)
			.join(" ");
		L.push("(Requires: no G92 offset and no tool length offset G43.1 active)");
		L.push(`(Zero point = machine position; P0 = active system)`);
		L.push(`G10 L2 P${p.wcs} ${words}`);
	}
	if (step.liftAfter) {
		L.push("G91");
		L.push(`G0 Z${n(step.liftAfter)}`);
		L.push("G90");
	}
	return L.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function startSession(mode: MultiMode, params: MultiParams): { ok: true; session: Session } | { ok: false; errors: string[] } {
	const errors = validateMulti(mode, params);
	if (errors.length) return { ok: false, errors };
	return {
		ok: true,
		session: { mode, params: { ...params }, stepIndex: 0, contacts: {}, results: {}, status: "running", warnings: [], log: [] },
	};
}

export function currentStep(s: Session): StepView | null {
	if (s.status !== "running") return null;
	const step = planStep(s);
	return {
		index: s.stepIndex,
		total: stepCount(s.mode, s.params),
		title: step.title,
		gcode: emit(s, step),
		expectedReports: step.probe ? (s.params.twoStage ? 2 : 1) : 0,
		guardReports: step.guard ? 1 : 0,
	};
}

/** Check that the reports belong to this probe move. Returns an error text or undefined. */
function checkReports(spec: ProbeSpec, reports: ProbeReport[], retract: number): string | undefined {
	const others = (["x", "y", "z"] as Axis[]).filter((a) => a !== spec.axis);
	const ref = spec.from ?? reports[0].pos;
	for (const r of reports) {
		for (const a of others) {
			if (Math.abs(r.pos[a] - ref[a]) > EPS) {
				return `Answer does not match this step: ${a.toUpperCase()} has changed (${r.raw}). Wrong report units ($13), or was the machine moved in between? Aborted.`;
			}
		}
	}
	const last = reports[reports.length - 1].pos[spec.axis];
	if (spec.from) {
		const travel = spec.sign * (last - spec.from[spec.axis]);
		if (travel < -EPS || travel > spec.search + EPS) {
			return `Contact is outside the search distance of this step (${reports[reports.length - 1].raw}). Aborted.`;
		}
	}
	if (reports.length === 2 && Math.abs(reports[1].pos[spec.axis] - reports[0].pos[spec.axis]) > retract + EPS) {
		return "Fast and slow touch differ by more than the retract distance. Aborted.";
	}
	return undefined;
}

/**
 * Feed GRBL's complete answer to the current block. Returns the next session
 * state. Never throws for bad input: it aborts the session instead.
 */
export function submitResponse(s: Session, response: string): Session {
	if (s.status !== "running") return s;
	const step = planStep(s);
	const view = currentStep(s) as StepView;
	const entry = (note: string): LogEntry => ({ title: step.title, gcode: view.gcode, response, note });
	const abort = (error: string): Session => ({ ...s, status: "aborted", error, log: [...s.log, entry(`Aborted: ${error}`)] });

	// A wrong unit setting would turn every computed position into a crash: compare it with what GRBL really prints.
	const wrongUnits = response.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith("[PRB:") && (unitsOfReport(l) ?? s.params.reportUnits) !== s.params.reportUnits);
	if (wrongUnits) {
		const real = unitsOfReport(wrongUnits);
		return abort(`GRBL reports positions in ${real} (${wrongUnits}), but “GRBL report ($13)” is set to ${s.params.reportUnits}. Set it to ${real}. Aborted.`);
	}

	let rest = response;
	if (step.guard) {
		const g = takeGuardReport(response, s.params.reportUnits, step.guard.axis === "z");
		if (g.error) return abort(g.error);
		const target = step.probe?.from;
		if (g.pos && target && (["x", "y", "z"] as Axis[]).some((a) => Math.abs((g.pos as MPos)[a] - target[a]) > EPS)) {
			return abort(`The guarded move (G38.3) did not end at its target – the answer does not match this step. Aborted.`);
		}
		rest = g.rest;
	}
	const parsed = parseProbeResponse(rest, s.params.reportUnits);
	if (!parsed.ok) return abort(parsed.error);
	if (parsed.reports.length !== view.expectedReports) {
		return abort(`Expected ${view.expectedReports} [PRB:…] report(s), received ${parsed.reports.length}. Aborted.`);
	}

	const v = mm(s.params, s.mode);

	if (!step.probe) {
		return {
			...s,
			stepIndex: s.stepIndex + 1,
			status: "done",
			log: [...s.log, entry(step.setZero ? "Zero point block confirmed." : "Move clear confirmed – no coordinates changed.")],
		};
	}

	const bad = checkReports(step.probe, parsed.reports, v.ret);
	if (bad) return abort(bad);

	const contact = parsed.reports[parsed.reports.length - 1].pos;
	const next: Session = { ...s, contacts: { ...s.contacts, [step.probe.key]: contact } };
	const after = afterContact(next, step.probe.key, v);
	if (after.error) return abort(after.error);

	const k = s.params.units === "inch" ? 25.4 : 1;
	const note = `Contact (MPos) X${fmt(contact.x / k, s.params.units)} Y${fmt(contact.y / k, s.params.units)} Z${fmt(contact.z / k, s.params.units)}`;
	return {
		...next,
		results: after.results,
		stepIndex: s.stepIndex + 1,
		warnings: after.warning ? [...s.warnings, after.warning] : s.warnings,
		log: [...s.log, entry(note)],
	};
}

/**
 * Abort from outside the answer check (stop button, timeout, lost connection
 * during a live run). `response` is whatever GRBL had answered so far.
 */
export function abortSession(s: Session, error: string, response = ""): Session {
	if (s.status !== "running") return s;
	const step = planStep(s);
	const view = currentStep(s) as StepView;
	return { ...s, status: "aborted", error, log: [...s.log, { title: step.title, gcode: view.gcode, response, note: `Aborted: ${error}` }] };
}
