// Which workflow is shown: the single program or a multi-step measurement, and
// what the one large picture shows: the workpiece to choose a place from
// (part-map.ts) or the running picture of the chosen sequence (sketches.ts).

import { replaySketches } from "./form-ui";

export type Area = "single" | "multi";

let area: Area = "single";
const listeners = new Set<() => void>();
const el = (id: string) => document.getElementById(id);

export const getArea = (): Area => area;

/** Stored value → area; anything unknown falls back to the single program. */
export const parseArea = (saved: unknown): Area => (saved === "multi" ? "multi" : "single");

export function onAreaChange(fn: () => void): void {
	listeners.add(fn);
}

export const isChoosing = (): boolean => !!el("stage")?.classList.contains("choosing");

/** Switches the large picture; the keyboard focus follows if it was on the part that disappears. */
export function setChoosing(on: boolean): void {
	if (on === isChoosing()) return;
	const inPicture = !!el("stage")?.contains(document.activeElement);
	el("stage")?.classList.toggle("choosing", on);
	if (!on) replaySketches();
	if (inPicture) (on ? el("map")?.querySelector<SVGElement>('[aria-pressed="true"]') : el("again"))?.focus();
}

let picked = true;
const pickedListeners = new Set<() => void>();
/** False after a click beside the block: no place is selected, nothing can be started. */
export const isPicked = (): boolean => picked;
export function onPickedChange(fn: () => void): void {
	pickedListeners.add(fn);
}
export function setPicked(on: boolean): void {
	if (on === picked) return;
	picked = on;
	el("side")?.classList.toggle("unpicked", !on);
	pickedListeners.forEach((fn) => fn());
}

export function setArea(next: Area): void {
	if (next === area) return;
	area = next;
	for (const [id, of] of [["single", "single"], ["s-sketch", "single"], ["multi", "multi"], ["m-sketch", "multi"]]) {
		const e = el(id);
		if (e) e.hidden = next !== of;
	}
	listeners.forEach((fn) => fn());
}
