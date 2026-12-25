// Mode picker: one rendered workpiece (scene "part" in src/pictures, with its own
// camera and a plain ground) with every place that can be probed. Tapping a place picks the probing mode
// together with the travel direction or corner. Pure string functions, no DOM, no SDK.

import type { Corner, Direction, Operation } from "./gcode/types";
import type { CalibKind, MultiMode, PlaneAxis } from "./probe/session";
import { arc, camera, n1, pictureUrl, poly as polyline, SCENES, type V3, VIEW } from "./sketches";

export type SingleKind = Operation["kind"];
export type ProbeMode = SingleKind | MultiMode;

/** What is selected right now; `direction` and `corner` only matter for the modes that use them. */
export interface Place {
	mode: ProbeMode;
	direction: Direction;
	corner: Corner;
	calibKind: CalibKind;
}

export interface Variant {
	mode: ProbeMode;
	label: string;
	calibKind?: CalibKind;
}

const SINGLE: readonly ProbeMode[] = ["edge", "z", "outside-edge", "outside-corner", "inside-corner"];
/** Is this way of probing the selected one? */
export const isVariantOn = (v: Variant, p: Place): boolean => v.mode === p.mode && (!v.calibKind || v.calibKind === p.calibKind);
export const isSingle = (m: ProbeMode): m is SingleKind => SINGLE.includes(m);

const EDGE_MODES: readonly ProbeMode[] = ["edge", "outside-edge", "skew"];
const TOP_MODES: readonly ProbeMode[] = ["z", "z-average"];

/** Different ways to probe the same place; empty when there is only one. */
export function variantsOf(mode: ProbeMode): Variant[] {
	if (EDGE_MODES.includes(mode))
		return [
			{ mode: "edge", label: "Edge only" },
			{ mode: "outside-edge", label: "Edge and Z" },
			{ mode: "skew", label: "Skew" },
		];
	if (TOP_MODES.includes(mode))
		return [
			{ mode: "z", label: "One point" },
			{ mode: "z-average", label: "Average of 5" },
		];
	// not a place on the workpiece: opened from the folded settings, the reference is chosen here
	if (mode === "calibrate")
		return [
			{ mode: "calibrate", label: "Ring gauge", calibKind: "inside" },
			{ mode: "calibrate", label: "Gauge block", calibKind: "outside" },
		];
	return [];
}

/** Travel direction ↔ the skew parameters: an edge probed in X runs along Y and vice versa. */
export function skewFromDirection(d: Direction): { skewEdge: PlaneAxis; skewDir: 1 | -1 } {
	return { skewEdge: d[0] === "X" ? "y" : "x", skewDir: d[1] === "+" ? 1 : -1 };
}
export function directionFromSkew(edge: PlaneAxis, dir: 1 | -1): Direction {
	return `${edge === "y" ? "X" : "Y"}${dir > 0 ? "+" : "-"}`;
}

// --- Geometry of the scene (mm, workpiece surface z = 0) -------------------------

const PART = SCENES.part;
export const partView = camera({ ...VIEW, ...PART.view });
const poly = (pts: V3[]) => polyline(pts, partView);
const CORNER = PART.studio?.corner ?? 0;
const [X0, X1, Y0, Y1] = PART.box as number[];
const [PW, PL, , PR] = PART.pocket as number[];
const [PX, PY] = PART.pocketAt as number[];
const [HX, HY] = PART.holeAt as number[];
const [BX, BY, BR, BH] = PART.boss as number[];
const CHAMFER = 0.9;

const closed = (pts: V3[]) => `${poly(pts)}Z`;
const circle = (x: number, y: number, r: number, z = 0) => closed(arc(r, z, 0, 360, x, y, 48).slice(0, -1));
const roundRect = (x: number, y: number, w: number, l: number, r: number) =>
	closed([
		...arc(r, 0, 0, 90, x + w - r, y + l - r, 6),
		...arc(r, 0, 90, 180, x - w + r, y + l - r, 6),
		...arc(r, 0, 180, 270, x - w + r, y - l + r, 6),
		...arc(r, 0, 270, 360, x + w - r, y - l + r, 6),
	]);

/** Length of a corner mark along each edge. */
const ARM = 11;
const POCKET_ARM = 8;

/** The probe moves toward the edge: the left edge is probed in X+, the back edge in Y-. */
const EDGES: Array<[Direction, string, V3, V3]> = [
	["X+", "Left edge", [X0, Y0 + ARM + 4, 0], [X0, Y1 - ARM - 4, 0]],
	["X-", "Right edge", [X1, Y0 + ARM + 4, 0], [X1, Y1 - ARM - 4, 0]],
	["Y+", "Front edge", [X0 + ARM + 4, Y0, 0], [X1 - ARM - 4, Y0, 0]],
	["Y-", "Back edge", [X0 + ARM + 4, Y1, 0], [X1 - ARM - 4, Y1, 0]],
];
const CORNERS: Array<[Corner, string]> = [
	["back-left", "back left"],
	["back-right", "back right"],
	["front-left", "front left"],
	["front-right", "front right"],
];

/** Top and front face; the other faces are hidden from this view. */
const BED = PART.view?.bed ?? VIEW.bed;
const BODY = `${roundRect((X0 + X1) / 2, (Y0 + Y1) / 2, (X1 - X0) / 2, (Y1 - Y0) / 2, CORNER)}Z${poly([[X0, Y0 + CORNER, 0], [X1, Y0 + CORNER, 0], [X1, Y0 + CORNER, BED], [X1 - CORNER, Y0, BED], [X0 + CORNER, Y0, BED], [X0, Y0 + CORNER, BED]])}Z`;

interface Hit {
	label: string;
	on: boolean;
	mode: ProbeMode;
	direction?: Direction;
	corner?: Corner;
	shape: string;
}

const text = (p: V3, label: string) => {
	const [x, y] = partView(p);
	return `<text class="pm-text" x="${n1(x)}" y="${n1(y)}">${label}</text>`;
};
/** A surface: the whole outline can be tapped. */
const area = (d: string) => `<path class="pm-area" d="${d}"/>`;
/** A line: a wide invisible stroke makes it easy to hit. */
const line = (d: string, wide = "") => `<path class="pm-grab${wide}" d="${d}"/><path class="pm-halo" d="${d}"/><path class="pm-line" d="${d}"/>`;

/** `none`: nothing is selected, `p` only supplies direction and corner for the next choice. */
export function partMap(p: Place, locked = false, none = false): string {
	const hit = (h: Hit): string => {
		const data = [
			`data-mode="${h.mode}"`,
			h.direction && `data-direction="${h.direction}"`,
			h.corner && `data-corner="${h.corner}"`,
		]
			.filter(Boolean)
			.join(" ");
		return (
			`<g class="pm-hit" role="button" tabindex="${locked ? -1 : 0}" data-place="${h.label}" ${data} aria-label="${h.label}" aria-pressed="${h.on && !none}"` +
			`${locked ? ' aria-disabled="true"' : ""}><title>${h.label}</title>${h.shape}</g>`
		);
	};
	const on = (m: ProbeMode) => p.mode === m;
	const onEdge = EDGE_MODES.includes(p.mode);
	const onTop = TOP_MODES.includes(p.mode);

	/** Two short lines meeting in the corner. */
	const corner = (mode: "outside-corner" | "inside-corner", id: Corner, name: string): string => {
		const left = id.endsWith("left");
		const back = id.startsWith("back");
		const sx = left ? 1 : -1;
		const sy = back ? -1 : 1;
		const outside = mode === "outside-corner";
		const [x, y] = outside ? [left ? X0 : X1, back ? Y1 : Y0] : [PX - sx * (PW + CHAMFER), PY - sy * (PL + CHAMFER)];
		const r = outside ? CORNER : PR + CHAMFER;
		const arm = outside ? ARM : POCKET_ARM;
		const from = left ? 180 : 0;
		const pts: V3[] = [[x, y + sy * arm, 0], ...arc(r, 0, from, back === left ? from - 90 : from + 90, x + sx * r, y + sy * r, 6), [x + sx * arm, y, 0]];
		return hit({
			label: `${outside ? "Outside" : "Inside"} corner ${name}`,
			on: on(mode) && p.corner === id,
			mode,
			corner: id,
			shape: line(poly(pts)),
		});
	};

	const cx = (X0 + X1) / 2;
	const cy = (Y0 + Y1) / 2;
	const cross = `${poly([[cx - 7, cy, 0], [cx + 7, cy, 0]])}${poly([[cx, cy - 7, 0], [cx, cy + 7, 0]])}`;
	return [
		'<svg class="part-map" viewBox="0 0 320 200" role="group" aria-label="Workpiece, seen from the front. Choose where to probe." xmlns="http://www.w3.org/2000/svg">',
		...(["light", "dark"] as const).map((th) => `<image class="sk-${th}" href="${pictureUrl(`part-${th}`)}" width="320" height="200"/>`),
		// silhouette of the block: only a click beside it clears the selection
		`<path class="pm-body" d="${BODY}"/>`,
		hit({ label: "Top surface", on: onTop, mode: onTop ? p.mode : "z", shape: area(roundRect((X0 + X1) / 2, (Y0 + Y1) / 2, (X1 - X0) / 2, (Y1 - Y0) / 2, CORNER)) + text([PX, -8, 0], "Surface") }),
		hit({
			label: "Block center",
			on: on("rect-outside"),
			mode: "rect-outside",
			shape: `<path class="pm-area pm-free" d="${circle(cx, cy, 10)}"/><path class="pm-halo" d="${cross}"/><path class="pm-line" d="${cross}"/>${text([cx, cy - 15, 0], "Center")}`,
		}),
		hit({ label: "Pocket", on: on("rect-inside"), mode: "rect-inside", shape: area(roundRect(PX, PY, PW + CHAMFER, PL + CHAMFER, PR + CHAMFER)) + text([PX, PY - 1, 0], "Pocket") }),
		hit({ label: "Bore", on: on("bore"), mode: "bore", shape: area(circle(HX, HY, (PART.hole as number) + CHAMFER)) + text([HX, HY - 1, 0], "Bore") }),
		hit({ label: "Boss", on: on("boss"), mode: "boss", shape: area(circle(BX, BY, BR, BH)) + text([BX, BY - 1, BH], "Boss") }),
		...EDGES.map(([direction, label, a, b]) => hit({ label, on: onEdge && p.direction === direction, mode: onEdge ? p.mode : "edge", direction, shape: line(poly([a, b])) })),
		...CORNERS.map(([id, name]) => corner("outside-corner", id, name)),
		...CORNERS.map(([id, name]) => corner("inside-corner", id, name)),
		"</svg>",
	].join("");
}
