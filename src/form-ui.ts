// Shared form building blocks for both workflows: picture box, field rows, folded settings.
// Vanilla DOM, no SDK.

import { sketchKey } from "./sketches";

const shown = new WeakMap<HTMLElement, string>();

/** Puts a picture into its box; an unchanged picture is kept, so its motion does not start over. */
export function setSketch(box: HTMLElement, svg: string): void {
	const key = sketchKey(svg);
	if (shown.get(box) === key) return;
	shown.set(box, key);
	box.innerHTML = svg;
	if (!players.has(box)) {
		players.set(box, { timer: 0, over: false, hover: false });
		// touch: a tap enters and leaves at once, so it plays exactly one more time
		box.addEventListener("pointerenter", () => {
			const p = players.get(box) as Player;
			p.over = true;
			if (!p.timer) replaySketch(box, true);
		});
		box.addEventListener("pointerleave", (e) => {
			const p = players.get(box) as Player;
			p.over = false;
			// the first pass after choosing a place always runs to its end
			if (p.timer && p.hover && e.pointerType !== "touch") stopSketch(box);
		});
	}
	replaySketch(box);
}

interface Player {
	/** Runs until the end of the current pass; 0 = the picture stands still. */
	timer: number;
	/** The pointer is over the picture: play on. */
	over: boolean;
	/** This pass was started by the pointer: it ends as soon as the pointer leaves. */
	hover: boolean;
}
const players = new Map<HTMLElement, Player>();

/** Plays the sequence once, then the picture stands still on its end (all contacts and the zero point visible). */
function replaySketch(box: HTMLElement, hover = false): void {
	const svg = box.querySelector("svg");
	const p = players.get(box);
	if (!svg || !p) return;
	if (matchMedia("(prefers-reduced-motion: reduce)").matches) return rest(svg);
	window.clearTimeout(p.timer);
	p.hover = hover;
	svg.setCurrentTime(0);
	svg.unpauseAnimations();
	p.timer = window.setTimeout(() => {
		if (p.over && box.offsetParent) replaySketch(box, true);
		else stopSketch(box);
	}, secondsOf(svg) * 1000);
}

const secondsOf = (svg: SVGSVGElement): number => Number(svg.dataset.seconds) || 0;

/** Stands still on the end of the sequence. */
function stopSketch(box: HTMLElement): void {
	const svg = box.querySelector("svg");
	const p = players.get(box);
	if (!svg || !p) return;
	window.clearTimeout(p.timer);
	p.timer = 0;
	svg.pauseAnimations();
	svg.setCurrentTime(secondsOf(svg) - 0.01);
}

/** The pictures become visible: show the sequence from its beginning. */
export function replaySketches(): void {
	for (const box of players.keys()) replaySketch(box);
}

/** Freezes a picture on its rest frame (first contact). */
function rest(svg: SVGSVGElement | null): void {
	if (!svg) return;
	svg.pauseAnimations();
	svg.setCurrentTime(Number(svg.dataset.still) || 0);
}

export function fieldRow(label: string, control: HTMLElement, unit = ""): HTMLElement {
	const r = document.createElement("label");
	r.className = "field";
	const s = document.createElement("span");
	s.textContent = label;
	const u = document.createElement("em");
	u.textContent = unit;
	r.append(s, control, u);
	return r;
}

const openGroups = new Set<string>();

/**
 * Folded settings. The open state is remembered per key (within this page load),
 * so re-rendering the fields does not close them. The probe calibration is tucked away here too.
 */
export function advancedGroup(key: string, summary: string, rows: HTMLElement[], onDefaults: () => void, onCalibrate?: () => void): HTMLElement {
	const d = document.createElement("details");
	d.className = "advanced";
	d.open = openGroups.has(key);
	d.addEventListener("toggle", () => (d.open ? openGroups.add(key) : openGroups.delete(key)));
	const s = document.createElement("summary");
	s.textContent = summary;
	const body = document.createElement("div");
	body.className = "fields";
	body.append(...rows);
	const reset = document.createElement("button");
	reset.type = "button";
	reset.textContent = "Restore defaults";
	reset.addEventListener("click", onDefaults);
	const actions = document.createElement("div");
	actions.className = "actions";
	actions.append(reset);
	if (onCalibrate) {
		const calib = document.createElement("button");
		calib.type = "button";
		calib.textContent = "Calibrate probe";
		calib.addEventListener("click", onCalibrate);
		actions.append(calib);
	}
	d.append(s, body, actions);
	return d;
}

export function numberInput(value: number, onChange: (v: number) => void): HTMLInputElement {
	const input = document.createElement("input");
	input.type = "number";
	input.step = "any";
	input.inputMode = "decimal";
	input.value = String(value);
	input.addEventListener("input", () => {
		// Accept a comma as decimal separator; empty/invalid becomes NaN and is reported by validation.
		onChange(input.value.trim() === "" ? Number.NaN : Number(input.value.replace(",", ".")));
	});
	return input;
}

export function selectInput<T extends string>(options: Array<[T, string]>, value: T, onChange: (v: T) => void): HTMLSelectElement {
	const el = document.createElement("select");
	for (const [v, t] of options) el.add(new Option(t, v));
	el.value = value;
	el.addEventListener("change", () => onChange(el.value as T));
	return el;
}

export function checkboxInput(value: boolean, onChange: (v: boolean) => void): HTMLInputElement {
	const el = document.createElement("input");
	el.type = "checkbox";
	el.checked = value;
	el.addEventListener("change", () => onChange(el.checked));
	return el;
}

/** Confirmation of a finished run: headline and table. */
export function showDone(box: HTMLElement, headline: string, lines: string[]): void {
	box.className = "outcome done";
	box.replaceChildren(Object.assign(document.createElement("strong"), { textContent: headline }), ...(lines.length ? [resultTable(lines)] : []));
}

/** An aborted run: what happened, which zero points it already changed, what to do; raw GRBL text folded. */
export function showAborted(box: HTMLElement, why: { text: string; detail?: string }, zeroNote: string, wayOut = ""): void {
	const p = (text: string, className = "") => Object.assign(document.createElement("p"), { textContent: text, className });
	box.className = "outcome aborted";
	box.replaceChildren(Object.assign(document.createElement("strong"), { textContent: "Aborted" }), p(why.text), p(zeroNote, "zero-note"), ...(wayOut ? [p(wayOut)] : []), p("Check the machine before you press Start again. It then runs from the beginning."));
	if (why.detail) {
		const d = document.createElement("details");
		d.append(Object.assign(document.createElement("summary"), { textContent: "Technical details" }), p(why.detail));
		box.append(d);
	}
}

/** Same lengths and feeds in the other unit; everything not listed in `keys` stays. */
export function convertUnits<T extends { units: "mm" | "inch" }>(params: T, keys: ReadonlyArray<keyof T>, to: T["units"]): T {
	if (params.units === to) return params;
	const out = { ...params, units: to };
	for (const k of keys) (out as Record<keyof T, unknown>)[k] = to === "inch" ? round(Number(params[k]) / 25.4, 5) : round(Number(params[k]) * 25.4, 3);
	return out;
}
const round = (v: number, digits: number): number => Number(v.toFixed(digits));

/** "Label: value" lines as a two-column result table. */
export function resultTable(lines: string[]): HTMLElement {
	const dl = document.createElement("dl");
	dl.className = "results";
	for (const l of lines) {
		const i = l.indexOf(": ");
		const dt = document.createElement("dt");
		const dd = document.createElement("dd");
		dt.textContent = i > 0 ? l.slice(0, i) : "";
		dd.textContent = i > 0 ? l.slice(i + 2) : l;
		dl.append(dt, dd);
	}
	return dl;
}
