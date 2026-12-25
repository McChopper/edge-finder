// Pictures of the probing cycles: a rendered workpiece (src/pictures/*.webp, made with
// `npm run pictures`), a rendered 3D touch probe as a separate layer, and thin SVG lines on top.
// Fixed machine view for every picture: straight from the front, X to the right, Y to the back,
// so an X move is exactly horizontal. The probe plays the real sequence of moves (SMIL, no script).
// Pure string functions: no DOM, no SDK.

import type { Corner, Direction } from "./gcode/types";
import scenesJson from "./pictures/scenes.json";
import type { MultiMode, MultiParams } from "./probe/session";

export type V3 = [number, number, number];
type P = [number, number];

interface SceneDef {
	box?: number[];
	top?: number;
	disc?: number;
	hole?: number;
	pocket?: number[];
	rot?: number;
	pivot?: number[];
	holes?: number[][];
	/** Only the picker scene "part": several features on one block. */
	pocketAt?: number[];
	holeAt?: number[];
	/** x, y, radius, height above the block */
	boss?: number[];
	/** Own camera, where it differs from the common one. */
	view?: Partial<typeof scenesJson.view>;
	/** Plain ground instead of the machine table; corner radius of the plate. */
	studio?: { corner: number; light: number[]; dark: number[] };
	steel?: boolean;
}

export const VIEW = scenesJson.view;
export const SCENES: Record<string, SceneDef> = scenesJson.scenes;

const FILES = import.meta.glob<string>("./pictures/*.webp", { eager: true, query: "?url", import: "default" });
export const pictureUrl = (name: string): string => {
	const url = FILES[`./pictures/${name}.webp`];
	if (!url) throw new Error(`picture missing: ${name} (npm run pictures)`);
	return url;
};

// --- Camera (same as the renderer in scripts/pictures) -------------------------

const W = 320;
const H = 200;
const BED = VIEW.bed; // table surface; the workpiece surface is z = 0
const R = VIEW.ball;

/** Camera of one picture: machine coordinates (mm) → viewBox. */
export function camera(view: typeof VIEW): (p: V3) => P {
	const k0 = view.scale / (view.width / W); // viewBox units per mm in the picture plane
	const s = Math.sin(view.pitch);
	const c = Math.cos(view.pitch);
	return ([x, y, z]) => {
		const k = (k0 * view.distance) / (view.distance + y * c - z * s);
		return [W / 2 + x * k, H * (1 - view.centerY) - (y * s + z * c) * k];
	};
}
export const project = camera(VIEW);

export const n1 = (v: number) => Math.round(v * 10) / 10;
export const poly = (pts: V3[], cam = project) => `M${pts.map((p) => cam(p).map(n1).join(" ")).join("L")}`;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
export const arc = (r: number, z: number, from: number, to: number, cx = 0, cy = 0, n = 36): V3[] =>
	Array.from({ length: n + 1 }, (_, i) => {
		const a = ((from + ((to - from) * i) / n) * Math.PI) / 180;
		return [cx + r * Math.cos(a), cy + r * Math.sin(a), z];
	});

// --- Story: one picture with its sequence of moves -----------------------------

/** One leg of the probe path; `hit` = index of the mark that is touched at its end. */
interface Leg {
	to: V3;
	seconds: number;
	hit?: number;
}

interface Mark {
	at: V3;
	/** Label offset in viewBox units; 0 = no number. */
	dx: number;
	dy: number;
}

class Story {
	readonly legs: Leg[] = [];
	readonly marks: Mark[] = [];
	readonly lines: string[] = [];
	/** Outline of the part of the workpiece that covers a probe behind it. */
	cover: V3[] | string | null = null;
	/** Is a probe at this position behind (or below) the cover? */
	isBehind: (p: V3) => boolean = () => false;
	/** Zero symbol, shown when the last leg starts to finish. */
	zeroAt: V3 | null = null;
	/** Tile crop: centre and width in the viewBox. */
	crop: { x: number; y: number; w: number } = { x: 160, y: 100, w: 190 };

	constructor(
		readonly picture: string,
		readonly start: V3,
		readonly title: string,
	) {
		if (!SCENES[picture]) throw new Error(`unknown picture ${picture}`);
	}

	private get last(): V3 {
		return this.legs.at(-1)?.to ?? this.start;
	}
	private leg(to: V3, speed: number, min: number, hit?: number): this {
		const [a, b] = [this.last, to];
		const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
		this.legs.push({ to, seconds: Math.max(min, d / speed), hit });
		return this;
	}
	/** Positioning move; each argument is a waypoint, null keeps a coordinate. */
	go(...to: Array<[number | null, number | null, number | null]>): this {
		for (const t of to) this.leg(t.map((v, i) => v ?? this.last[i]) as V3, 52, 0.4);
		return this;
	}
	/** Probing move that ends in contact with mark `hit`. */
	touch(to: V3, hit: number, slow = false): this {
		return this.leg(to, slow ? 7 : 20, 0.7, hit);
	}
	hold(seconds: number): this {
		this.legs.push({ to: this.last, seconds });
		return this;
	}
	mark(p: V3, dx = 0, dy = 0): this {
		this.marks.push({ at: p, dx, dy });
		return this;
	}

	line(pts: V3[], cls = "sk-edge"): this {
		this.lines.push(`<path class="${cls}" d="${poly(pts)}"/>`);
		return this;
	}
	text(p: V3, label: string, dx: number, dy: number, cls = "sk-zero-text", anchor = "middle"): this {
		const [x, y] = project(p);
		this.lines.push(`<text class="sk-t ${cls}" x="${n1(x + dx)}" y="${n1(y + dy)}" text-anchor="${anchor}">${esc(label)}</text>`);
		return this;
	}
	/** Edge label with a short leader line to the side. */
	label(p: V3, text: string, side: 1 | -1): this {
		const [x, y] = project(p);
		this.lines.push(`<path class="sk-leader" d="M${n1(x)} ${n1(y)}h${12 * side}"/>`);
		return this.text(p, text, 15 * side, 0, "sk-zero-text", side > 0 ? "start" : "end");
	}
	arrow(a: V3, b: V3, cls = "sk-move"): this {
		const [x1, y1] = project(a);
		const [x2, y2] = project(b);
		const l = Math.hypot(x2 - x1, y2 - y1) || 1;
		const [ux, uy] = [(x2 - x1) / l, (y2 - y1) / l];
		const head = [
			[x2, y2],
			[x2 - ux * 7 - uy * 2.4, y2 - uy * 7 + ux * 2.4],
			[x2 - ux * 7 + uy * 2.4, y2 - uy * 7 - ux * 2.4],
		];
		this.lines.push(
			`<path class="${cls}" d="M${n1(x1)} ${n1(y1)}L${n1(x2 - ux * 5)} ${n1(y2 - uy * 5)}"/>`,
			`<path class="${cls}-head" d="M${head.map((q) => q.map(n1).join(" ")).join("L")}Z"/>`,
		);
		return this;
	}

	/** Height of whatever lies below a point (for the shadow). */
	private ground([x, y]: V3): number {
		const d = SCENES[this.picture];
		const r = Math.hypot(x, y);
		if (d.hole && r < d.hole) return BED;
		if (d.pocket && Math.abs(x) < d.pocket[0] && Math.abs(y) < d.pocket[1]) return -d.pocket[2];
		if (d.disc && r < d.disc) return 0;
		if (!d.box) return BED;
		const a = (-(d.rot ?? 0) * Math.PI) / 180;
		const [px, py] = d.pivot ?? [0, 0];
		const u = px + (x - px) * Math.cos(a) - (y - py) * Math.sin(a);
		const v = py + (x - px) * Math.sin(a) + (y - py) * Math.cos(a);
		return u > d.box[0] && u < d.box[1] && v > d.box[2] && v < d.box[3] ? (d.top ?? 0) : BED;
	}

	/** `tile`: small cropped picture without texts; `data-still` = time of its rest frame, `data-seconds` = length of one pass. */
	svg(tile = false): string {
		const id = `sk${++uid}`;
		const pts: V3[] = [this.start, ...this.legs.map((l) => l.to)];
		const total = this.legs.reduce((s, l) => s + l.seconds, 0);
		let sum = 0;
		const kt = [0, ...this.legs.map((l) => Math.round(((sum += l.seconds) / total) * 1e4) / 1e4)];
		kt[kt.length - 1] = 1;
		const dur = `dur="${n1(total)}s" repeatCount="indefinite"`;
		const splines = kt.slice(1).map(() => ".45 0 .4 1").join(";");
		const move = (proj: (p: V3) => P) => {
			const [ox, oy] = proj(pts[0]);
			const values = pts.map((p) => {
				const [x, y] = proj(p);
				return `${n1(x - ox)} ${n1(y - oy)}`;
			});
			return `<animateTransform attributeName="transform" type="translate" ${dur} calcMode="spline" keySplines="${splines}" keyTimes="${kt.join(";")}" values="${values.join(";")}"/>`;
		};

		const o: string[] = [];
		for (const th of ["light", "dark"] as const)
			o.push(`<image class="sk-${th}" href="${pictureUrl(`${this.picture}-${th}`)}" width="${W}" height="${H}"/>`);
		o.push(...(tile ? this.lines.filter((l) => !l.startsWith("<text") && !l.includes("sk-leader")) : this.lines));

		// Contact marks: faint until touched, a ring at the moment of contact.
		this.marks.forEach((m, i) => {
			const [x, y] = project(m.at);
			const times = this.legs.flatMap((l, j) => (l.hit === i ? [kt[j + 1]] : []));
			const number =
				!tile && (m.dx || m.dy)
					? `<text class="sk-t sk-num" x="${n1(x + m.dx)}" y="${n1(y + m.dy)}" text-anchor="middle">${i + 1}</text>`
					: "";
			o.push(
				`<g class="sk-mark" opacity=".45"><circle cx="${n1(x)}" cy="${n1(y)}" r="${tile ? 2.6 : 1.6}"/>${number}<animate attributeName="opacity" ${dur} calcMode="discrete" keyTimes="0;${times[0]}" values=".45;1"/></g>`,
			);
			for (const t of times) {
				const end = Math.min(0.999, t + 0.6 / total);
				const on = Math.min(end, t + 0.0004);
				o.push(
					`<circle class="sk-ring" cx="${n1(x)}" cy="${n1(y)}" r="2" opacity="0"><animate attributeName="r" ${dur} keyTimes="0;${t};${end};1" values="2;2;8;8"/><animate attributeName="opacity" ${dur} keyTimes="0;${t};${on};${end};1" values="0;0;1;0;0"/></circle>`,
				);
			}
		});
		if (this.zeroAt) {
			const [x, y] = project(this.zeroAt).map(n1);
			o.push(
				`<g class="sk-zero" opacity="0"><circle cx="${x}" cy="${y}" r="4"/><path d="M${x} ${y}v-4a4 4 0 0 1 4 4zM${x} ${y}v4a4 4 0 0 1-4-4z"/><animate attributeName="opacity" ${dur} calcMode="discrete" keyTimes="0;${kt[kt.length - 3]}" values="0;1"/></g>`,
			);
		}

		// Probe with its soft shadow; while it is behind the workpiece, the covered part is clipped away.
		const shadowAt = (p: V3): P => project([p[0] + 7, p[1] + 3, this.ground([p[0] + 7, p[1] + 3, 0])]);
		const [sx, sy] = shadowAt(this.start);
		const [bx, by] = project(this.start);
		const probe =
			`<ellipse cx="${n1(sx)}" cy="${n1(sy)}" rx="24" ry="9" fill="url(#${id}s)">${move(shadowAt)}</ellipse><g>` +
			(["light", "dark"] as const)
				.map((th) => `<image class="sk-${th}" href="${pictureUrl(`probe-${th}`)}" x="${n1(bx - 60)}" y="${n1(by - 316.67)}" width="120" height="333.33"/>`)
				.join("") +
			`${move(project)}</g>`;
		const hidden = this.legs.map((_, i) => this.cover !== null && this.isBehind(pts[i]) && this.isBehind(pts[i + 1]));
		const cover = typeof this.cover === "string" ? this.cover : this.cover && `${poly(this.cover)}Z`;
		const show = (value: (h: boolean) => 0 | 1) =>
			hidden.every((h) => h === hidden[0])
				? ""
				: `<animate attributeName="opacity" ${dur} calcMode="discrete" keyTimes="${kt.slice(0, -1).join(";")}" values="${hidden.map(value).join(";")}"/>`;
		if (hidden.some((h) => !h)) o.push(`<g opacity="${hidden[0] ? 0 : 1}">${probe}${show((h) => (h ? 0 : 1))}</g>`);
		if (cover && hidden.some((h) => h)) {
			o.push(
				`<clipPath id="${id}o"><path clip-rule="evenodd" d="M-200-400H520V400H-200Z${cover}"/></clipPath><clipPath id="${id}i"><path d="${cover}"/></clipPath>`,
				`<g opacity="${hidden[0] ? 1 : 0}"><g clip-path="url(#${id}o)">${probe}</g><g clip-path="url(#${id}i)"><circle class="sk-ghost" cx="${n1(bx)}" cy="${n1(by)}" r="2.6">${move(project)}</circle></g>${show((h) => (h ? 1 : 0))}</g>`,
			);
		}
		if (!tile)
			o.push(
				`<g class="sk-axes" transform="translate(14 186)"><rect x="-8" y="-24" width="33" height="32" rx="3"/><path d="M0 0H13M0 0V-13"/><text x="18.5" y="0">X</text><text x="0" y="-17">Y</text></g>`,
			);

		const { x, y, w } = this.crop;
		const h = (w * H) / W;
		const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), max);
		const box = tile ? [clamp(x - w / 2, W - w), clamp(y - h / 2, H - h), w, h].map(n1).join(" ") : `0 0 ${W} ${H}`;
		const firstHit = kt[this.legs.findIndex((l) => l.hit !== undefined) + 1] * total;
		return (
			`<svg class="sketch${tile ? " sketch-tile" : ""}" viewBox="${box}" data-still="${Math.round(firstHit * 100) / 100}" data-seconds="${n1(total)}" role="img" aria-label="${esc(this.title)}" xmlns="http://www.w3.org/2000/svg"><title>${esc(this.title)}</title>` +
			`<defs><radialGradient id="${id}s"><stop offset="0" class="sk-shadow"/><stop offset=".45" class="sk-shadow" stop-opacity=".7"/><stop offset="1" class="sk-shadow" stop-opacity="0"/></radialGradient></defs>${o.join("")}</svg>`
		);
	}
}
let uid = 0;

/** Markup without the per-call IDs, to tell whether a picture really changed. */
export const sketchKey = (svg: string): string => svg.replace(/\bsk\d+/g, "");

// --- Shared pieces -------------------------------------------------------------

const Z = -7; // probing depth
const UP = 9; // travel height
const HIGH = 22; // start above the surface

/** Outline (top and front face) of a box, optionally turned like in its scene. */
function boxCover(name: string): V3[] {
	const { box, rot = 0, pivot = [0, 0] } = SCENES[name];
	const [x0, x1, y0, y1] = box as number[];
	const a = (rot * Math.PI) / 180;
	const turn = (x: number, y: number, z: number): V3 => {
		const [u, v] = [x - pivot[0], y - pivot[1]];
		return [pivot[0] + u * Math.cos(a) - v * Math.sin(a), pivot[1] + u * Math.sin(a) + v * Math.cos(a), z];
	};
	return [turn(x0, y1, 0), turn(x1, y1, 0), turn(x1, y0, 0), turn(x1, y0, BED), turn(x0, y0, BED), turn(x0, y0, 0)];
}

/** Everything in front of the front rim of an opening. */
function rimCover(rim: V3[]): string {
	const pts = rim.map(project);
	return `M-10 ${H + 10}V${n1(pts[0][1])}L${pts.map((p) => p.map(n1).join(" ")).join("L")}H${W + 10}V${H + 10}Z`;
}

function centreLines(s: Story, hx: number, hy: number): void {
	s.line([[-hx, 0, 0], [hx, 0, 0]], "sk-centre").line([[0, -hy, 0], [0, hy, 0]], "sk-centre");
}

/** Four walls from inside, session order X+, X-, centre, Y+, Y-, centre. */
function wallsFromInside(s: Story, hx: number, hy: number): void {
	s.mark([hx, 0, 0], 8, 0).mark([-hx, 0, 0], -8, 0).mark([0, hy, 0], 7, -5).mark([0, -hy, 0], 7, 6);
	s.touch([hx - 0.9 - R, 0, Z], 0).touch([-hx + 0.9 + R, 0, Z], 1).go([0, null, null]);
	s.touch([0, hy - 0.9 - R, Z], 2).touch([0, -hy + 0.9 + R, Z], 3).go([null, 0, null]);
	s.zeroAt = [0, 0, 0];
	s.hold(1.6).hold(0.6);
}

/** Z on top, then four sides from outside: X+, X-, Y+, Y-, and back over the centre. */
function sidesFromOutside(s: Story, hx: number, hy: number): void {
	const [sx, sy] = s.start;
	s.mark([sx, sy, 0], 7, -4).mark([-hx, 0, Z], -8, 0).mark([hx, 0, Z], 8, 0).mark([0, -hy, Z], 8, 2).mark([0, hy, 0], 7, -5);
	s.touch([sx, sy, R], 0).go([null, null, UP], [-hx - 18, 0, UP], [null, null, Z]).touch([-hx - R, 0, Z], 1);
	s.go([-hx - 8, null, null], [null, null, UP], [hx + 18, null, null], [null, null, Z]).touch([hx + R, 0, Z], 2);
	s.go([hx + 8, null, null], [null, null, UP], [0, -hy - 18, null], [null, null, Z]).touch([0, -hy - R, Z], 3);
	s.go([null, -hy - 8, null], [null, null, UP], [null, hy + 18, null], [null, null, Z]).touch([0, hy + R, Z], 4);
	s.go([null, hy + 8, null], [null, null, UP], [0, 0, null]);
	s.zeroAt = [0, 0, 0];
	s.hold(1.6).hold(0.6);
	s.isBehind = (p) => p[1] > hy + 2;
}

const DIR_FILE: Record<Direction, string> = { "X+": "xp", "X-": "xm", "Y+": "yp", "Y-": "ym" };

/** Zero edge, label and direction arrow of an edge picture. */
function edgeLines(s: Story, d: Direction): { face: number; sg: 1 | -1; isX: boolean } {
	const isX = d[0] === "X";
	const sg = d[1] === "+" ? 1 : -1;
	const face = (isX ? 8 : 4) * sg;
	const text = d.replace("-", "−");
	if (isX) {
		s.line([[face, 36, 0], [face, -30, 0], [face, -30, BED]]).label([face, -30, BED / 2], "X0", sg);
		s.arrow([-38 * sg, -20, BED], [-4 * sg, -20, BED]).text([-21 * sg, -20, BED], text, 0, 10, "sk-dir");
	} else {
		s.line([[-50, face, 0], [50, face, 0]]).label([50, face, 0], "Y0", 1);
		const z = sg > 0 ? BED : 0; // behind the part the table is covered
		s.arrow([-24, -36 * sg, z], [-24, -6 * sg, z]).text([-24, -21 * sg, z], text, -10, 0, "sk-dir");
		if (sg < 0) {
			s.cover = boxCover(s.picture);
			s.isBehind = (p) => p[1] > face + 2 || (p[1] > face && p[2] < 0);
		}
	}
	return { face, sg, isX };
}

// --- Single program --------------------------------------------------------------

export function singleSketch(
	kind: "edge" | "z" | "outside-edge" | "outside-corner" | "inside-corner",
	direction: Direction = "X+",
	corner: Corner = "front-left",
	tile = false,
): string {
	switch (kind) {
		case "z": {
			const s = new Story("plate", [0, 0, HIGH], "Probe Z: the probe moves down onto the surface, Z0 is set");
			s.line([[-50, 34, 0], [-50, -34, 0], [50, -34, 0], [50, 34, 0], [-50, 34, 0]]).label([50, -34, 0], "Z0", 1);
			s.arrow([22, -6, 22], [22, -6, 1]).text([22, -6, 12], "Z−", 10, 0, "sk-dir");
			s.mark([0, 0, 0]);
			s.touch([0, 0, R], 0).go([null, null, 7]).touch([0, 0, R], 0, true).hold(1.2).go([null, null, HIGH]).hold(0.4);
			return s.svg(tile);
		}
		case "edge": {
			const axis = direction[0];
			const start: V3 = axis === "X" ? [direction === "X+" ? -30 : 30, 0, Z] : [0, direction === "Y+" ? -30 : 30, Z];
			const s = new Story(`edge-${DIR_FILE[direction]}`, start, `Probe the edge in ${direction}, ${axis}0 at the edge`);
			const { face, sg, isX } = edgeLines(s, direction);
			const p = (v: number): V3 => (isX ? [v, 0, Z] : [0, v, Z]);
			s.mark(direction === "Y-" ? [0, face, 0] : p(face)); // the back face is covered: mark its upper edge
			s.touch(p(face - R * sg), 0).go(p(face - 9 * sg)).touch(p(face - R * sg), 0, true).hold(1.2).go(start).hold(0.4);
			if (isX) s.crop.x = 160 - 6 * sg;
			return s.svg(tile);
		}
		case "outside-edge": {
			const isX = direction[0] === "X";
			const inside = (isX ? 24 : 20) * (direction[1] === "+" ? 1 : -1);
			const p = (v: number, z: number): V3 => (isX ? [v, 0, z] : [0, v, z]);
			const s = new Story(`edge-${DIR_FILE[direction]}`, p(inside, HIGH), `Start above the workpiece: 1 probe Z, 2 probe the edge in ${direction} from outside, ends above the edge`);
			const { face, sg } = edgeLines(s, direction);
			s.mark(p(inside, 0), 7, -4).mark(p(face, direction === "Y-" ? 0 : Z), isX ? -8 * sg : 8, isX ? 0 : sg > 0 ? 2 : -5);
			s.touch(p(inside, R), 0).go(p(inside, UP), p(face - 24 * sg, UP), p(face - 24 * sg, Z)).touch(p(face - R * sg, Z), 1);
			s.go(p(face - 9 * sg, Z), p(face - 9 * sg, UP), p(face, UP)).hold(1.4).go(p(inside, HIGH));
			if (isX) s.crop.x = 160 + 4 * sg;
			return s.svg(tile);
		}
		case "outside-corner": {
			const sx = corner.endsWith("left") ? 1 : -1;
			const sy = corner.startsWith("front") ? 1 : -1;
			const [cx, cy] = [-16 * sx, -14 * sy];
			const [ix, iy] = [2 * sx, 4 * sy];
			const s = new Story(`corner-${corner}`, [ix, iy, HIGH], "Outside corner: 1 Z on top, 2 X edge, 3 Y edge from outside, zero point at the corner");
			s.line([[cx, 52 * sy, 0], [cx, cy, 0], [86 * sx, cy, 0]]);
			s.mark([ix, iy, 0], 7 * sx, -4).mark([cx, iy, Z], -8 * sx, 0).mark([ix, cy, sy > 0 ? Z : 0], 8 * sx, sy > 0 ? 2 : -5);
			s.touch([ix, iy, R], 0).go([null, null, UP], [cx - 24 * sx, null, null], [null, null, Z]).touch([cx - R * sx, iy, Z], 1);
			s.go([cx - 9 * sx, null, null], [null, null, UP], [ix, null, null], [null, cy - 24 * sy, null], [null, null, Z]);
			s.touch([ix, cy - R * sy, Z], 2).go([null, cy - 9 * sy, null], [null, null, UP], [cx, cy, null]);
			s.zeroAt = [cx, cy, 0];
			s.hold(1.6).go([ix, iy, HIGH]);
			if (sy < 0) {
				s.cover = boxCover(s.picture);
				s.isBehind = (p) => p[1] > cy + 2 || (p[1] > cy && p[2] < 0);
			}
			s.crop.x = 160 + 12 * sx;
			return s.svg(tile);
		}
		case "inside-corner": {
			const [hx, hy] = SCENES.pocket.pocket as number[];
			const sx = corner.endsWith("left") ? -1 : 1;
			const sy = corner.startsWith("front") ? -1 : 1;
			const [cx, cy] = [hx * sx, hy * sy];
			const [ix, iy] = [cx - 16 * sx, cy - 16 * sy];
			const s = new Story("pocket", [ix, iy, Z], "Inside corner: probe in the pocket, 1 X wall, 2 Y wall, zero point at the corner");
			s.line([[cx, -cy * 0.7, 0], [cx, cy, 0], [-cx * 0.7, cy, 0]]);
			s.mark([cx, iy, 0], 8 * sx, 0).mark([ix, cy, 0], 0, sy > 0 ? -7 : 8);
			s.touch([cx - (0.9 + R) * sx, iy, Z], 0).go([ix, null, null]).touch([ix, cy - (0.9 + R) * sy, Z], 1).go([null, iy, null]);
			s.zeroAt = [cx, cy, 0];
			s.hold(1.4).hold(0.6);
			pocketRim(s);
			s.crop = { x: 160 + 24 * sx, y: sy > 0 ? 88 : 112, w: 190 };
			return s.svg(tile);
		}
	}
}

function pocketRim(s: Story): void {
	const [hx, hy, , r] = SCENES.pocket.pocket as number[];
	s.cover = rimCover([...arc(r, 0, 180, 270, -hx + r, -hy + r, 8), ...arc(r, 0, 270, 360, hx - r, -hy + r, 8)]);
	s.isBehind = () => true;
}

// --- Multi-step modes --------------------------------------------------------------

/** Multi-step picture for a mode; parameters steer axis, direction, centring. */
export function multiSketch(mode: MultiMode, p?: Partial<MultiParams>, tile = false): string {
	switch (mode) {
		case "rect-outside": {
			const s = new Story("block", [-12, -6, HIGH], "Rectangle outside: 1 Z on top, 2 to 5 the four sides from outside, zero point in the center");
			s.line([[-38, 26, 0], [-38, -26, 0], [38, -26, 0], [38, 26, 0], [-38, 26, 0]]);
			centreLines(s, 44, 32);
			sidesFromOutside(s, 38, 26);
			s.cover = boxCover("block");
			s.crop.w = 210;
			return s.svg(tile);
		}
		case "rect-inside": {
			const [hx, hy, , r] = SCENES.pocket.pocket as number[];
			const s = new Story("pocket", [10, 5, Z], "Rectangle inside: 1 to 4 the four walls from inside, zero point in the center");
			s.line([...arc(r, 0, 0, 90, hx - r, hy - r, 8), ...arc(r, 0, 90, 180, -hx + r, hy - r, 8), ...arc(r, 0, 180, 270, -hx + r, -hy + r, 8), ...arc(r, 0, 270, 360, hx - r, -hy + r, 8), [hx, hy - r, 0]]);
			centreLines(s, hx + 6, hy + 6);
			wallsFromInside(s, hx, hy);
			pocketRim(s);
			s.crop.w = 220;
			return s.svg(tile);
		}
		case "bore": {
			const r = (SCENES.bore.hole as number) + 0.9;
			const s = new Story("bore", [8, 5, Z], "Bore: 1 to 4 four points from inside, zero point in the center");
			s.line(arc(r, 0, 0, 360, 0, 0, 72));
			centreLines(s, 32, 32);
			wallsFromInside(s, r, r);
			s.cover = rimCover(arc(r, 0, 180, 360));
			s.isBehind = () => true;
			return s.svg(tile);
		}
		case "boss": {
			const r = SCENES.boss.disc as number;
			const s = new Story("boss", [-8, -5, HIGH], "Boss: 1 Z on top, 2 to 5 four points from outside, zero point in the center");
			s.line(arc(r - 0.5, 0, 0, 360, 0, 0, 72));
			centreLines(s, 28, 28);
			sidesFromOutside(s, r, r);
			s.cover = [...arc(r, 0, 0, 180), ...arc(r, SCENES.boss.top as number, 180, 360)];
			return s.svg(tile);
		}
		case "z-average": {
			const q = 24;
			const s = new Story("plate", [0, 0, HIGH], "Z average: 1 center, 2 to 5 the corners of a square, Z0 at the average");
			const corners: P[] = [[-q, -q], [q, -q], [q, q], [-q, q]];
			s.line([...corners, corners[0]].map(([x, y]): V3 => [x, y, 0]), "sk-dim");
			s.label([50, -34, 0], "Z Ø", 1);
			s.mark([0, 0, 0], 7, -4).touch([0, 0, R], 0);
			corners.forEach(([x, y], i) => {
				s.mark([x, y, 0], x < 0 ? -8 : 8, y < 0 ? 5 : -4);
				s.go([null, null, UP], [x, y, null]).touch([x, y, R], i + 1);
			});
			s.go([null, null, UP]).hold(1).go([0, 0, HIGH]);
			s.crop.w = 210;
			return s.svg(tile);
		}
		case "calibrate": {
			const axis = p?.calibAxis ?? "x";
			const along = (a: number, c: number, z: number): V3 => (axis === "x" ? [a, c, z] : [c, a, z]);
			// label offsets for the points at + and - along x or y
			const off = (ax: "x" | "y", sign: number): P => (ax === "x" ? [8 * sign, 0] : [7, sign > 0 ? -5 : 7]);
			const cross = axis === "x" ? "y" : "x";
			if ((p?.calibKind ?? "inside") === "inside") {
				const r = (SCENES.ring.hole as number) + 0.9;
				const w = r - 0.9 - R;
				const s = new Story("ring", along(7, 5, Z), `Calibrate D_eff on an inside size, measuring axis ${axis.toUpperCase()}: W = distance of the ball centers, D_eff = D_ref − W`);
				s.line(arc(r, 0, 0, 360, 0, 0, 72)).line([along(-r, 0, 0), along(r, 0, 0)], "sk-centre");
				s.text([0, -36, BED], "Lehrring D_ist", 0, 9, "sk-small");
				let k = 0;
				if (p?.calibCenter ?? true) {
					const start = s.start[axis === "x" ? 0 : 1];
					const c = Math.sqrt(r * r - start * start);
					const cw = Math.sqrt(w * w - start * start);
					s.mark(along(start, c, 0), ...off(cross, 1)).mark(along(start, -c, 0), ...off(cross, -1));
					s.touch(along(start, cw, Z), 0).touch(along(start, -cw, Z), 1).go(along(start, 0, Z));
					k = 2;
				} else s.start.splice(0, 3, ...along(7, 0, Z));
				s.mark(along(r, 0, 0), ...off(axis, 1)).mark(along(-r, 0, 0), ...off(axis, -1));
				s.touch(along(w, 0, Z), k).touch(along(-w, 0, Z), k + 1).go(along(0, 0, Z)).hold(1.4).hold(0.4);
				s.cover = rimCover(arc(r, 0, 180, 360));
				s.isBehind = () => true;
				return s.svg(tile);
			}
			const h = 10;
			const s = new Story(`gauge-${axis}`, along(0, 0, HIGH), `Calibrate D_eff on an outside size, measuring axis ${axis.toUpperCase()}: W = distance of the ball centers, D_eff = W − D_ref`);
			s.line([along(-h, -22, 0), along(-h, 22, 0)]).line([along(h, -22, 0), along(h, 22, 0)]);
			s.text(axis === "x" ? [0, -22, BED] : [0, -10, BED], "Gauge block D_ref", 0, 9, "sk-small");
			s.mark([0, 0, 0], ...((axis === "x" ? [0, -7] : [7, 0]) as P)).mark(along(-h, 0, Z), ...off(axis, -1)).mark(along(h, 0, axis === "x" ? Z : 0), ...off(axis, 1));
			s.touch([0, 0, R], 0).go([null, null, UP], along(-h - 18, 0, UP), along(-h - 18, 0, Z)).touch(along(-h - R, 0, Z), 1);
			s.go(along(-h - 8, 0, Z), along(-h - 8, 0, UP), along(h + 18, 0, UP), along(h + 18, 0, Z)).touch(along(h + R, 0, Z), 2);
			s.go(along(h + 8, 0, Z), along(h + 8, 0, UP), along(0, 0, UP)).hold(1.2).go([0, 0, HIGH]);
			if (axis === "y") {
				s.cover = boxCover("gauge-y");
				s.isBehind = (q) => q[1] > h + 2;
			}
			return s.svg(tile);
		}
		case "skew": {
			const edgeY = p?.skewEdge === "y";
			const dir = p?.skewDir ?? 1;
			const o = p?.skewOffsetDir ?? 1;
			const s0 = SCENES[`skew-${edgeY ? "x" : "y"}${dir > 0 ? "p" : "m"}`];
			const t = Math.tan(((s0.rot ?? 0) * Math.PI) / 180);
			const face = (edgeY ? 8 : 4) * dir;
			/** Point on the turned edge at position e along it, shifted by `back` away from the part. */
			const pt = (e: number, back: number, z: number): V3 => {
				const f = face + (edgeY ? -t : t) * e - back * dir;
				return edgeY ? [f, e, z] : [e, f, z];
			};
			const l = edgeY ? 18 : 24;
			const [e1, e2] = [-l * o, l * o];
			const line = face - 17 * dir; // both approaches start on a line parallel to the machine axis
			const from = (e: number, z: number): V3 => (edgeY ? [line, e, z] : [e, line, z]);
			const s = new Story(`skew-${edgeY ? "x" : "y"}${dir > 0 ? "p" : "m"}`, from(e1, Z), "Skew: 1 probe point 1, 2 guarded move by L (G38.3) and probe point 2, shows the angle");
			const far = edgeY ? 34 : 50;
			s.line([pt(-far, 0, 0), pt(far, 0, 0)]);
			const ref = (e: number): V3 => (edgeY ? [face, e, 0] : [e, face, 0]);
			s.line([ref(-far), ref(far)], "sk-dim").text(pt(far, 0, 0), "α", edgeY ? 0 : 9, edgeY ? -7 : 0);
			const hiddenSide = !edgeY && dir < 0;
			const z = hiddenSide ? 0 : BED;
			const guard = (e: number): V3 => (edgeY ? [face - 30 * dir, e, z] : [e, face - 30 * dir, z]);
			s.arrow(guard(e1), guard(e2), "sk-guard");
			s.text(guard(0), "L, G38.3", edgeY ? -6 * dir : 0, edgeY ? 0 : hiddenSide ? -9 : 9, "sk-small", !edgeY ? "middle" : dir > 0 ? "end" : "start");
			const num = (e: number): P => (edgeY ? [-8 * dir, 0] : [8 * Math.sign(e), hiddenSide ? -5 : 3]);
			s.mark(pt(e1, 0, hiddenSide ? 0 : Z), ...num(e1)).mark(pt(e2, 0, hiddenSide ? 0 : Z), ...num(e2));
			s.touch(pt(e1, R, Z), 0).go(from(e1, Z)).go(from(e2, Z)).touch(pt(e2, R, Z), 1).go(from(e2, Z)).hold(1.4).go(from(e1, Z));
			if (hiddenSide) {
				s.cover = boxCover(s.picture);
				s.isBehind = () => true;
			}
			return s.svg(tile);
		}
	}
}
