import { DEFAULT_PARAMS, generate, operationLabel, startInstruction } from "./gcode/generate";
import type { Corner, Direction, Operation, ProbeParams, Units, Wcs } from "./gcode/types";
import { copyText, createMachineLink, exportGcode, loadSettings, saveSettings, settingsWrites } from "./host";
import { initMulti, multiPlace, multiRunning, multiShared, multiValues, pickMulti, setMultiShared } from "./multi-ui";
import { LiveRunner, sendableLines } from "./run/executor";
import { createRunBar, type RunBar } from "./run-ui";
import { clearNote, explainAbort } from "./run/explain";
import { singlePlaces, zeroAbortNote, zeroAfterAbort, zeroLines, zeroReport, zeroSummary } from "./run/zero-report";
import { getArea, isPicked, onAreaChange, onPickedChange, parseArea, setArea, setChoosing, setPicked } from "./area";
import { advancedGroup, checkboxInput, convertUnits, fieldRow, numberInput, selectInput, setSketch, showAborted, showDone } from "./form-ui";
import { isSingle, isVariantOn, partMap, type Place, type ProbeMode, skewFromDirection, variantsOf } from "./part-map";
import { createSync } from "./settings-sync";
import { singleSketch } from "./sketches";
import "./style.css";

type Kind = Operation["kind"];

interface State {
	kind: Kind;
	direction: Direction;
	corner: Corner;
	params: ProbeParams;
}

const KINDS: Array<{ id: Kind; label: string }> = [
	{ id: "edge", label: "Edge" },
	{ id: "z", label: "Z surface" },
	{ id: "outside-edge", label: "Edge and Z" },
	{ id: "outside-corner", label: "Outside corner" },
	{ id: "inside-corner", label: "Inside corner" },
];
const DIRECTIONS: Direction[] = ["X+", "X-", "Y+", "Y-"];
const CORNERS: Corner[] = ["back-left", "back-right", "front-left", "front-right"];

type NumKey = { [K in keyof ProbeParams]: ProbeParams[K] extends number ? K : never }[keyof ProbeParams];

interface NumField {
	key: Exclude<NumKey, "wcs">;
	label: string;
	unit: "len" | "feed";
	kinds: Kind[] | "all";
	needsTwoStage?: boolean;
	/** Shown under the folded settings. */
	adv?: boolean;
}

const XY: Kind[] = ["edge", "outside-edge", "outside-corner", "inside-corner"];
const FROM_ABOVE: Kind[] = ["outside-edge", "outside-corner"];
const NO_Z: Kind[] = ["edge", "inside-corner"];

const NUM_FIELDS: NumField[] = [
	{ key: "probeDiameter", label: "Probe diameter", unit: "len", kinds: XY },
	{ key: "searchDistance", label: "Search distance", unit: "len", kinds: "all" },
	{ key: "edgeOffset", label: "Start inside the edge", unit: "len", kinds: FROM_ABOVE, adv: true },
	{ key: "probeDepth", label: "Probing depth below surface", unit: "len", kinds: FROM_ABOVE, adv: true },
	{ key: "xyClearance", label: "Side clearance", unit: "len", kinds: FROM_ABOVE, adv: true },
	{ key: "safeZ", label: "Safe Z above surface", unit: "len", kinds: FROM_ABOVE, adv: true },
	{ key: "finalLift", label: "Z lift at the end (0 = none)", unit: "len", kinds: NO_Z, adv: true },
	{ key: "retract", label: "Retract distance", unit: "len", kinds: "all", adv: true },
	{ key: "fastFeed", label: "Fast probing feed", unit: "feed", kinds: "all", adv: true },
	{ key: "slowFeed", label: "Slow probing feed", unit: "feed", kinds: "all", needsTwoStage: true, adv: true },
	{ key: "travelFeed", label: "Travel feed", unit: "feed", kinds: "all", adv: true },
];

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let state: State = {
	kind: "edge",
	direction: "X+",
	corner: "front-left",
	params: { ...DEFAULT_PARAMS },
};

function currentOp(): Operation {
	switch (state.kind) {
		case "edge":
		case "outside-edge":
			return { kind: state.kind, direction: state.direction };
		case "outside-corner":
		case "inside-corner":
			return { kind: state.kind, corner: state.corner };
		case "z":
			return { kind: "z" };
	}
}

function buildFields(): void {
	const lenUnit = state.params.units === "mm" ? "mm" : "in";
	const feedUnit = `${lenUnit}/min`;
	const main: HTMLElement[] = [];
	const adv: HTMLElement[] = [];

	for (const f of NUM_FIELDS) {
		if (f.kinds !== "all" && !f.kinds.includes(state.kind)) continue;
		if (f.needsTwoStage && !state.params.twoStage) continue;
		const input = numberInput(state.params[f.key], (v) => update({ params: { ...state.params, [f.key]: v } }));
		(f.adv ? adv : main).push(fieldRow(f.label, input, f.unit === "feed" ? feedUnit : lenUnit));
	}
	adv.push(
		fieldRow(
			"Units",
			selectInput<Units>([["mm", "mm (G21)"], ["inch", "inch (G20)"]], state.params.units, (v) => {
				update({ params: convertUnits(state.params, NUM_FIELDS.map((f) => f.key), v) });
				buildFields();
			}),
		),
		fieldRow(
			"Second, slow touch",
			checkboxInput(state.params.twoStage, (v) => {
				update({ params: { ...state.params, twoStage: v } });
				buildFields();
			}),
		),
	);
	const wcsOptions: Array<[string, string]> = [["0", "active (P0)"]];
	for (let i = 1; i <= 6; i++) wcsOptions.push([String(i), `G${53 + i} (P${i})`]);
	main.push(
		fieldRow(
			"Set zero in",
			selectInput(wcsOptions, String(state.params.wcs), (v) => update({ params: { ...state.params, wcs: Number(v) as Wcs } })),
		),
	);

	$("fields").replaceChildren(...main);
	$("adv").replaceChildren(
		advancedGroup("s-adv", "More settings", adv, () => {
			// probe and coordinate system belong to the machine, not to these settings
			const { probeDiameter, wcs } = convertUnits(state.params, ["probeDiameter"], DEFAULT_PARAMS.units);
			update({ params: { ...DEFAULT_PARAMS, probeDiameter, wcs } });
			buildFields();
		}, openCalibration),
	);
}

/** The selected place of the visible workflow. */
function currentPlace(): Place {
	const base: Place = { mode: state.kind, direction: state.direction, corner: state.corner, calibKind: "inside" };
	return getArea() === "multi" ? { ...base, ...multiPlace() } : base;
}

/** Extra function, reached from the folded settings only (not a place on the workpiece). */
const openCalibration = (): void => {
	pick({ mode: "calibrate" });
	// the button is far down in the settings: show the new title and picture
	$("side").scrollTop = 0;
	window.scrollTo(0, 0);
};

const isLocked = (): boolean => !!runner?.busy || multiRunning();

/** A place or a variant was picked: switch the workflow and take over direction or corner. */
function pick(to: Partial<Place> & { mode: ProbeMode }): void {
	if (isLocked()) return;
	const from = currentPlace();
	const direction = to.direction ?? from.direction;
	const { mode } = to;
	if (isSingle(mode)) {
		update({ kind: mode, direction, corner: to.corner ?? state.corner });
		buildFields();
		setArea("single");
	} else {
		pickMulti(mode, {
			...(mode === "skew" ? skewFromDirection(direction) : {}),
			...(to.calibKind ? { calibKind: to.calibKind } : {}),
		});
		setArea("multi");
	}
	setPicked(true);
	renderMap();
	setChoosing(false);
}

let mapShown = "";
function renderMap(): void {
	const place = currentPlace();
	const locked = isLocked();
	const html = partMap(place, locked, !isPicked());
	$<HTMLButtonElement>("again").disabled = locked;
	if (locked) setChoosing(false); // a run shows its sequence
	const variants = variantsOf(place.mode);
	const key = html + place.mode + place.calibKind;
	if (key === mapShown) return; // unchanged: keep the keyboard focus
	mapShown = key;

	const map = $("map");
	const focused = map.contains(document.activeElement) ? (document.activeElement as SVGElement).dataset.place : undefined;
	map.innerHTML = html; // generated in part-map.ts, never user input
	$("thumb").innerHTML = html;
	if (focused) map.querySelector<SVGElement>(`[data-place="${focused}"]`)?.focus();

	$("variants").replaceChildren(
		...variants.map((v) => {
			const b = document.createElement("button");
			b.type = "button";
			b.textContent = v.label;
			b.disabled = locked;
			b.setAttribute("aria-pressed", String(isVariantOn(v, place)));
			b.addEventListener("click", () => pick(v));
			return b;
		}),
	);
}

function initMap(): void {
	const map = $("map");
	const pickFrom = (target: EventTarget | null): boolean => {
		const hit = (target as Element | null)?.closest<SVGElement>("[data-place]");
		if (!hit) return false;
		const { mode, direction, corner } = hit.dataset;
		pick({ mode: mode as ProbeMode, direction: direction as Direction | undefined, corner: corner as Corner | undefined });
		return true;
	};
	const clear = () => {
		if (!isLocked()) setPicked(false);
	};
	map.addEventListener("click", (e) => {
		if (!pickFrom(e.target) && !(e.target as Element).closest(".pm-body")) clear();
	});
	map.addEventListener("keydown", (e) => {
		if (e.key === "Escape") clear();
		if ((e.key === "Enter" || e.key === " ") && pickFrom(e.target)) e.preventDefault();
	});
}

function renderSelectors(): void {
	setSketch($("s-sketch"), singleSketch(state.kind, state.direction, state.corner));
	const kind = KINDS.find((k) => k.id === state.kind);
	$("kind-title").textContent = kind?.label ?? "";
	renderMap();
}

let lastGcode = "";

// --- Run state (single program) ----------------------------------------------
// `runPos` = number of lines sent by the last complete run (0 or all of them).
let runLines: string[] = [];
let runPos = 0;
let runCurrent = -1; // line being sent right now (live)
let runFailed = -1; // line that failed (kept visible until the next change)
let runner: LiveRunner;
let bar: RunBar;

function resetRun(): void {
	runPos = 0;
	runCurrent = -1;
	runFailed = -1;
	$("s-outcome").replaceChildren(); // the confirmation belongs to the last run only
}

/** G-code preview with the run progress: sent lines, current line, failed line. */
function renderCode(): void {
	const code = $("code");
	if (!lastGcode) return;
	let k = 0; // index among sendable lines
	const spans = lastGcode.replace(/\n$/, "").split("\n").map((line) => {
		const span = document.createElement("span");
		span.className = "ln";
		span.textContent = line + "\n";
		if (sendableLines(line).length) {
			if (k === runFailed) span.classList.add("failed");
			else if (k === runCurrent) span.classList.add("current");
			else if (k < runPos) span.classList.add("sent");
			k++;
		}
		return span;
	});
	code.replaceChildren(...spans);
	// scroll inside the code box only: the page must not move while a run is going on
	const line = code.querySelector<HTMLElement>(".current, .failed");
	if (line) code.scrollTop += line.getBoundingClientRect().top - code.getBoundingClientRect().top - code.clientHeight / 2;
}

/** Header badge: probe input from GRBL's Pn field. */
function renderProbeState(): void {
	const el = $("probe-state");
	const m = runner.machine;
	const st = m.connected ? m.probe : "unknown";
	el.dataset.state = st;
	el.textContent = `Probe: ${st === "free" ? "Free" : st === "triggered" ? "Triggered" : "Unknown"}`;
	el.title = st === "unknown" ? "No status report from GRBL (not connected?)" : "From the GRBL status, field Pn:P";
}

function lockInputs(): void {
	const locked = runner.busy;
	for (const id of ["fields", "adv"])
		$(id)
			.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button")
			.forEach((el) => (el.disabled = locked));
	renderMap();
}

/** Header chip: connection and GRBL state (shared by both workflows). */
function renderMachineState(): void {
	const el = $("machine-state");
	const m = runner.machine;
	el.dataset.state = !m.connected ? "off" : runner.canStart ? "ok" : m.activeState === "Alarm" ? "alarm" : "busy";
	el.textContent = m.connected ? `Machine: ${m.activeState ?? "state unknown"}` : "Machine: not connected";
}

async function runSingle(): Promise<void> {
	if (!lastGcode) return;
	const op = currentOp();
	resetRun(); // always from the beginning, never resume in the middle

	bar.setStatus("Running …");
	const res = await runner.run(
		runLines,
		(i) => {
			runCurrent = i;
			renderCode();
		},
		{ requireProbeFree: true },
	);
	runCurrent = -1;
	if (res.ok) {
		runPos = runLines.length;
		const zero = zeroReport(runLines, runner.machine.wcs);
		if (zero) showDone($("s-outcome"), `Zero point set in ${zero.system}`, zeroLines(zero, singlePlaces(op)));
		bar.setStatus(zero ? `Done: ${zeroSummary(zero)}.` : "Done.", "ok");
	} else {
		runFailed = Math.max(0, res.sent - 1);
		const note = zeroAbortNote(zeroAfterAbort(runLines, res.answers, res.sent, runner.machine.wcs));
		showAborted($("s-outcome"), explainAbort(res.error, "the start position and the search distance"), note, clearNote(runLines, res.answers, res.sent));
		bar.setStatus("Aborted, see below.", "error");
	}
	renderCode();
}

function renderPreview(): void {
	const op = currentOp();
	const res = generate(op, state.params);
	const next = res.ok ? res.gcode : "";
	if (next !== lastGcode) {
		lastGcode = next;
		runLines = sendableLines(next);
		resetRun();
		bar?.setStatus("");
	}

	$("start").textContent = res.ok ? `Start with the ${startInstruction(op, state.params)}.` : "";
	const errors = $("errors");
	errors.replaceChildren(
		...res.errors.map((e) => {
			const li = document.createElement("li");
			li.textContent = e;
			return li;
		}),
	);
	if (res.ok) renderCode();
	else $("code").textContent = "No G-code: please correct the inputs listed above.";
	$("code").classList.toggle("empty", !res.ok);
	bar?.refresh();
	$<HTMLButtonElement>("copy").disabled = !res.ok;
	$<HTMLButtonElement>("export").disabled = !res.ok;
}

/** Same values in the Tools page and the window on the Carve page. */
const settingsSync = createSync({ load: (key) => loadSettings<unknown>(key), writes: settingsWrites, blocked: () => isLocked() });
const SYNC_MS = 1000;

const singleShared = () => ({ diameterMm: state.params.probeDiameter * (state.params.units === "inch" ? 25.4 : 1), wcs: state.params.wcs });

/** One probe and one coordinate system for all places: takes over what was entered in the other workflow. */
function setSingleShared(diameterMm: number, wcs: Wcs): void {
	const now = singleShared();
	const sameSize = !(diameterMm > 0) || Math.abs(now.diameterMm - diameterMm) < 1e-3;
	if (sameSize && now.wcs === wcs) return;
	const inch = state.params.units === "inch";
	const probeDiameter = sameSize ? state.params.probeDiameter : Number((diameterMm / (inch ? 25.4 : 1)).toFixed(inch ? 5 : 4));
	state = { ...state, params: { ...state.params, probeDiameter, wcs } };
	buildFields();
	renderPreview();
	void saveSettings(state);
}

function update(patch: Partial<State>): void {
	state = { ...state, ...patch };
	renderSelectors();
	renderPreview();
	setStatus("");
	if (patch.params) {
		const s = singleShared();
		setMultiShared(s.diameterMm, s.wcs);
	}
	void saveSettings(state); // at once: the user may leave the page or look at the other window right away
}

function setStatus(text: string, isError = false): void {
	const s = $("status");
	s.textContent = text;
	s.classList.toggle("error", isError);
}

function fileName(): string {
	const slug = operationLabel(currentOp())
		.toLowerCase()
		.replace(/[^a-z0-9+-]+/g, "-")
		.replace(/\+/g, "plus")
		.replace(/^-|-$/g, "");
	return `edgefinder-${slug}.nc`;
}

/** Merge stored settings over defaults, ignoring anything malformed. */
function restore(saved: unknown): State {
	const base: State = { ...state, params: { ...DEFAULT_PARAMS } };
	if (!saved || typeof saved !== "object") return base;
	const s = saved as Partial<State>;
	const params = { ...DEFAULT_PARAMS };
	if (s.params && typeof s.params === "object") {
		for (const key of Object.keys(DEFAULT_PARAMS) as Array<keyof ProbeParams>) {
			const v = (s.params as unknown as Record<string, unknown>)[key];
			if (typeof v === typeof DEFAULT_PARAMS[key]) (params as unknown as Record<string, unknown>)[key] = v;
		}
		// Settings saved before v0.6.1 have no travel feed: the mm default would be far too fast in inch.
		if (typeof (s.params as Partial<ProbeParams>).travelFeed !== "number" && params.units === "inch")
			params.travelFeed = Number((DEFAULT_PARAMS.travelFeed / 25.4).toFixed(1));
	}
	return {
		kind: KINDS.some((k) => k.id === s.kind) ? (s.kind as Kind) : base.kind,
		direction: DIRECTIONS.includes(s.direction as Direction) ? (s.direction as Direction) : base.direction,
		corner: CORNERS.includes(s.corner as Corner) ? (s.corner as Corner) : base.corner,
		params,
	};
}

async function init(): Promise<void> {
	$("copy").addEventListener("click", async () => {
		if (!lastGcode) return;
		const ok = await copyText(lastGcode);
		setStatus(ok ? "Copied to the clipboard." : "Copying is not possible – please select the text and copy it by hand.", !ok);
	});
	$("export").addEventListener("click", async () => {
		if (!lastGcode) return;
		const res = await exportGcode(lastGcode, fileName());
		setStatus(res.success ? "Saved." : res.message || "Not saved.", !res.success);
	});
	initMap();
	$("again").addEventListener("click", () => setChoosing(true));
	onAreaChange(renderMap);
	onPickedChange(() => {
		renderMap();
		bar.setStatus("");
	});
	runner = new LiveRunner(createMachineLink());
	bar = createRunBar($("s-runbar"), {
		id: "s",
		runner,
		ready: () => isPicked() && lastGcode !== "",
		notReadyText: () => (isPicked() ? "Check the inputs" : "Tap a place first"),
		probeMustBeFree: () => true,
		onStart: runSingle,
		refreshValues: settingsSync.sync,
		onStop: () => {
			bar.setStatus(runner.machine.connected ? "Stop sent." : "Nothing was sent.");
		},
	});
	runner.subscribe(lockInputs);
	runner.subscribe(renderProbeState);
	runner.subscribe(renderMachineState);
	renderProbeState();
	renderMachineState();
	const multiReady = initMulti(runner, renderMap, openCalibration, setSingleShared, settingsSync.sync);

	const [saved, savedArea, savedPicked] = await Promise.all([loadSettings<unknown>(), loadSettings<unknown>("area"), loadSettings<unknown>("picked")]);
	state = restore(saved);
	setArea(parseArea(savedArea));
	setPicked(savedPicked !== false);
	onPickedChange(() => void saveSettings(isPicked(), "picked"));
	onAreaChange(() => void saveSettings(getArea(), "area"));
	await multiReady;
	if (isPicked() && currentPlace().mode === "calibrate") setChoosing(false); // no place on the workpiece belongs to it
	// settings stored before v0.17 may differ: the place used last wins
	if (getArea() === "multi") {
		const m = multiShared();
		setSingleShared(m.diameterMm, m.wcs);
	} else {
		const s = singleShared();
		setMultiShared(s.diameterMm, s.wcs);
	}
	renderSelectors();
	buildFields();
	renderPreview();

	settingsSync.add<ProbeParams>({
		key: "settings",
		get: () => state.params,
		set: (params) => {
			state = { ...state, params };
			buildFields();
			renderPreview();
		},
	});
	settingsSync.add(multiValues);
	window.setInterval(() => void settingsSync.sync(), SYNC_MS);
}

void init();
