// Probing G-code generator. Pure functions: parameters in, text out.
// The output is a preview only — this module never talks to a machine.

import type {
	Corner,
	Direction,
	GenerateResult,
	Operation,
	ProbeParams,
	Units,
} from "./types";

export const GENERATOR_VERSION = "0.18.1"; // kept in sync with package.json by scripts/package.mjs

type Axis = "X" | "Y" | "Z";
type Sign = 1 | -1;

/** Plausibility limits in mm; converted for inch. Probing faster or farther is almost always a typo. */
export const LIMITS_MM = {
	maxFeed: 1000, maxSearch: 100, maxSize: 1000, minDiameter: 0.1, maxDiameter: 10, maxDepth: 20,
	minRetract: 0.1, maxRetract: 20, maxClearance: 50, minSafeZ: 1, maxSafeZ: 100, maxLift: 100,
};

const DIRECTIONS: Record<Direction, { axis: "X" | "Y"; sign: Sign }> = {
	"X+": { axis: "X", sign: 1 },
	"X-": { axis: "X", sign: -1 },
	"Y+": { axis: "Y", sign: 1 },
	"Y-": { axis: "Y", sign: -1 },
};

/**
 * Probe travel direction when touching the outside faces of a corner.
 * front-left: the probe moves +X onto the left face and +Y onto the front face.
 */
const OUTSIDE_CORNER: Record<Corner, { sx: Sign; sy: Sign }> = {
	"front-left": { sx: 1, sy: 1 },
	"front-right": { sx: -1, sy: 1 },
	"back-left": { sx: 1, sy: -1 },
	"back-right": { sx: -1, sy: -1 },
};

const CORNER_LABEL: Record<Corner, string> = {
	"front-left": "front left",
	"front-right": "front right",
	"back-left": "back left",
	"back-right": "back right",
};

export function operationLabel(op: Operation): string {
	switch (op.kind) {
		case "edge":
			return `Edge ${op.direction}`;
		case "z":
			return "Z surface";
		case "outside-edge":
			return `Outside edge ${op.direction} with Z`;
		case "outside-corner":
			return `Outside corner ${CORNER_LABEL[op.corner]} (XYZ)`;
		case "inside-corner":
			return `Inside corner ${CORNER_LABEL[op.corner]} (XY)`;
	}
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function validate(op: Operation, p: ProbeParams): string[] {
	const errors: string[] = [];
	const u = p.units === "mm" ? "mm" : "in";
	const k = p.units === "mm" ? 1 : 1 / 25.4;
	const usesXY = op.kind !== "z";
	const fromAbove = op.kind === "outside-edge" || op.kind === "outside-corner";

	const limit = (mm: number): string => `${fmt(mm * k, p.units)} ${u}`;

	const num = (v: number, name: string): boolean => {
		if (typeof v !== "number" || !Number.isFinite(v)) {
			errors.push(`${name}: not a valid number.`);
			return false;
		}
		return true;
	};

	if (num(p.fastFeed, "Fast probing feed")) {
		if (p.fastFeed <= 0) errors.push("Fast probing feed must be greater than 0.");
		if (p.fastFeed > LIMITS_MM.maxFeed * k)
			errors.push(`Fast probing feed is implausibly high (max. ${fmt(LIMITS_MM.maxFeed * k, p.units)} ${u}/min).`);
	}
	if (p.twoStage && num(p.slowFeed, "Slow probing feed")) {
		if (p.slowFeed <= 0) errors.push("Slow probing feed must be greater than 0.");
		if (Number.isFinite(p.fastFeed) && p.slowFeed > p.fastFeed)
			errors.push("Slow probing feed must not be greater than the fast probing feed.");
	}
	if (num(p.travelFeed, "Travel feed")) {
		if (p.travelFeed <= 0) errors.push("Travel feed must be greater than 0.");
		if (p.travelFeed > LIMITS_MM.maxFeed * k)
			errors.push(`Travel feed is implausibly high (max. ${fmt(LIMITS_MM.maxFeed * k, p.units)} ${u}/min).`);
	}
	if (num(p.searchDistance, "Search distance")) {
		if (p.searchDistance <= 0) errors.push("Search distance must be greater than 0.");
		if (p.searchDistance > LIMITS_MM.maxSearch * k)
			errors.push(`Search distance is implausibly large (max. ${fmt(LIMITS_MM.maxSearch * k, p.units)} ${u}).`);
	}
	if (num(p.retract, "Retract distance")) {
		if (p.retract <= 0) errors.push("Retract distance must be greater than 0.");
		else if (p.retract < LIMITS_MM.minRetract * k) errors.push(`Retract distance is too small (min. ${limit(LIMITS_MM.minRetract)}).`);
		if (p.retract > LIMITS_MM.maxRetract * k) errors.push(`Retract distance is implausibly large (max. ${limit(LIMITS_MM.maxRetract)}).`);
		if (Number.isFinite(p.searchDistance) && p.retract >= p.searchDistance)
			errors.push("Retract distance must be smaller than the search distance.");
	}
	if (usesXY && num(p.probeDiameter, "Probe diameter")) {
		if (p.probeDiameter <= 0) errors.push("Probe diameter must be greater than 0.");
		else if (p.probeDiameter < LIMITS_MM.minDiameter * k) errors.push(`Probe diameter is too small (min. ${limit(LIMITS_MM.minDiameter)}).`);
		if (p.probeDiameter > LIMITS_MM.maxDiameter * k)
			errors.push(`Probe diameter is implausibly large (max. ${fmt(LIMITS_MM.maxDiameter * k, p.units)} ${u}).`);
	}
	if (fromAbove) {
		if (num(p.probeDepth, "Probing depth") && p.probeDepth <= 0)
			errors.push("Probing depth must be greater than 0.");
		if (p.probeDepth > LIMITS_MM.maxDepth * k)
			errors.push(`Probing depth is implausibly large (max. ${fmt(LIMITS_MM.maxDepth * k, p.units)} ${u}).`);
		if (num(p.edgeOffset, "Start inside the edge") && p.edgeOffset <= 0)
			errors.push("Start inside the edge must be greater than 0.");
		if (p.edgeOffset > LIMITS_MM.maxSearch * k) errors.push(`Start inside the edge is implausibly large (max. ${limit(LIMITS_MM.maxSearch)}).`);
		if (num(p.xyClearance, "Side clearance")) {
			if (p.xyClearance <= 0) errors.push("Side clearance must be greater than 0.");
			if (p.xyClearance > LIMITS_MM.maxClearance * k) errors.push(`Side clearance is implausibly large (max. ${limit(LIMITS_MM.maxClearance)}).`);
			if (Number.isFinite(p.searchDistance) && p.searchDistance <= p.xyClearance)
				errors.push("Search distance must be greater than the side clearance, otherwise the edge is never reached.");
		}
		if (num(p.safeZ, "Safe Z")) {
			if (p.safeZ < LIMITS_MM.minSafeZ * k) errors.push(`Safe Z is too small (min. ${limit(LIMITS_MM.minSafeZ)}).`);
			else if (p.safeZ > LIMITS_MM.maxSafeZ * k) errors.push(`Safe Z is implausibly large (max. ${limit(LIMITS_MM.maxSafeZ)}).`);
			// otherwise "go to safe height" after the Z touch would be a rapid downward
			else if (p.safeZ < p.retract) errors.push("Safe Z must not be smaller than the retract distance.");
		}
	}
	if ((op.kind === "edge" || op.kind === "inside-corner") && num(p.finalLift, "Z lift at the end")) {
		if (p.finalLift < 0) errors.push("Z lift at the end must not be negative.");
		if (p.finalLift > LIMITS_MM.maxLift * k) errors.push(`Z lift at the end is implausibly large (max. ${limit(LIMITS_MM.maxLift)}).`);
	}
	if (!Number.isInteger(p.wcs) || p.wcs < 0 || p.wcs > 6)
		errors.push("Coordinate system must be P0 (active) or G54–G59.");

	return errors;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** Fixed precision (3 decimals mm, 4 inch), trailing zeros removed, never "-0". */
export function fmt(n: number, units: Units): string {
	const s = n.toFixed(units === "mm" ? 3 : 4).replace(/\.?0+$/, "");
	return s === "-0" ? "0" : s;
}

function wcsLabel(wcs: number): string {
	return wcs === 0 ? "P0 = active coordinate system" : `P${wcs} = G${53 + wcs}`;
}

// ---------------------------------------------------------------------------
// Program builder
// ---------------------------------------------------------------------------

class Program {
	readonly lines: string[] = [];
	constructor(private readonly p: ProbeParams) {}

	n(v: number): string {
		return fmt(v, this.p.units);
	}
	add(line: string): void {
		this.lines.push(line);
	}
	comment(text: string): void {
		// Parentheses cannot nest in G-code comments; keep comments ASCII-safe.
		this.lines.push(`(${text.replace(/[()]/g, "")})`);
	}
	blank(): void {
		this.lines.push("");
	}

	/**
	 * Probe one axis in incremental mode (caller must be in G91), set the WCS
	 * at the contact point, then back off. `value` is the coordinate the
	 * contact point gets.
	 */
	probe(axis: Axis, sign: Sign, value: number, what: string): void {
		const p = this.p;
		this.comment(`${what}: probe toward ${axis}${sign > 0 ? "+" : "-"}`);
		this.add(`G38.2 ${axis}${this.n(sign * p.searchDistance)} F${this.n(p.fastFeed)}`);
		if (p.twoStage) {
			this.retract(axis, sign);
			this.add(`G38.2 ${axis}${this.n(sign * 2 * p.retract)} F${this.n(p.slowFeed)}`);
		}
		this.comment(`Set zero: contact point = ${axis}${this.n(value)}`);
		this.add("G90");
		this.add(`G10 L20 P${p.wcs} ${axis}${this.n(value)}`);
		this.add("G91");
		this.retract(axis, sign);
	}

	/** Back off from the contact as a feed move (G1 at the travel feed), never a rapid. Caller is in G91. */
	retract(axis: Axis, sign: Sign): void {
		this.add(`G1 ${axis}${this.n(-sign * this.p.retract)} F${this.n(this.p.travelFeed)}`);
	}

	probeZ(): void {
		this.probe("Z", -1, 0, "Z surface");
	}

	/** Radius-compensated coordinate of the contact point when probing toward `sign`: the edge becomes 0. */
	edgeValue(sign: Sign): number {
		return -sign * (this.p.probeDiameter / 2);
	}

	/** From a known Z (after probeZ): go to safe Z, step out past the edge, guarded plunge, probe the edge, go back up. */
	outsideEdge(axis: "X" | "Y", sign: Sign): void {
		const p = this.p;
		const r = p.probeDiameter / 2;
		this.comment(`${axis} edge: go to safe height, move out beside the workpiece`);
		this.add("G90");
		this.add(`G0 Z${this.n(p.safeZ)}`);
		this.add("G91");
		this.add(`G0 ${axis}${this.n(-sign * (p.edgeOffset + p.xyClearance + r))}`);
		// From safe Z down to the probing depth. G38.3 stops on contact, so a wrong start position cannot crash the probe.
		this.comment("Guarded plunge to probing depth beside the workpiece - stops on contact");
		this.add(`G38.3 Z${this.n(-(p.safeZ + p.probeDepth))} F${this.n(p.fastFeed)}`);
		this.probe(axis, sign, this.edgeValue(sign), `${axis} edge`);
		this.add("G90");
		this.add(`G0 Z${this.n(p.safeZ)}`);
	}

	/**
	 * Rapid to the new X/Y zero at the current (safe) height, in the system just set.
	 * Only for sequences that probed Z first, so the height is known to clear the top.
	 */
	returnToZero(axes: Array<"X" | "Y">): void {
		this.comment("Move to the new zero point at safe height");
		this.add("G90");
		this.add(`G0 ${axes.map((a) => `${a}0`).join(" ")}`);
	}
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function generate(op: Operation, p: ProbeParams): GenerateResult {
	const errors = validate(op, p);
	if (errors.length > 0) return { ok: false, errors, gcode: "" };

	const prog = new Program(p);
	const u = p.units === "mm" ? "mm" : "inch";

	prog.comment(`Edge Finder v${GENERATOR_VERSION} - ${operationLabel(op)}`);
	prog.comment("UNVERIFIED - check line by line before running");
	prog.comment("First run: keep a hand on the E-stop, test the probe first");
	prog.comment(
		`Probe D=${prog.n(p.probeDiameter)} ${u}, F=${prog.n(p.fastFeed)}` +
			(p.twoStage ? `/${prog.n(p.slowFeed)}` : "") +
			`, travel F=${prog.n(p.travelFeed)}` +
			`, search=${prog.n(p.searchDistance)}, retract=${prog.n(p.retract)}, ${wcsLabel(p.wcs)}`,
	);
	prog.comment(`Start: ${startInstruction(op, p)}`);
	prog.blank();
	prog.add(p.units === "mm" ? "G21" : "G20");
	prog.add("G94");
	if (p.wcs > 0) {
		// Absolute moves after G10 L20 must run in the system that was just set.
		prog.comment(`Activate coordinate system G${53 + p.wcs} - it stays active afterwards`);
		prog.add(`G${53 + p.wcs}`);
	}
	prog.add("G91");
	prog.blank();

	switch (op.kind) {
		case "edge": {
			const { axis, sign } = DIRECTIONS[op.direction];
			prog.probe(axis, sign, prog.edgeValue(sign), `${axis} edge`);
			if (p.finalLift > 0) {
				prog.comment("Lift Z");
				prog.add(`G0 Z${prog.n(p.finalLift)}`);
			}
			break;
		}
		case "z":
			prog.probeZ();
			break;
		case "outside-edge": {
			const { axis, sign } = DIRECTIONS[op.direction];
			prog.probeZ();
			prog.blank();
			prog.outsideEdge(axis, sign);
			prog.blank();
			prog.returnToZero([axis]);
			break;
		}
		case "outside-corner": {
			const { sx, sy } = OUTSIDE_CORNER[op.corner];
			prog.probeZ();
			prog.blank();
			prog.outsideEdge("X", sx);
			prog.blank();
			prog.comment("Back above the workpiece, then to the Y edge");
			prog.add(`G0 X${prog.n(sx * p.edgeOffset)}`);
			prog.outsideEdge("Y", sy);
			prog.blank();
			prog.returnToZero(["X", "Y"]);
			break;
		}
		case "inside-corner": {
			const { sx, sy } = OUTSIDE_CORNER[op.corner];
			// Inside a pocket the probe moves toward the walls, i.e. opposite to the outside case.
			prog.probe("X", (-sx) as Sign, prog.edgeValue((-sx) as Sign), "X wall");
			prog.blank();
			prog.probe("Y", (-sy) as Sign, prog.edgeValue((-sy) as Sign), "Y wall");
			if (p.finalLift > 0) {
				prog.comment("Lift Z");
				prog.add(`G0 Z${prog.n(p.finalLift)}`);
			}
			break;
		}
	}

	prog.blank();
	prog.add("G90");
	prog.comment("End");
	return { ok: true, errors: [], gcode: prog.lines.join("\n") + "\n" };
}

/** Plain-language start position the operator must set up by hand. */
export function startInstruction(op: Operation, p: ProbeParams): string {
	const u = p.units === "mm" ? "mm" : "inch";
	switch (op.kind) {
		case "edge":
			return `probe at probing depth beside the edge, max. ${fmt(p.searchDistance, p.units)} ${u} away, travel direction ${op.direction}`;
		case "z":
			return `probe above the surface, max. ${fmt(p.searchDistance, p.units)} ${u} away`;
		case "outside-edge":
			return `probe above the workpiece, ${fmt(p.edgeOffset, p.units)} ${u} inside the edge, max. ${fmt(p.searchDistance, p.units)} ${u} above the surface`;
		case "outside-corner":
			return `probe above the workpiece, ${fmt(p.edgeOffset, p.units)} ${u} inside both edges of the corner ${CORNER_LABEL[op.corner]}, max. ${fmt(p.searchDistance, p.units)} ${u} above the surface`;
		case "inside-corner":
			return `probe in the pocket at probing depth near the corner ${CORNER_LABEL[op.corner]}, max. ${fmt(p.searchDistance, p.units)} ${u} from both walls`;
	}
}

export const DEFAULT_PARAMS: ProbeParams = {
	units: "mm",
	probeDiameter: 2,
	fastFeed: 300,
	travelFeed: 600,
	slowFeed: 30,
	twoStage: true,
	searchDistance: 20,
	retract: 2,
	probeDepth: 3,
	edgeOffset: 10,
	xyClearance: 5,
	safeZ: 5,
	finalLift: 5,
	wcs: 0,
};
