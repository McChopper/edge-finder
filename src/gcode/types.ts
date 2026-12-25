// Pure data types for the probing G-code generator. No DOM, no SDK.

export type Units = "mm" | "inch";

/** Direction the probe travels while it searches for contact. */
export type Direction = "X+" | "X-" | "Y+" | "Y-";

/**
 * Corner, seen from above with X to the right and Y to the back.
 * "front-left" means the corner sits at the workpiece's minimum X and minimum Y.
 */
export type Corner = "front-left" | "front-right" | "back-left" | "back-right";

/** Work coordinate system written by G10 L20: 0 = active system, 1..6 = G54..G59. */
export type Wcs = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export type Operation =
	/** Single X/Y edge. Probe is already positioned beside the edge at probing depth (works for outside and inside edges). */
	| { kind: "edge"; direction: Direction }
	/** Z surface (3D probe directly on the workpiece). */
	| { kind: "z" }
	/** Outside edge from above: probe Z, move out past the edge, plunge, probe the edge. */
	| { kind: "outside-edge"; direction: Direction }
	/** Outside corner from above: probe Z, then the X and the Y edge. */
	| { kind: "outside-corner"; corner: Corner }
	/** Inside corner (pocket): probe already in the pocket at probing depth, probes both walls. */
	| { kind: "inside-corner"; corner: Corner };

export interface ProbeParams {
	units: Units;
	/** Probe tip / edge finder diameter. Its radius is compensated on X/Y. */
	probeDiameter: number;
	/** Feed for the first (fast) search. */
	fastFeed: number;
	/** Feed for G1 positioning moves: plunge beside the workpiece and back-off after a contact. */
	travelFeed: number;
	/** Feed for the second (slow) touch. Used only when twoStage is true. */
	slowFeed: number;
	twoStage: boolean;
	/** Maximum travel of the first search move. */
	searchDistance: number;
	/** Back-off distance after each contact. */
	retract: number;
	/** How far below the top surface X/Y contact is made (sequences that start from above). */
	probeDepth: number;
	/** How far inside the edge/corner the probe starts (sequences that start from above). */
	edgeOffset: number;
	/** Extra gap between probe and edge before plunging beside the workpiece. */
	xyClearance: number;
	/** Safe Z above the top surface for travel moves, once Z is known. */
	safeZ: number;
	/** Relative Z lift at the end of sequences that do not know Z (edge, inside corner). 0 = no lift. */
	finalLift: number;
	wcs: Wcs;
}

export interface GenerateResult {
	ok: boolean;
	/** Validation errors for the UI, one per problem. Empty when ok. */
	errors: string[];
	/** Generated program. Empty when not ok. */
	gcode: string;
}
