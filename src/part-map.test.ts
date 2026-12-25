import { describe, expect, it } from "vitest";
import { SCENES } from "./sketches";
import { directionFromSkew, isSingle, isVariantOn, partMap, partView, type Place, type ProbeMode, skewFromDirection, variantsOf } from "./part-map";

const place = (patch: Partial<Place> = {}): Place => ({ mode: "edge", direction: "X+", corner: "front-left", calibKind: "inside", ...patch });
const hits = (svg: string) => [...svg.matchAll(/<g class="pm-hit"[^>]*>/g)].map((m) => m[0]);
const attr = (tag: string, name: string) => tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1];
const pressed = (p: Place) => hits(partMap(p)).filter((h) => attr(h, "aria-pressed") === "true");

/** Everything that is probed on the workpiece; the calibration is opened from the settings. */
const ALL: ProbeMode[] = ["edge", "z", "outside-edge", "outside-corner", "inside-corner", "rect-outside", "rect-inside", "bore", "boss", "z-average", "skew"];

describe("workpiece map", () => {
	it("reaches every probing mode by a place or one of its variants", () => {
		const places = hits(partMap(place())).map((h) => attr(h, "data-mode") as ProbeMode);
		const reachable = new Set(places.flatMap((m) => [m, ...variantsOf(m).map((v) => v.mode)]));
		expect([...reachable].sort()).toEqual([...ALL].sort());
	});

	it("marks nothing when the selection was cleared, but every place can still be tapped", () => {
		const all = hits(partMap(place({ mode: "z" }), false, true));
		expect(all).toHaveLength(hits(partMap(place())).length);
		expect(all.filter((h) => attr(h, "aria-pressed") === "true")).toHaveLength(0);
	});

	it("marks exactly one place for every mode, direction and corner", () => {
		for (const mode of ALL)
			for (const direction of ["X+", "X-", "Y+", "Y-"] as const)
				for (const corner of ["front-left", "front-right", "back-left", "back-right"] as const) {
					const on = pressed(place({ mode, direction, corner }));
					expect(on, `${mode} ${direction} ${corner}`).toHaveLength(1);
					expect(attr(on[0], "data-mode")).toBe(mode);
					if (attr(on[0], "data-direction")) expect(attr(on[0], "data-direction")).toBe(direction);
					if (attr(on[0], "data-corner")) expect(attr(on[0], "data-corner")).toBe(corner);
				}
	});

	it("probes each edge toward the workpiece", () => {
		const byLabel = Object.fromEntries(hits(partMap(place())).map((h) => [attr(h, "aria-label"), attr(h, "data-direction")]));
		expect(byLabel).toMatchObject({ "Left edge": "X+", "Right edge": "X-", "Front edge": "Y+", "Back edge": "Y-" });
	});

	it("keeps the way of probing when another edge is tapped", () => {
		const edges = hits(partMap(place({ mode: "skew" }))).filter((h) => attr(h, "data-direction"));
		expect(edges.map((h) => attr(h, "data-mode"))).toEqual(["skew", "skew", "skew", "skew"]);
	});

	it("translates the edge into the skew parameters and back", () => {
		expect(skewFromDirection("X+")).toEqual({ skewEdge: "y", skewDir: 1 });
		expect(skewFromDirection("Y-")).toEqual({ skewEdge: "x", skewDir: -1 });
		for (const d of ["X+", "X-", "Y+", "Y-"] as const) {
			const s = skewFromDirection(d);
			expect(directionFromSkew(s.skewEdge, s.skewDir)).toBe(d);
		}
	});

	it("offers both references for the calibration", () => {
		for (const calibKind of ["inside", "outside"] as const) {
			const p = place({ mode: "calibrate", calibKind });
			expect(pressed(p)).toHaveLength(0); // hidden from the workpiece
			expect(variantsOf("calibrate").filter((v) => isVariantOn(v, p)).map((v) => v.calibKind)).toEqual([calibKind]);
		}
	});

	it("draws clean markup inside the picture", () => {
		const svg = partMap(place());
		expect(svg).not.toMatch(/NaN|undefined|Infinity|<script/);
		for (const [, x, y] of svg.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)) {
			expect(Number(x)).toBeGreaterThan(0);
			expect(Number(x)).toBeLessThan(320);
			expect(Number(y)).toBeGreaterThan(0);
			expect(Number(y)).toBeLessThan(200);
		}
	});

	it("puts the front left corner mark on the corner of the rendered block", () => {
		const [x0, , y0] = SCENES.part.box as number[];
		const r = SCENES.part.studio?.corner ?? 0;
		const at = (x: number, y: number) => partView([x, y, 0]).map((v) => Math.round(v * 10) / 10).join(" ");
		const group = partMap(place()).split("<g ").find((g) => g.includes('data-place="Outside corner front left"'));
		// from the left edge around the rounded corner to the front edge
		expect(group).toContain(`L${at(x0, y0 + r)}L`);
		expect(group).toContain(`L${at(x0 + r, y0)}L`);
	});

	it("takes all places out of the tab order while locked", () => {
		for (const h of hits(partMap(place(), true))) {
			expect(attr(h, "tabindex")).toBe("-1");
			expect(attr(h, "aria-disabled")).toBe("true");
		}
	});

	it("splits the modes between the two workflows", () => {
		expect(ALL.filter(isSingle)).toEqual(["edge", "z", "outside-edge", "outside-corner", "inside-corner"]);
	});
});
