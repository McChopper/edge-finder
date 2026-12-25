import { describe, expect, it } from "vitest";
import { DEFAULT_PARAMS, fmt, generate, validate } from "./generate";
import type { Corner, Direction, Operation, ProbeParams } from "./types";

// ---------------------------------------------------------------------------
// Minimal machine simulator (G20/G21, G90/G91, G0/G1, G38.2, guarded G38.3, G10 L20).
// Executes the generated program against a virtual workpiece and fails on
// collisions, so the tests check geometry, not just text.
// ---------------------------------------------------------------------------

type Vec = { X: number; Y: number; Z: number };
type AxisKey = keyof Vec;

interface World {
	/** Probe tip position (machine coords) where moving along axis/sign makes contact, or null. */
	contact(pos: Vec, axis: AxisKey, sign: number): number | null;
	/** True if the probe at this position overlaps material. */
	collides(pos: Vec): boolean;
}

/** Solid box with its top at zTop. */
function boxWorld(b: { x0: number; x1: number; y0: number; y1: number; zTop: number }, r: number): World {
	const inXY = (p: Vec, grow: number) =>
		p.X > b.x0 - grow && p.X < b.x1 + grow && p.Y > b.y0 - grow && p.Y < b.y1 + grow;
	const eps = 1e-9;
	return {
		collides: (p) =>
			p.Z < b.zTop - eps && inXY(p, r - eps),
		contact(p, axis, sign) {
			if (axis === "Z") {
				return sign < 0 && inXY(p, 0) && p.Z >= b.zTop ? b.zTop : null;
			}
			if (p.Z >= b.zTop) return null;
			if (axis === "X") {
				if (p.Y <= b.y0 || p.Y >= b.y1) return null;
				if (sign > 0 && p.X <= b.x0 - r) return b.x0 - r;
				if (sign < 0 && p.X >= b.x1 + r) return b.x1 + r;
			} else {
				if (p.X <= b.x0 || p.X >= b.x1) return null;
				if (sign > 0 && p.Y <= b.y0 - r) return b.y0 - r;
				if (sign < 0 && p.Y >= b.y1 + r) return b.y1 + r;
			}
			return null;
		},
	};
}

/** Pocket (open region) in solid material whose top is at zTop. */
function pocketWorld(b: { x0: number; x1: number; y0: number; y1: number; zTop: number }, r: number): World {
	const inside = (p: Vec) => p.X >= b.x0 + r && p.X <= b.x1 - r && p.Y >= b.y0 + r && p.Y <= b.y1 - r;
	return {
		collides: (p) => p.Z < b.zTop && !inside(p),
		contact(p, axis, sign) {
			if (axis === "Z" || p.Z >= b.zTop) return null;
			if (axis === "X") return sign > 0 ? b.x1 - r : b.x0 + r;
			return sign > 0 ? b.y1 - r : b.y0 + r;
		},
	};
}

interface SimResult {
	/** Work offset (machine coordinate of work zero) per axis that was set. */
	offset: Partial<Vec>;
	pos: Vec;
	/** Active coordinate system at the end (1 = G54). */
	active: number;
	probes: number;
}

function simulate(gcode: string, world: World, start: Vec): SimResult {
	const pos = { ...start };
	// Work offsets per coordinate system (1 = G54 … 6 = G59); G54 is active at start.
	const systems: Record<number, Partial<Vec>> = {};
	let active = 1;
	let relative = false;
	let probes = 0;

	const work = (axis: AxisKey) => {
		const o = (systems[active] ?? {})[axis];
		if (o === undefined) throw new Error(`absolute ${axis} move before ${axis} is known`);
		return o;
	};

	const moveTo = (target: Vec, line: string) => {
		const steps = 200;
		for (let i = 1; i <= steps; i++) {
			const t = i / steps;
			const p = {
				X: pos.X + (target.X - pos.X) * t,
				Y: pos.Y + (target.Y - pos.Y) * t,
				Z: pos.Z + (target.Z - pos.Z) * t,
			};
			if (world.collides(p)) throw new Error(`collision during "${line}" at ${JSON.stringify(p)}`);
		}
		Object.assign(pos, target);
	};

	for (const raw of gcode.split("\n")) {
		const line = raw.replace(/\(.*?\)/g, "").trim();
		if (!line) continue;
		const words = Object.fromEntries(
			[...line.matchAll(/([A-Z])(-?[\d.]+)/g)].map((m) => [m[1], Number(m[2])]),
		) as Record<string, number>;
		const g = line.match(/^G(\d+(?:\.\d+)?)/)?.[1];

		if (g === "21" || g === "20" || g === "94") continue;
		if (g && /^5[4-9]$/.test(g)) { active = Number(g) - 53; continue; }
		if (g === "90") { relative = false; continue; }
		if (g === "91") { relative = true; continue; }

		if (g === "10") {
			expect(words.L).toBe(20);
			const target = words.P === 0 ? active : words.P;
			systems[target] ??= {};
			for (const a of ["X", "Y", "Z"] as AxisKey[]) {
				if (a in words) systems[target][a] = pos[a] - words[a];
			}
			continue;
		}

		const target = { ...pos };
		const axes = (["X", "Y", "Z"] as AxisKey[]).filter((a) => a in words);
		for (const a of axes) target[a] = relative ? pos[a] + words[a] : work(a) + words[a];

		if (g === "0" || g === "1") {
			if (g === "1") expect(words.F).toBeGreaterThan(0);
			moveTo(target, line);
			continue;
		}
		if (g === "38.3") {
			// guarded plunge: must reach its end without contact, otherwise the run is aborted there
			expect(relative).toBe(true);
			expect(axes).toEqual(["Z"]);
			moveTo(target, line);
			continue;
		}
		if (g === "38.2") {
			expect(relative).toBe(true);
			expect(axes).toHaveLength(1);
			const a = axes[0];
			const sign = Math.sign(words[a]);
			const hit = world.contact(pos, a, sign);
			const reach = pos[a] + words[a];
			if (hit === null || (sign > 0 ? hit > reach : hit < reach)) {
				throw new Error(`no contact within search distance: "${line}" from ${JSON.stringify(pos)}`);
			}
			const stop = { ...pos, [a]: hit };
			moveTo(stop, line);
			probes++;
			continue;
		}
		throw new Error(`unsupported line: ${line}`);
	}
	return { offset: systems[active] ?? {}, pos, probes, active };
}

// ---------------------------------------------------------------------------

const P: ProbeParams = { ...DEFAULT_PARAMS };
const r = P.probeDiameter / 2;
// Workpiece: X 100..200, Y 50..150, top at Z -40 (machine coords).
const BOX = { x0: 100, x1: 200, y0: 50, y1: 150, zTop: -40 };
const near = (a: number | undefined, b: number) => expect(a).toBeCloseTo(b, 6);

describe("edge (pre-positioned)", () => {
	const cases: Array<[Direction, Vec, AxisKey, number]> = [
		["X+", { X: 100 - r - 5, Y: 100, Z: -43 }, "X", BOX.x0],
		["X-", { X: 200 + r + 5, Y: 100, Z: -43 }, "X", BOX.x1],
		["Y+", { X: 150, Y: 50 - r - 5, Z: -43 }, "Y", BOX.y0],
		["Y-", { X: 150, Y: 150 + r + 5, Z: -43 }, "Y", BOX.y1],
	];
	for (const [direction, start, axis, edge] of cases) {
		it(`${direction} puts work zero on the edge`, () => {
			const res = generate({ kind: "edge", direction }, P);
			expect(res.ok).toBe(true);
			const sim = simulate(res.gcode, boxWorld(BOX, r), start);
			near(sim.offset[axis], edge);
			expect(sim.probes).toBe(2);
			near(sim.pos.Z, start.Z + P.finalLift);
		});
	}

	it("works on an inside edge too (pocket wall)", () => {
		const pocket = { x0: 0, x1: 60, y0: 0, y1: 40, zTop: -10 };
		const res = generate({ kind: "edge", direction: "X-" }, P);
		const sim = simulate(res.gcode, pocketWorld(pocket, r), { X: 8, Y: 20, Z: -13 });
		near(sim.offset.X, pocket.x0);
	});

	it("single-stage probing touches once", () => {
		const res = generate({ kind: "edge", direction: "X+" }, { ...P, twoStage: false });
		const sim = simulate(res.gcode, boxWorld(BOX, r), { X: 90, Y: 100, Z: -43 });
		expect(sim.probes).toBe(1);
		near(sim.offset.X, BOX.x0);
	});
});

describe("z", () => {
	it("sets Z0 on the surface with a 3D probe", () => {
		const res = generate({ kind: "z" }, P);
		const sim = simulate(res.gcode, boxWorld(BOX, r), { X: 150, Y: 100, Z: -30 });
		near(sim.offset.Z, BOX.zTop);
	});
	it("ignores a touch plate thickness left over in settings saved before v0.7.0", () => {
		const old = { ...P, plateThickness: 15 };
		expect(generate({ kind: "z" }, old).gcode).toBe(generate({ kind: "z" }, P).gcode);
	});
});

describe("outside edge from above", () => {
	const cases: Array<[Direction, Vec, AxisKey, number]> = [
		["X+", { X: 110, Y: 100, Z: -30 }, "X", BOX.x0],
		["X-", { X: 190, Y: 100, Z: -30 }, "X", BOX.x1],
		["Y+", { X: 150, Y: 60, Z: -30 }, "Y", BOX.y0],
		["Y-", { X: 150, Y: 140, Z: -30 }, "Y", BOX.y1],
	];
	for (const [direction, start, axis, edge] of cases) {
		it(`${direction} sets Z and the edge without collision`, () => {
			const res = generate({ kind: "outside-edge", direction }, P);
			const sim = simulate(res.gcode, boxWorld(BOX, r), start);
			near(sim.offset.Z, BOX.zTop);
			near(sim.offset[axis], edge);
			near(sim.pos.Z, BOX.zTop + P.safeZ);
			// Ends over the new zero of the probed axis, at safe height; the other axis is unchanged.
			near(sim.pos[axis], edge);
			const other: AxisKey = axis === "X" ? "Y" : "X";
			near(sim.pos[other], start[other]);
		});
	}
});

describe("outside corner (XYZ)", () => {
	const cases: Array<[Corner, Vec, number, number]> = [
		["front-left", { X: 110, Y: 60, Z: -30 }, BOX.x0, BOX.y0],
		["front-right", { X: 190, Y: 60, Z: -30 }, BOX.x1, BOX.y0],
		["back-left", { X: 110, Y: 140, Z: -30 }, BOX.x0, BOX.y1],
		["back-right", { X: 190, Y: 140, Z: -30 }, BOX.x1, BOX.y1],
	];
	for (const [corner, start, x, y] of cases) {
		it(`${corner} puts X0/Y0/Z0 on the corner`, () => {
			const res = generate({ kind: "outside-corner", corner }, P);
			const sim = simulate(res.gcode, boxWorld(BOX, r), start);
			near(sim.offset.X, x);
			near(sim.offset.Y, y);
			near(sim.offset.Z, BOX.zTop);
			expect(sim.probes).toBe(6);
			// Ends over the new X/Y zero at safe height (simulator checks every move for collisions).
			near(sim.pos.X, x);
			near(sim.pos.Y, y);
			near(sim.pos.Z, BOX.zTop + P.safeZ);
			expect(res.gcode).toMatch(/^G0 X0 Y0$/m);
		});
	}
	it("works in inch", () => {
		const inch: ProbeParams = {
			...P, units: "inch", probeDiameter: 0.08, fastFeed: 6, travelFeed: 24, slowFeed: 1, searchDistance: 0.8,
			retract: 0.08, probeDepth: 0.12, edgeOffset: 0.4, xyClearance: 0.2, safeZ: 0.2,
		};
		const b = { x0: 4, x1: 8, y0: 2, y1: 6, zTop: -1.5 };
		const res = generate({ kind: "outside-corner", corner: "front-left" }, inch);
		expect(res.gcode).toContain("G20");
		const sim = simulate(res.gcode, boxWorld(b, 0.04), { X: 4.4, Y: 2.4, Z: -1 });
		near(sim.offset.X, 4);
		near(sim.offset.Y, 2);
		near(sim.offset.Z, -1.5);
	});
});

describe("coordinate system other than the active one", () => {
	it("outside corner with G56 sets and moves in G56, no collision", () => {
		const res = generate({ kind: "outside-corner", corner: "front-left" }, { ...P, wcs: 3 });
		expect(res.gcode).toContain("G56");
		const sim = simulate(res.gcode, boxWorld(BOX, r), { X: 110, Y: 60, Z: -30 });
		expect(sim.active).toBe(3);
		near(sim.offset.X, BOX.x0);
		near(sim.offset.Y, BOX.y0);
		near(sim.offset.Z, BOX.zTop);
		// The return move runs in G56, i.e. onto the zero that was just set there.
		near(sim.pos.X, BOX.x0);
		near(sim.pos.Y, BOX.y0);
	});
	it("P0 does not switch systems", () => {
		expect(generate({ kind: "outside-corner", corner: "front-left" }, P).gcode).not.toMatch(/^G5[4-9]$/m);
	});
});

describe("inside corner (pocket)", () => {
	const pocket = { x0: 0, x1: 60, y0: 0, y1: 40, zTop: -10 };
	const cases: Array<[Corner, Vec, number, number]> = [
		["front-left", { X: 8, Y: 8, Z: -13 }, pocket.x0, pocket.y0],
		["front-right", { X: 52, Y: 8, Z: -13 }, pocket.x1, pocket.y0],
		["back-left", { X: 8, Y: 32, Z: -13 }, pocket.x0, pocket.y1],
		["back-right", { X: 52, Y: 32, Z: -13 }, pocket.x1, pocket.y1],
	];
	for (const [corner, start, x, y] of cases) {
		it(`${corner} puts X0/Y0 on the pocket corner`, () => {
			const res = generate({ kind: "inside-corner", corner }, P);
			const sim = simulate(res.gcode, pocketWorld(pocket, r), start);
			near(sim.offset.X, x);
			near(sim.offset.Y, y);
			expect(sim.offset.Z).toBeUndefined();
		});
	}
});

describe("return to zero only where the top surface is known", () => {
	it("edge, inside corner and Z do not move onto X0/Y0 (height above the top is unknown)", () => {
		for (const op of [
			{ kind: "edge", direction: "X+" }, { kind: "inside-corner", corner: "front-left" }, { kind: "z" },
		] as Operation[]) {
			expect(generate(op, P).gcode).not.toMatch(/^G0 [XY]0( [XY]0)?$/m);
		}
	});
	it("outside edge and outside corner return at safe Z, after the last zero is set", () => {
		for (const [op, move] of [
			[{ kind: "outside-edge", direction: "Y-" }, "G0 Y0"],
			[{ kind: "outside-corner", corner: "back-right" }, "G0 X0 Y0"],
		] as Array<[Operation, string]>) {
			const lines = generate(op, P).gcode.split("\n").filter((l) => l && !l.startsWith("("));
			const i = lines.indexOf(move);
			expect(i).toBeGreaterThan(lines.lastIndexOf(`G0 Z${P.safeZ}`));
			expect(lines.slice(0, i).some((l) => l.startsWith("G10"))).toBe(true);
			expect(lines.slice(i).some((l) => /^G(10|38|1 )/.test(l))).toBe(false);
		}
	});
});

describe("output format", () => {
	it("marks the program as unchecked and ends in absolute mode", () => {
		const { gcode } = generate({ kind: "edge", direction: "X+" }, P);
		expect(gcode).toContain("UNVERIFIED");
		expect(gcode.trim().split("\n").filter((l) => !l.startsWith("(")).pop()).toBe("G90");
	});
	it("writes the chosen coordinate system", () => {
		expect(generate({ kind: "z" }, { ...P, wcs: 1 }).gcode).toContain("G10 L20 P1 Z0");
		expect(generate({ kind: "z" }, P).gcode).toContain("G10 L20 P0 Z0");
	});
	it("uses only ASCII and no nested parentheses", () => {
		const ops: Operation[] = [
			{ kind: "edge", direction: "Y-" }, { kind: "z" }, { kind: "outside-edge", direction: "X+" },
			{ kind: "outside-corner", corner: "back-right" }, { kind: "inside-corner", corner: "front-left" },
		];
		for (const op of ops) {
			const { gcode } = generate(op, P);
			expect(gcode).toMatch(/^[\x20-\x7e\n]*$/);
			for (const l of gcode.split("\n")) expect(l).not.toMatch(/\([^)]*\(/);
		}
	});
	it("emits only whitelisted GRBL 1.1 lines", () => {
		const N = "-?\\d+(\\.\\d+)?";
		const ALLOWED = new RegExp(
			`^(G21|G20|G94|G90|G91|G5[4-9]|G0( [XYZ]${N})+|G1( [XYZ]${N})+ F${N}|G38\\.2 [XYZ]${N} F${N}|G38\\.3 Z-${N.slice(2)} F${N}|G10 L20 P[0-6]( [XYZ]${N})+)$`,
		);
		const ops: Operation[] = [
			{ kind: "edge", direction: "X-" }, { kind: "z" }, { kind: "outside-edge", direction: "Y+" },
			{ kind: "outside-corner", corner: "front-left" }, { kind: "inside-corner", corner: "back-right" },
		];
		for (const op of ops) {
			for (const params of [P, { ...P, twoStage: false }, { ...P, wcs: 3 as const }, { ...P, units: "inch" as const, probeDiameter: 0.08, fastFeed: 6, travelFeed: 24, slowFeed: 2, searchDistance: 0.6, retract: 0.08, probeDepth: 0.12, edgeOffset: 0.4, xyClearance: 0.2, safeZ: 0.2, finalLift: 0.2 }]) {
				const res = generate(op, params);
				expect(res.ok, res.errors.join("; ")).toBe(true);
				expect(res.gcode).not.toMatch(/[#[\]]|\bO\d/);
				for (const l of res.gcode.split("\n")) {
					const code = l.replace(/\(.*?\)/g, "").trim();
					if (code) expect(code).toMatch(ALLOWED);
				}
			}
		}
	});
	it("retracts after every G38.2 contact with G1 at the travel feed, never with G0", () => {
		for (const op of [{ kind: "edge", direction: "X+" }, { kind: "z" }, { kind: "outside-corner", corner: "back-left" }] as Operation[]) {
			const lines = generate(op, P).gcode.split("\n").filter((l) => l && !l.startsWith("("));
			lines.forEach((l, i) => {
				if (!l.startsWith("G38.2")) return;
				// Two-stage: the next line is the retract. After the final contact the
				// retract follows the zero block (G90 / G10 L20 / G91).
				const next = lines.slice(i + 1).find((x) => /^G[01] /.test(x));
				expect(next).toMatch(new RegExp(`^G1 [XYZ]-?\\d+(\\.\\d+)? F${P.travelFeed}$`));
			});
		}
		expect(generate({ kind: "edge", direction: "X+" }, P).gcode).toContain(`G1 X-${P.retract} F${P.travelFeed}`);
	});
	it("probes only with the probing feeds and positions only with the travel feed", () => {
		const params = { ...P, fastFeed: 250, slowFeed: 40, travelFeed: 700 };
		for (const op of [{ kind: "edge", direction: "Y-" }, { kind: "outside-corner", corner: "front-left" }, { kind: "inside-corner", corner: "back-left" }] as Operation[]) {
			const lines = generate(op, params).gcode.split("\n").filter((l) => /^G[13]/.test(l));
			const probes = lines.filter((l) => l.startsWith("G38.2"));
			expect(probes.length).toBeGreaterThan(0);
			// Two-stage: first touch fast, second touch slow, alternating.
			probes.forEach((l, i) => expect(l).toMatch(new RegExp(` F${i % 2 === 0 ? 250 : 40}$`)));
			for (const l of lines.filter((x) => x.startsWith("G1 "))) expect(l).toMatch(/ F700$/);
		}
		// The plunge beside the workpiece may touch: a guarded probing move at the fast probing feed.
		expect(generate({ kind: "outside-edge", direction: "X+" }, params).gcode).toMatch(/^G38\.3 Z-8 F250$/m);
	});
	it("never goes down beside the workpiece without the guard", () => {
		for (const op of [{ kind: "outside-edge", direction: "X+" }, { kind: "outside-corner", corner: "back-right" }] as Operation[]) {
			const lines = generate(op, P).gcode.split("\n");
			expect(lines.filter((l) => /^G[01] Z-/.test(l))).toEqual([]);
			lines.forEach((l, i) => l.startsWith("G38.3") && expect(lines.slice(i + 1).find((x) => /^G/.test(x))).toMatch(/^G38\.2 [XY]/));
		}
	});
	it("refuses heights and distances that are almost certainly a typo", () => {
		const errs = (patch: Partial<ProbeParams>, op: Operation = { kind: "outside-corner", corner: "front-left" }) => validate(op, { ...P, ...patch }).join(" ");
		expect(errs({ safeZ: 0.1 })).toMatch(/Safe Z is too small/);
		expect(errs({ safeZ: 9999 })).toMatch(/Safe Z is implausibly large/);
		expect(errs({ safeZ: 5, retract: 15 })).toMatch(/smaller than the retract/);
		expect(errs({ xyClearance: 2000, searchDistance: 90 })).toMatch(/Side clearance is implausibly large/);
		expect(errs({ retract: 0.00001 })).toMatch(/Retract distance is too small/);
		expect(errs({ finalLift: 9999 }, { kind: "edge", direction: "X+" })).toMatch(/Z lift .* implausibly large/);
		expect(errs({})).toBe("");
	});
	it("formats numbers without trailing zeros or negative zero", () => {
		expect(fmt(2, "mm")).toBe("2");
		expect(fmt(-0.0001, "mm")).toBe("0");
		expect(fmt(1.23456, "mm")).toBe("1.235");
		expect(fmt(0.12345, "inch")).toBe("0.1235");
	});
});

describe("validation blocks unsafe input", () => {
	const bad: Array<[string, Partial<ProbeParams>, Operation]> = [
		["zero diameter", { probeDiameter: 0 }, { kind: "edge", direction: "X+" }],
		["NaN feed", { fastFeed: Number.NaN }, { kind: "z" }],
		["feed too high", { fastFeed: 5000 }, { kind: "z" }],
		["slow > fast", { slowFeed: 500 }, { kind: "z" }],
		["zero travel feed", { travelFeed: 0 }, { kind: "edge", direction: "X+" }],
		["NaN travel feed", { travelFeed: Number.NaN }, { kind: "z" }],
		["travel feed too high", { travelFeed: 5000 }, { kind: "z" }],
		["retract >= search", { retract: 20 }, { kind: "z" }],
		["search too long", { searchDistance: 500 }, { kind: "z" }],
		["search <= clearance", { xyClearance: 25 }, { kind: "outside-edge", direction: "X+" }],
		["zero safe Z", { safeZ: 0 }, { kind: "outside-corner", corner: "front-left" }],
		["implausible depth", { probeDepth: 60 }, { kind: "outside-corner", corner: "front-left" }],
		["implausible diameter", { probeDiameter: 50 }, { kind: "edge", direction: "X+" }],
		["zero depth", { probeDepth: 0 }, { kind: "outside-corner", corner: "front-left" }],
		["negative lift", { finalLift: -1 }, { kind: "inside-corner", corner: "front-left" }],
		["bad wcs", { wcs: 7 as ProbeParams["wcs"] }, { kind: "z" }],
	];
	for (const [name, patch, op] of bad) {
		it(name, () => {
			const res = generate(op, { ...P, ...patch });
			expect(res.ok).toBe(false);
			expect(res.gcode).toBe("");
			expect(res.errors.length).toBeGreaterThan(0);
		});
	}
	it("defaults are valid for every operation", () => {
		expect(validate({ kind: "outside-corner", corner: "front-left" }, P)).toEqual([]);
	});
	it("ignores parameters an operation does not use", () => {
		expect(generate({ kind: "z" }, { ...P, probeDiameter: 0 }).ok).toBe(true);
	});
});

describe("safety: no machine I/O in the generator", () => {
	it("generator module does not import the SDK", async () => {
		const { readFileSync } = await import("node:fs");
		const src = readFileSync(new URL("./generate.ts", import.meta.url), "utf8");
		expect(src).not.toMatch(/gsender-plugin-sdk/);
	});
});
