// Nominal sizes per place: a bore, a boss, a pocket, a block and the two
// calibration references each keep their own size. A size typed for one place
// must never move the probe at another one. Pure: no DOM, no SDK.

import type { CalibKind, MultiMode, MultiParams } from "./probe/session";
import { DEFAULT_MULTI } from "./probe/session";

/** Flat, always in mm, so it can be stored and synchronised like the other values: "sizeX.bore" → 50. */
export type Sizes = Record<string, number>;

const PLACES = ["rect-outside", "rect-inside", "bore", "boss", "calibrate-inside", "calibrate-outside"];
const AXES = ["sizeX", "sizeY"] as const;
const placeOf = (mode: MultiMode, kind: CalibKind): string => (mode === "calibrate" ? `calibrate-${kind}` : mode);
const factor = (units: MultiParams["units"]): number => (units === "inch" ? 25.4 : 1);

export function defaultSizes(): Sizes {
	return Object.fromEntries(PLACES.flatMap((p) => AXES.map((a) => [`${a}.${p}`, DEFAULT_MULTI[a]])));
}

/** Size of a place in the given units; the default for places without one. */
export function sizeFor(sizes: Sizes, mode: MultiMode, kind: CalibKind, units: MultiParams["units"]): Pick<MultiParams, "sizeX" | "sizeY"> {
	const get = (a: (typeof AXES)[number]) => Number(((sizes[`${a}.${placeOf(mode, kind)}`] ?? DEFAULT_MULTI[a]) / factor(units)).toFixed(units === "inch" ? 5 : 3));
	return { sizeX: get("sizeX"), sizeY: get("sizeY") };
}

/** Remembers the entered size for its place; a half-typed value keeps the last valid one. */
export function storeSize(sizes: Sizes, mode: MultiMode, p: Pick<MultiParams, "calibKind" | "units" | "sizeX" | "sizeY">): Sizes {
	const place = placeOf(mode, p.calibKind);
	if (!PLACES.includes(place)) return sizes;
	const out = { ...sizes };
	for (const a of AXES) if (Number.isFinite(p[a])) out[`${a}.${place}`] = Number((p[a] * factor(p.units)).toFixed(4));
	return out;
}

/** Stored settings → sizes. Before v0.18 there was one size for all places: it goes to the place used last. */
export function restoreSizes(saved: Record<string, unknown>, mode: MultiMode, p: MultiParams): Sizes {
	const out = defaultSizes();
	let found = false;
	for (const key of Object.keys(out)) {
		const v = saved[key];
		if (typeof v !== "number" || !Number.isFinite(v)) continue;
		out[key] = v;
		found = true;
	}
	return found ? out : storeSize(out, mode, p);
}
