import { describe, expect, it } from "vitest";
import type { Corner, Direction } from "./gcode/types";
import { DEFAULT_MULTI, type MultiMode } from "./probe/session";
import { multiSketch, pictureUrl, project, SCENES, singleSketch, sketchKey } from "./sketches";

const DIRS: Direction[] = ["X+", "X-", "Y+", "Y-"];
const CORNERS: Corner[] = ["front-left", "front-right", "back-left", "back-right"];
const MODES: MultiMode[] = ["rect-outside", "rect-inside", "bore", "boss", "z-average", "calibrate", "skew"];

const ok = (svg: string) => {
	expect(svg.startsWith("<svg")).toBe(true);
	expect(svg.endsWith("</svg>")).toBe(true);
	expect(svg.match(/\bNaN\b|undefined|Infinity|<script|\son\w+=|https?:\/\/(?!www\.w3\.org\/2000\/svg)/)?.[0] ?? "").toBe("");
	// SMIL drops an animation silently when its lists do not match
	for (const [tag] of svg.matchAll(/<animate[^>]*>/g)) {
		const list = (name: string) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1].split(";");
		const times = (list("keyTimes") as string[]).map(Number);
		expect(list("values")).toHaveLength(times.length);
		expect(times[0]).toBe(0);
		times.forEach((t, i) => expect(t).toBeGreaterThanOrEqual(i ? times[i - 1] : 0));
		if (!tag.includes('calcMode="discrete"')) expect(times.at(-1)).toBe(1);
		if (tag.includes("keySplines")) expect(list("keySplines")).toHaveLength(times.length - 1);
	}
	expect(Number(svg.match(/data-still="([\d.]+)"/)?.[1])).toBeGreaterThan(0);
};
/** Every point the probe visits, relative to its start. */
const path = (svg: string) =>
	[...svg.matchAll(/<animateTransform[^>]*values="([^"]*)"/g)].at(-1)?.[1].split(";").map((p) => p.split(" ").map(Number)) as number[][];

describe("pictures", () => {
	it("every scene is rendered for both themes", () => {
		for (const name of [...Object.keys(SCENES), "probe"]) for (const theme of ["light", "dark"]) expect(pictureUrl(`${name}-${theme}`)).toBeTruthy();
	});
	it("looks straight from the front: X is horizontal, Y goes up", () => {
		expect(project([-30, 0, 0])[1]).toBeCloseTo(project([30, 0, 0])[1]);
		expect(project([0, -30, 0])[0]).toBeCloseTo(project([0, 30, 0])[0]);
		expect(project([0, 30, 0])[1]).toBeLessThan(project([0, -30, 0])[1]);
	});
	it("single program: every kind, direction and corner renders, large and as a tile", () => {
		for (const kind of ["edge", "z", "outside-edge", "outside-corner", "inside-corner"] as const)
			for (const d of DIRS) for (const c of CORNERS) for (const tile of [false, true]) ok(singleSketch(kind, d, c, tile));
		expect(singleSketch("edge", "Y-")).toContain(">Y0<");
		expect(singleSketch("edge", "Y-", "front-left", true)).not.toContain("<text");
	});
	it("single program: the picture follows the selected corner and direction", () => {
		const scene = (svg: string) => sketchKey(svg).replace(/<title>.*?<\/title>|aria-label="[^"]*"/gs, "");
		for (const kind of ["outside-corner", "inside-corner"] as const) expect(new Set(CORNERS.map((c) => scene(singleSketch(kind, "X+", c)))).size).toBe(4);
		for (const kind of ["edge", "outside-edge"] as const) expect(new Set(DIRS.map((d) => scene(singleSketch(kind, d)))).size).toBe(4);
	});
	it("edge: an X probing move is exactly horizontal and goes to the right side", () => {
		for (const d of ["X+", "X-"] as const) {
			const p = path(singleSketch("edge", d));
			expect(p.every(([, y]) => y === 0)).toBe(true);
			expect(Math.sign(p[1][0])).toBe(d === "X+" ? 1 : -1);
		}
	});
	it("a probe behind the workpiece is covered by it", () => {
		expect(singleSketch("edge", "Y-")).toContain("clip-path");
		expect(singleSketch("outside-corner", "X+", "back-right")).toContain("clip-path");
		expect(singleSketch("edge", "Y+")).not.toContain("clip-path");
		expect(singleSketch("outside-corner", "X+", "front-left")).not.toContain("clip-path");
	});
	it("the key ignores the per-call IDs", () => {
		expect(singleSketch("z")).not.toBe(singleSketch("z"));
		expect(sketchKey(singleSketch("z"))).toBe(sketchKey(singleSketch("z")));
	});
	it("multi-step: every mode and orientation renders, large and as a tile", () => {
		for (const m of MODES) {
			ok(multiSketch(m, undefined, true));
			for (const calibKind of ["inside", "outside"] as const)
				for (const calibCenter of [true, false])
					for (const axis of ["x", "y"] as const)
						for (const dir of [1, -1] as const)
							for (const off of [1, -1] as const)
								ok(multiSketch(m, { ...DEFAULT_MULTI, calibKind, calibCenter, calibAxis: axis, skewEdge: axis, skewDir: dir, skewOffsetDir: off }));
		}
	});
});
