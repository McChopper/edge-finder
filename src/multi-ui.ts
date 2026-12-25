// UI for the multi-step modes. Each block is sent line by line through the
// LiveRunner and GRBL's answers go straight into the state machine (submitResponse).
// Any failure aborts the session; no further block is generated.

import { fmt } from "./gcode/generate";
import type { Units, Wcs } from "./gcode/types";
import { copyText, exportGcode, exportText, loadSettings, saveSettings } from "./host";
import type { ReportUnits } from "./probe/prb";
import { CONTINUE_IDLE_WAIT_MS, type LiveRunner, sendableLines } from "./run/executor";
import { createRunBar, type RunBar } from "./run-ui";
import { clearNote, explainAbort } from "./run/explain";
import { defaultSizes, restoreSizes, type Sizes, sizeFor, storeSize } from "./sizes";
import { multiPlaces, zeroAbortNote, zeroAfterAbort, type ZeroReport, zeroLines, zeroReport, zeroSummary } from "./run/zero-report";
import { advancedGroup, checkboxInput as checkbox, convertUnits, fieldRow as row, numberInput, resultTable, selectInput as select, setSketch, showAborted, showDone } from "./form-ui";
import { isPicked, onPickedChange } from "./area";
import { directionFromSkew, type Place } from "./part-map";
import { multiSketch } from "./sketches";
import {
	abortSession,
	type PlaneAxis,
	currentStep,
	DEFAULT_MULTI,
	type MultiMode,
	type MultiParams,
	type Session,
	type StepView,
	startSession,
	submitResponse,
	validateMulti,
} from "./probe/session";

const MODES: Array<{ id: MultiMode; label: string; hint: string; more: string }> = [
	{ id: "rect-outside", label: "Block center", hint: "Start with the probe above the center of the workpiece.", more: "Z on top, then all 4 sides from outside. Sets X/Y to the center, optionally Z to the surface." },
	{ id: "rect-inside", label: "Pocket center", hint: "Start with the probe anywhere in the pocket, at probing depth.", more: "Probes all 4 walls and sets X/Y to the center." },
	{ id: "bore", label: "Bore center", hint: "Start with the probe in the bore at probing depth, not right at the wall.", more: "Probes 4 points of the wall and sets X/Y to the center of the bore." },
	{ id: "boss", label: "Boss center", hint: "Start with the probe above the center of the boss.", more: "Z on top, then 4 sides from outside. Sets X/Y to the center, optionally Z to the surface." },
	{ id: "z-average", label: "Surface average", hint: "Start with the probe above the center of the surface.", more: "Probes the center and the 4 corners of a square and sets Z0 to the average." },
	{
		id: "calibrate",
		label: "Probe calibration",
		hint: "",
		more: "Measures the effective ball diameter D_eff on a reference of known size. Ring gauge: D_eff = D_ref − W. Gauge block: D_eff = W − D_ref. W is the distance between the two contact points, D_ref the actual size of the reference. No coordinates are changed.",
	},
	{
		id: "skew",
		label: "Skew",
		hint: "Start with the probe beside the edge at point 1, at probing depth.",
		more: "Measurement only, no coordinates are changed. Probes point 1, backs off by the back-off distance, moves parallel to the edge by L and probes point 2 from the same direction. The parallel move is a guarded probing move (G38.3): if the probe touches the edge on the way, it stops there and the sequence is aborted. The back-off distance should be greater than the largest offset expected over L.",
	},
];
/** The start position on a calibration reference depends on its kind. */
const CALIB_HINT = {
	inside: "Start with the probe in the ring near its center, at probing depth.",
	outside: "Start with the probe above the center of the gauge block.",
};

type Kind = "len" | "feed";
interface Field {
	key: keyof MultiParams;
	label: string | ((m: MultiMode) => string);
	unit?: Kind;
	show: (m: MultiMode, p: MultiParams) => boolean;
	/** Shown under the folded settings. */
	adv?: boolean;
}

const isCal = (m: MultiMode, p: MultiParams, kind: "inside" | "outside") => m === "calibrate" && p.calibKind === kind;
const OUT = (m: MultiMode, p: MultiParams) => m === "rect-outside" || m === "boss" || isCal(m, p, "outside");
const IN = (m: MultiMode, p: MultiParams) => m === "rect-inside" || m === "bore" || isCal(m, p, "inside");
const ZS = (m: MultiMode, p: MultiParams) => m === "z-average" || OUT(m, p);
const round = (m: MultiMode) => m === "bore" || m === "boss";
const measureOnly = (m: MultiMode) => m === "calibrate" || m === "skew";

const FIELDS: Field[] = [
	{ key: "probeDiameter", label: (m) => (m === "calibrate" ? "Nominal probe diameter" : "Probe diameter"), unit: "len", show: (m) => m !== "z-average" },
	{
		key: "sizeX",
		label: (m) => (m === "calibrate" ? "Reference size D_ref" : round(m) ? "Nominal diameter" : "Nominal size X"),
		unit: "len",
		show: (m) => m !== "z-average" && m !== "skew",
	},
	{ key: "sizeY", label: "Nominal size Y", unit: "len", show: (m) => m === "rect-outside" || m === "rect-inside" },
	{ key: "spacing", label: "Side length of the square", unit: "len", show: (m) => m === "z-average" },
	{ key: "skewLength", label: "Measuring distance L", unit: "len", show: (m) => m === "skew" },
	{ key: "tolerance", label: (m) => (m === "skew" ? "Tolerance (largest offset over L)" : "Tolerance (start/size)"), unit: "len", show: () => true, adv: true },
	{ key: "searchDistance", label: (m) => (m === "skew" ? "Search distance" : "Search distance Z"), unit: "len", show: (m, p) => ZS(m, p) || m === "skew", adv: true },
	{ key: "probeDepth", label: "Probing depth below surface", unit: "len", show: OUT, adv: true },
	{ key: "xyClearance", label: (m) => (m === "skew" ? "Back-off distance" : "Side clearance"), unit: "len", show: (m, p) => OUT(m, p) || m === "skew", adv: true },
	{ key: "safeZ", label: (m) => (m === "z-average" ? "Travel height above highest point" : "Safe Z above surface"), unit: "len", show: ZS, adv: true },
	{ key: "skewRef", label: "Reference length L_ref (0 = none)", unit: "len", show: (m) => m === "skew", adv: true },
	{ key: "finalLift", label: "Z lift at the end (0 = none)", unit: "len", show: (m, p) => IN(m, p) || m === "skew", adv: true },
	{ key: "retract", label: "Retract distance", unit: "len", show: () => true, adv: true },
	{ key: "fastFeed", label: "Fast probing feed", unit: "feed", show: () => true, adv: true },
	{ key: "slowFeed", label: "Slow probing feed", unit: "feed", show: (_m, p) => p.twoStage, adv: true },
	{ key: "travelFeed", label: "Travel feed", unit: "feed", show: () => true, adv: true },
];

/** Numeric settings that change with the unit. */
const LENGTHS = FIELDS.filter((f) => f.unit).map((f) => f.key);

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let mode: MultiMode = "rect-outside";
let params: MultiParams = { ...DEFAULT_MULTI };
/** Every place keeps its own nominal size; `params.sizeX/sizeY` are those of the selected place. */
let sizes: Sizes = defaultSizes();
let session: Session | null = null;
/** Zero points written by the finished sequence. */
let zero: ZeroReport | null = null;
/** Which zero points an aborted sequence had already changed. */
let abortNote = "";
/** Which way the probe comes clear after an abort. */
let wayOut = "";
let runner: LiveRunner;
let bar: RunBar;

const lenUnit = (units: Units = params.units): string => (units === "mm" ? "mm" : "in");
/** Results keep the units of the run they belong to. */
const resultUnits = (): Units => session?.params.units ?? params.units;
/** mm (machine coordinates) → display in the units of the run. */
function show(vmm: number): string {
	const u = resultUnits();
	return fmt(vmm / (u === "inch" ? 25.4 : 1), u);
}

export const multiRunning = (): boolean => session?.status === "running";

/** The selected place for the workpiece map. */
export function multiPlace(): Partial<Place> & { mode: MultiMode } {
	return {
		mode,
		calibKind: params.calibKind,
		...(mode === "skew" ? { direction: directionFromSkew(params.skewEdge, params.skewDir) } : {}),
	};
}

/** Selects a mode from the workpiece map; the result of another mode is cleared. */
export function pickMulti(next: MultiMode, patch: Partial<MultiParams>): void {
	if (multiRunning()) return;
	mode = next;
	setParams({ ...patch, ...sizeFor(sizes, next, patch.calibKind ?? params.calibKind, params.units) }, true);
	renderSession();
}

const save = (): void => void saveSettings({ mode, params: { ...params, ...sizes } }, "multi");

/** A finished or aborted run belongs to the values it was started with: after a change its result must not stay. */
function dropResult(): void {
	if (!session || multiRunning() || runner.busy) return;
	session = null;
	zero = null;
	status("");
	bar.setStatus("");
	$("m-run").hidden = true;
}

export const multiShared = () => ({ diameterMm: params.probeDiameter * (params.units === "inch" ? 25.4 : 1), wcs: params.wcs });

/** One probe and one coordinate system for all places: takes over what was entered in the other workflow. */
export function setMultiShared(diameterMm: number, wcs: Wcs): void {
	const now = multiShared();
	const sameSize = !(diameterMm > 0) || Math.abs(now.diameterMm - diameterMm) < 1e-3;
	if (sameSize && now.wcs === wcs) return;
	const inch = params.units === "inch";
	const probeDiameter = sameSize ? params.probeDiameter : Number((diameterMm / (inch ? 25.4 : 1)).toFixed(inch ? 5 : 4));
	params = { ...params, probeDiameter, wcs };
	dropResult();
	save();
	buildFields();
}

/** For settings-sync.ts: values changed in another window. */
export const multiValues = {
	key: "multi",
	/** Without the picked place and its size: the place belongs to each window, the sizes of all places are in `sizes`. */
	get: (): Partial<MultiParams> & Sizes => {
		const { calibKind: _k, skewEdge: _e, skewDir: _d, sizeX: _x, sizeY: _y, ...values } = params;
		return { ...values, ...sizes } as Partial<MultiParams> & Sizes;
	},
	set: (next: Partial<MultiParams> & Sizes): void => {
		const values: Record<string, unknown> = { ...next };
		for (const key of Object.keys(sizes)) {
			sizes = { ...sizes, [key]: next[key] };
			delete values[key];
		}
		params = { ...params, ...values };
		params = { ...params, ...sizeFor(sizes, mode, params.calibKind, params.units) };
		dropResult();
		buildFields();
	},
};

function setParams(patch: Partial<MultiParams>, rebuild = false, keepResult = false): void {
	params = { ...params, ...patch };
	sizes = storeSize(sizes, mode, params);
	save();
	if (!keepResult) dropResult();
	const shared = multiShared();
	onShared(shared.diameterMm, shared.wcs);
	if (rebuild) buildFields();
	renderValidation();
}

function buildFields(): void {
	const main: HTMLElement[] = [];
	const adv: HTMLElement[] = [];
	if (mode === "calibrate") {
		main.push(row("Measuring axis", select<PlaneAxis>([["x", "X"], ["y", "Y"]], params.calibAxis, (v) => setParams({ calibAxis: v }, true))));
		if (params.calibKind === "inside")
			adv.push(row("Center on the cross axis first", checkbox(params.calibCenter, (v) => setParams({ calibCenter: v }, true))));
	}
	if (mode === "skew") {
		const edgeAxis = params.skewEdge === "x" ? "X" : "Y";
		main.push(
			row(
				"From point 1 to 2",
				select<"1" | "-1">([["1", `${edgeAxis}+`], ["-1", `${edgeAxis}-`]], String(params.skewOffsetDir) as "1" | "-1", (v) =>
					setParams({ skewOffsetDir: Number(v) as 1 | -1 }, true),
				),
			),
		);
	}
	for (const f of FIELDS) {
		if (!f.show(mode, params)) continue;
		const input = numberInput(params[f.key] as number, (v) => setParams({ [f.key]: v } as Partial<MultiParams>));
		const label = typeof f.label === "function" ? f.label(mode) : f.label;
		(f.adv ? adv : main).push(row(label, input, f.unit === "feed" ? `${lenUnit()}/min` : f.unit ? lenUnit() : ""));
	}
	adv.push(
		row("Program units", select<Units>([["mm", "mm (G21)"], ["inch", "inch (G20)"]], params.units, (v) => setParams(convertUnits(params, LENGTHS, v), true))),
		row(
			"GRBL report ($13)",
			select<ReportUnits>([["mm", "$13=0 · mm"], ["inch", "$13=1 · inch"]], params.reportUnits, (v) => setParams({ reportUnits: v })),
		),
		row("Second, slow touch", checkbox(params.twoStage, (v) => setParams({ twoStage: v }, true))),
	);
	if (mode === "rect-outside" || mode === "boss") main.push(row("Set Z0 on the surface", checkbox(params.setZ, (v) => setParams({ setZ: v }, true))));
	if (!measureOnly(mode)) {
		const wcsOptions: Array<[string, string]> = [["0", "active (P0)"]];
		for (let i = 1; i <= 6; i++) wcsOptions.push([String(i), `G${53 + i} (P${i})`]);
		main.push(row("Set zero in", select(wcsOptions, String(params.wcs), (v) => setParams({ wcs: Number(v) as Wcs }))));
	}
	$("m-fields").replaceChildren(...main);
	$("m-adv").replaceChildren(
		advancedGroup("m-adv", "More settings", adv, () => {
			// the place picked on the workpiece stays
			const { calibKind, skewEdge, skewDir } = params;
			// probe and coordinate system belong to the machine, not to these settings
			const { probeDiameter, wcs } = convertUnits(params, ["probeDiameter"], DEFAULT_MULTI.units);
			setParams({ ...DEFAULT_MULTI, calibKind, skewEdge, skewDir, probeDiameter, wcs }, true);
		}, mode === "calibrate" ? undefined : () => onCalibrate()),
	);
	renderValidation();
	renderMode();
}

function renderMode(): void {
	setSketch($("m-sketch"), multiSketch(mode, params));
	const current = MODES.find((m) => m.id === mode);
	$("m-title").textContent = current?.label ?? "";
	$("m-hint").textContent = mode === "calibrate" ? CALIB_HINT[params.calibKind] : (current?.hint ?? "");
	$("m-more-text").textContent = current?.more ?? "";
}

/** Block that is sent next: of the running sequence, otherwise the first one with the current inputs. */
function shownStep(): StepView | null {
	if (session?.status === "running") return currentStep(session);
	const r = startSession(mode, params);
	return r.ok ? currentStep(r.session) : null;
}

function renderCode(): void {
	const step = shownStep();
	$("m-step-title").textContent = step ? `Step ${step.index + 1} of ${step.total}: ${step.title}` : "";
	$("m-code").textContent = step?.gcode ?? "No G-code: please correct the inputs listed above.";
	$("m-code").classList.toggle("empty", !step);
	$<HTMLButtonElement>("m-copy").disabled = !step;
	$<HTMLButtonElement>("m-export").disabled = !step;
}

function renderValidation(): void {
	const errors = validateMulti(mode, params);
	$("m-errors").replaceChildren(...errors.map((e) => Object.assign(document.createElement("li"), { textContent: e })));
	const locked = multiRunning() || !!runner?.busy;
	for (const id of ["m-fields", "m-adv"])
		$(id)
			.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button")
			.forEach((el) => (el.disabled = locked));
	renderCode();
	bar?.refresh();
}

function resultLines(s: Session): string[] {
	const r = s.results;
	const u = lenUnit(resultUnits());
	const out: string[] = [];
	if (r.cx !== undefined) out.push(`Center X (MPos): ${show(r.cx)} ${u}`);
	if (r.cy !== undefined) out.push(`Center Y (MPos): ${show(r.cy)} ${u}`);
	if (r.sizeX !== undefined) out.push(`${round(s.mode) ? "Chord X" : "Size X"}: ${show(r.sizeX)} ${u}`);
	if (r.sizeY !== undefined) out.push(`${round(s.mode) ? "Diameter" : "Size Y"}: ${show(r.sizeY)} ${u}`);
	if (s.contacts.top) out.push(`Surface Z (MPos): ${show(s.contacts.top.z)} ${u}`);
	if (r.zAvg !== undefined) out.push(`Z average (MPos): ${show(r.zAvg)} ${u} · min ${show(r.zMin)} · max ${show(r.zMax)}`);
	if (r.dEff !== undefined) {
		out.push(`Center distance W: ${show(r.w)} ${u}`);
		out.push(`Effective ball diameter D_eff: ${show(r.dEff)} ${u} (nominal ${show(r.dNominal)} ${u}, deviation ${show(r.dEff - r.dNominal)} ${u})`);
	}
	if (r.angleDeg !== undefined) out.push(...skewLines(s));
	return out;
}

/** Angle text with direction; offsets in program units. */
function skewLines(s: Session): string[] {
	const r = s.results;
	const u = lenUnit(resultUnits());
	const across = s.params.skewEdge === "x" ? "Y" : "X";
	const edge = s.params.skewEdge === "x" ? "X" : "Y";
	const rot =
		Math.abs(r.angleDeg) < 1e-9 ? "no measurable skew" : r.angleDeg > 0 ? "counterclockwise (top view)" : "clockwise (top view)";
	const out = [
		`Angle of the edge to the ${edge} axis: ${angleText(r.angleDeg)}° – ${rot}`,
		`Offset in ${across} over ${show(r.along)} ${u}: ${signed(r.across)} ${u}`,
	];
	if (r.lRef > 0) {
		out.push(`Offset over L_ref = ${show(r.lRef)} ${u}: ${signed(r.refShift)} ${u} in ${across} (${edge}+ end relative to ${edge}−)`);
	}
	return out;
}

function angleText(a: number): string {
	const t = a.toFixed(4);
	return t === "-0.0000" ? "0.0000" : t;
}

function signed(vmm: number): string {
	const t = show(vmm);
	return t.startsWith("-") || t === "0" ? t : `+${t}`;
}

function renderSession(): void {
	const s = session;
	$("m-run").hidden = s === null || (s.status === "running" && s.log.length === 0);
	renderValidation();
	onChange();
	if (!s) return;

	const outcome = $("m-outcome");
	outcome.className = `outcome ${s.status}`;
	const lines = resultLines(s);
	if (s.status === "aborted") {
		showAborted(outcome, explainAbort(s.error ?? "", s.mode === "skew" || s.mode === "z-average" ? "the start position and the search distance" : "the entered size and the start position"), abortNote, wayOut);
	} else if (s.status === "done") {
		if (zero) showDone(outcome, `Zero point set in ${zero.system}`, [...zeroLines(zero, multiPlaces(s.mode)), ...lines]);
		else showDone(outcome, "Measurement finished – no coordinates were changed.", lines);
	} else {
		outcome.replaceChildren(...(lines.length ? [resultTable(lines)] : []));
	}

	renderResultActions(s);
	$("m-warnings").replaceChildren(...s.warnings.map((w) => Object.assign(document.createElement("li"), { textContent: w })));
	$("m-log").replaceChildren(
		...s.log.map((e) => {
			const li = document.createElement("li");
			li.textContent = `${e.title} – ${e.note}`;
			return li;
		}),
	);
}

function status(text: string, isError = false, id = "m-status"): void {
	const el = $(id);
	el.textContent = text;
	el.classList.toggle("error", isError);
}

/** Human-readable protocol. Plain text on purpose: replaying old blocks with stale machine positions would be dangerous. */
function protocol(s: Session): string {
	const out = [
		"Edge Finder – Log",
		`Mode: ${MODES.find((m) => m.id === s.mode)?.label} · Status: ${s.status}`,
		"WARNING: Not a runnable program. The positions are only valid for this one run.",
		"",
	];
	s.log.forEach((e, i) => {
		out.push(`== Step ${i + 1}: ${e.title}`, ...e.gcode.trimEnd().split("\n").map((l) => `   ${l}`), "-- Answer:");
		out.push(...e.response.split(/\r?\n/).filter(Boolean).map((l) => `   ${l}`), `-- ${e.note}`, "");
	});
	if (s.error) out.push(`Aborted: ${s.error}`, abortNote, wayOut);
	if (zero && s.status === "done") out.push(`Zero point set in ${zero.system}`, ...zeroLines(zero, multiPlaces(s.mode)));
	out.push(...resultLines(s), ...s.warnings.map((w) => `Warning: ${w}`));
	return out.join("\n") + "\n";
}

let onShared: (diameterMm: number, wcs: Wcs) => void = () => undefined;
let onChange: () => void = () => undefined;
let onCalibrate: () => void = () => undefined;

/** Buttons under a finished measurement: apply D_eff / copy the angle. */
function renderResultActions(s: Session): void {
	const box = $("m-result-actions");
	const buttons: HTMLElement[] = [];
	if (s.status === "done" && s.mode === "calibrate" && s.results.dEff > 0) {
		const b = Object.assign(document.createElement("button"), { type: "button", className: "primary", textContent: "Use as active probe diameter" });
		b.title = "Sets the probe diameter to D_eff for all modes.";
		b.addEventListener("click", () => {
			const dEffMm = s.results.dEff;
			const k = params.units === "inch" ? 25.4 : 1;
			setParams({ probeDiameter: Number((dEffMm / k).toFixed(params.units === "inch" ? 5 : 4)) }, true, true);
			status(`Probe diameter set to ${show(dEffMm)} ${lenUnit(resultUnits())} for all modes.`);
		});
		buttons.push(b);
	}
	if (s.status === "done" && s.mode === "skew" && s.results.angleDeg !== undefined) {
		const b = Object.assign(document.createElement("button"), { type: "button", textContent: "Copy angle" });
		b.addEventListener("click", async () => {
			const ok = await copyText(angleText(s.results.angleDeg));
			status(ok ? `Angle ${angleText(s.results.angleDeg)}° copied.` : "Copying is not possible – please select the text by hand.", !ok);
		});
		buttons.push(b);
	}
	box.replaceChildren(...buttons);
	box.hidden = buttons.length === 0;
}

/** Run the current block on the machine. Reads the global session after every await (the stop button may have changed it). */
async function runBlock(): Promise<boolean> {
	if (!session || session.status !== "running") return false;
	const step = currentStep(session);
	if (!step) return false;
	bar.setStatus(`Step ${step.index + 1} of ${step.total}: ${step.title} …`);
	// Later blocks start right after the previous one: gSender may still report "Run" for a moment.
	const res = await runner.run(sendableLines(step.gcode), undefined, {
		requireProbeFree: step.index === 0,
		waitIdleMs: step.index > 0 ? CONTINUE_IDLE_WAIT_MS : 0,
	});
	const answer = res.answers.join("\n");
	const sent = res.ok ? res.answers.length : res.sent;
	wayOut = clearNote(sendableLines(step.gcode), res.answers, sent);
	abortNote = zeroAbortNote(zeroAfterAbort(sendableLines(step.gcode), res.answers, sent, runner.machine.wcs));
	if (!session || session.status !== "running") return false;
	if (!res.ok) {
		session = abortSession(session, res.error, answer);
		bar.setStatus("Aborted, see below.", "error");
		renderSession();
		return false;
	}
	const before = session.stepIndex;
	session = submitResponse(session, answer);
	// Mark live blocks in the log (the protocol shows them as executed, not pasted).
	if (session.log.length) {
		const last = session.log[session.log.length - 1];
		session = { ...session, log: [...session.log.slice(0, -1), { ...last, note: `Machine: ${last.note}` }] };
	}
	if (session.status === "aborted") {
		bar.setStatus("Aborted, see below.", "error");
	} else if (session.status === "done") {
		zero = zeroReport(sendableLines(step.gcode), runner.machine.wcs);
		bar.setStatus(zero ? `Done: ${zeroSummary(zero)}.` : "Done: measurement finished, no coordinates changed.", "ok");
	} else {
		bar.setStatus(`Step ${before + 1} done.`, "ok");
	}
	renderSession();
	return session.status === "running";
}

/** Start always begins a new sequence; it then runs to the end or to an abort. */
async function onStart(): Promise<void> {
	const r = startSession(mode, params);
	if (!r.ok) return renderValidation();
	session = r.session;
	zero = null;
	status("");
	renderSession();
	while (await runBlock()) {
		// next block; runBlock refuses once the session is no longer running
	}
}

/** `changed` is called whenever the selection or the running state may have changed. */
export async function initMulti(liveRunner: LiveRunner, changed: () => void, openCalibration: () => void, shared: (diameterMm: number, wcs: Wcs) => void, refreshValues: () => Promise<boolean>): Promise<void> {
	runner = liveRunner;
	onShared = shared;
	onChange = changed;
	onCalibrate = openCalibration;
	bar = createRunBar($("m-runbar"), {
		id: "m",
		runner,
		ready: () => isPicked() && validateMulti(mode, params).length === 0,
		notReadyText: () => (isPicked() ? "Check the inputs" : "Tap a place first"),
		probeMustBeFree: () => true,
		onStart,
		refreshValues,
		onStop: () => {
			bar.setStatus(runner.machine.connected ? "Stop sent." : "Nothing was sent.");
		},
	});
	onPickedChange(() => bar.setStatus(""));
	let wasBusy = false;
	runner.subscribe(() => {
		if (runner.busy === wasBusy) return;
		wasBusy = runner.busy;
		renderValidation();
	});

	const saved = await loadSettings<{ mode?: MultiMode; params?: Partial<MultiParams> }>("multi");
	if (saved && typeof saved === "object") {
		if (MODES.some((m) => m.id === saved.mode)) mode = saved.mode as MultiMode;
		if (saved.params && typeof saved.params === "object") {
			for (const key of Object.keys(DEFAULT_MULTI) as Array<keyof MultiParams>) {
				const v = (saved.params as Record<string, unknown>)[key];
				if (typeof v === typeof DEFAULT_MULTI[key]) (params as unknown as Record<string, unknown>)[key] = v;
			}
			sizes = restoreSizes(saved.params as Record<string, unknown>, mode, params);
			params = { ...params, ...sizeFor(sizes, mode, params.calibKind, params.units) };
			// Settings saved before v0.6.1 have no travel feed: the mm default would be far too fast in inch.
			if (typeof saved.params.travelFeed !== "number" && params.units === "inch") params.travelFeed = Number((DEFAULT_MULTI.travelFeed / 25.4).toFixed(1));
		}
	}

	$("m-copy").addEventListener("click", async () => {
		const step = shownStep();
		if (!step) return;
		const ok = await copyText(step.gcode);
		status(ok ? "Block copied." : "Copying is not possible – please select the text by hand.", !ok, "m-code-status");
	});
	$("m-export").addEventListener("click", async () => {
		const step = shownStep();
		if (!step) return;
		const res = await exportGcode(step.gcode, `edgefinder-${mode}-step-${step.index + 1}.nc`);
		status(res.success ? "Saved." : res.message || "Not saved.", !res.success, "m-code-status");
	});
	$("m-export-log").addEventListener("click", async () => {
		if (!session) return;
		const res = await exportText(protocol(session), `edgefinder-${session.mode}-log.txt`);
		status(res.success ? "Log saved." : res.message || "Not saved.", !res.success);
	});

	buildFields();
	renderSession();
}
