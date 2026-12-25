// Test helper only (imported by *.test.ts, never by the plugin UI).
import { expect } from "vitest";
import type { ReportUnits } from "../probe/prb";
import { DEFAULT_MULTI } from "../probe/session";

// ---------------------------------------------------------------------------
// Virtual GRBL 1.1 working in machine coordinates only.
// - Absolute moves are accepted ONLY with G53. A plain G90 move would be a
//   work-coordinate move, i.e. MPos/WPos mixing: the simulator throws.
// - G38.2 prints [PRB:…] in report units, rounded like GRBL (3 / 4 decimals);
//   no contact → [PRB:…:0] + ALARM:5 and the machine stops accepting lines.
// - Every move is checked for collisions with the virtual workpiece.
// ---------------------------------------------------------------------------

export type V = { x: number; y: number; z: number };
export type Collides = (p: V) => boolean;

export class Grbl {
	pos: V;
	k = 1; // program units → mm
	relative = false;
	alarm = false;
	readonly offsets: Record<number, Partial<V>> = {};
	active = 1;

	constructor(
		private readonly collides: Collides,
		start: V,
		private readonly report: ReportUnits = "mm",
	) {
		this.pos = { ...start };
		if (collides(start)) throw new Error("start position collides");
	}

	private moveTo(t: V, line: string) {
		const steps = 400;
		for (let i = 1; i <= steps; i++) {
			const f = i / steps;
			const p = { x: this.pos.x + (t.x - this.pos.x) * f, y: this.pos.y + (t.y - this.pos.y) * f, z: this.pos.z + (t.z - this.pos.z) * f };
			if (this.collides(p)) throw new Error(`collision during "${line}" at ${JSON.stringify(p)}`);
		}
		this.pos = { ...t };
	}

	private prb(p: V, ok: boolean): string {
		const d = this.report === "inch" ? 4 : 3;
		const k = this.report === "inch" ? 25.4 : 1;
		return `[PRB:${(p.x / k).toFixed(d)},${(p.y / k).toFixed(d)},${(p.z / k).toFixed(d)}:${ok ? 1 : 0}]`;
	}

	/** Run one block, return what GRBL would print. */
	run(block: string): string {
		const out: string[] = [];
		for (const raw of block.split("\n")) {
			if (this.alarm) break;
			const line = raw.replace(/\(.*?\)/g, "").trim();
			if (!line) continue;
			const words = [...line.matchAll(/([A-Z])(-?[\d.]+)/g)].map((m) => [m[1], Number(m[2])] as const);
			const gs = words.filter(([w]) => w === "G").map(([, v]) => v);
			const val = (w: string) => words.find(([x]) => x === w)?.[1];
			const axes = (["X", "Y", "Z"] as const).filter((a) => val(a) !== undefined);

			if (gs.includes(21)) this.k = 1;
			else if (gs.includes(20)) this.k = 25.4;
			else if (gs.includes(90)) this.relative = false;
			else if (gs.includes(91)) this.relative = true;
			else if (gs.includes(94)) {
				/* feed per minute */
			} else if (gs.includes(10)) {
				expect(val("L")).toBe(2);
				const p = val("P") as number;
				const sys = p === 0 ? this.active : p;
				this.offsets[sys] ??= {};
				for (const a of axes) this.offsets[sys][a.toLowerCase() as keyof V] = (val(a) as number) * this.k;
			} else if (gs.includes(38.3)) {
				// Probe toward, NO error without contact: [PRB:…:0] at the end point; contact → stop, [PRB:…:1].
				expect(this.relative).toBe(true);
				expect(axes).toHaveLength(1);
				if (this.collides(this.pos)) {
					out.push("ALARM:4"); // probe already triggered
					this.alarm = true;
					break;
				}
				const a = axes[0].toLowerCase() as keyof V;
				const dist = (val(axes[0]) as number) * this.k;
				const start = { ...this.pos };
				const at = (t: number) => ({ ...start, [a]: start[a] + dist * t });
				const N = 2000;
				let hit = -1;
				for (let i2 = 1; i2 <= N; i2++) {
					if (this.collides(at(i2 / N))) {
						hit = i2;
						break;
					}
				}
				if (hit < 0) {
					this.pos = at(1);
					out.push(this.prb(this.pos, false));
				} else {
					let lo = (hit - 1) / N;
					let hi = hit / N;
					for (let i2 = 0; i2 < 50; i2++) {
						const mid = (lo + hi) / 2;
						if (this.collides(at(mid))) hi = mid;
						else lo = mid;
					}
					this.pos = at(lo);
					out.push(this.prb(this.pos, true));
				}
			} else if (gs.includes(38.2)) {
				expect(this.relative).toBe(true);
				expect(axes).toHaveLength(1);
				const a = axes[0].toLowerCase() as keyof V;
				const dist = (val(axes[0]) as number) * this.k;
				const start = { ...this.pos };
				const at = (t: number) => ({ ...start, [a]: start[a] + dist * t });
				if (!this.collides(at(1))) {
					this.pos = at(1);
					out.push(this.prb(this.pos, false), "ALARM:5");
					this.alarm = true;
					break;
				}
				let lo = 0;
				let hi = 1;
				for (let i = 0; i < 60; i++) {
					const mid = (lo + hi) / 2;
					if (this.collides(at(mid))) hi = mid;
					else lo = mid;
				}
				this.pos = at(lo);
				out.push(this.prb(this.pos, true));
			} else if (gs.includes(0) || gs.includes(1)) {
				const g53 = gs.includes(53);
				if (!g53 && !this.relative) throw new Error(`absolute move without G53 (work coordinates!): "${line}"`);
				const t = { ...this.pos };
				for (const a of axes) {
					const key = a.toLowerCase() as keyof V;
					const v = (val(a) as number) * this.k;
					t[key] = g53 ? v : this.pos[key] + v;
				}
				if (gs.includes(1)) expect(val("F")).toBeGreaterThan(0);
				this.moveTo(t, line);
			} else {
				throw new Error(`unsupported line: ${line}`);
			}
			out.push("ok");
		}
		return out.join("\n");
	}
}

// --- Worlds (probe = vertical cylinder of radius r, tip at z) -----------------

export const R_PROBE = DEFAULT_MULTI.probeDiameter / 2;
const FLOOR = -200;

export function box(x0: number, x1: number, y0: number, y1: number, top: number, r = R_PROBE): Collides {
	return (p) => {
		if (p.z < FLOOR) return true;
		if (p.z >= top) return false;
		const dx = Math.max(x0 - p.x, 0, p.x - x1);
		const dy = Math.max(y0 - p.y, 0, p.y - y1);
		return Math.hypot(dx, dy) < r;
	};
}
export function pocket(x0: number, x1: number, y0: number, y1: number, top: number, r = R_PROBE): Collides {
	return (p) => p.z < top && (p.x - r < x0 || p.x + r > x1 || p.y - r < y0 || p.y + r > y1);
}
export function boss(cx: number, cy: number, rad: number, top: number, r = R_PROBE): Collides {
	return (p) => p.z < FLOOR || (p.z < top && Math.hypot(p.x - cx, p.y - cy) < rad + r);
}
export function bore(cx: number, cy: number, rad: number, top: number, r = R_PROBE): Collides {
	return (p) => p.z < top && Math.hypot(p.x - cx, p.y - cy) > rad - r;
}
export function plane(z0: number, ax: number, ay: number): Collides {
	return (p) => p.z < z0 + ax * p.x + ay * p.y;
}


/**
 * Straight vertical wall (material on one side of a line through p0), top at `top`.
 * `n` is the unit normal pointing INTO the material. Probe = cylinder of radius r.
 */
export function halfPlane(p0: { x: number; y: number }, n: { x: number; y: number }, top: number, r = R_PROBE): Collides {
	return (p) => p.z < top && (p.x - p0.x) * n.x + (p.y - p0.y) * n.y > -r;
}
