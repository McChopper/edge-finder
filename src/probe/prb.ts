// Parser for GRBL 1.1 probe reports. Pure, no DOM, no SDK.
//
// GRBL prints one `[PRB:x,y,z:s]` line per G38.x command:
//   - x,y,z are MACHINE coordinates (MPos), never work coordinates,
//   - builds with more axes append them after z (`[PRB:x,y,z,a:s]`); ignored here,
//   - in mm, or in inch when $13=1 (report inches),
//   - s = 1 contact, 0 no contact (the probe cycle failed).
// A failed G38.2 also raises ALARM:4 (probe already triggered) or ALARM:5 (no contact).

import { type MPos, mpos } from "./frames";

export type ReportUnits = "mm" | "inch";

export interface ProbeReport {
	/** Contact point in machine coordinates, converted to mm. */
	pos: MPos;
	ok: boolean;
	/** The raw line as received. */
	raw: string;
}

export type ParseOutcome =
	| { ok: true; reports: ProbeReport[] }
	| { ok: false; error: string };

const NUM = "(-?\\d+(?:\\.\\d+)?)";
// Multi-axis GRBL 1.1 builds (N_AXIS 4..6, e.g. a rotary A axis) append the extra
// axes after Z: `[PRB:x,y,z,a:s]`. Those values are accepted and ignored; the
// plugin never moves extra axes.
const EXTRA_AXES = "((?:,-?\\d+(?:\\.\\d+)?){0,3})";
const PRB_LINE = new RegExp(`^\\[PRB:${NUM},${NUM},${NUM}${EXTRA_AXES}:([01])\\]$`);

/** Match one PRB line → X/Y/Z (report units) and the success flag; null when malformed. */
function matchPrb(line: string): { x: number; y: number; z: number; ok: boolean } | null {
	const m = line.match(PRB_LINE);
	if (!m) return null;
	return { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]), ok: m[5] === "1" };
}

const ALARM_TEXT: Record<string, string> = {
	"1": "limit switch triggered",
	"2": "target outside the machine travel (soft limit)",
	"3": "reset during motion",
	"4": "probe was already triggered before probing",
	"5": "no contact within the search distance",
	"6": "homing: reset",
	"7": "homing: door opened",
	"8": "homing: could not clear the limit switch",
	"9": "homing: could not find the limit switch",
};

/** One `[PRB:x,y,z:s]` line → MPos in mm and the success flag; null when the line is not a valid PRB report. */
export function parsePrbLine(line: string, reportUnits: ReportUnits): { pos: MPos; ok: boolean; raw: string } | null {
	const m = matchPrb(line.trim());
	if (!m) return null;
	const k = reportUnits === "inch" ? 25.4 : 1;
	return { pos: mpos(m.x * k, m.y * k, m.z * k), ok: m.ok, raw: line.trim() };
}

/**
 * Units GRBL really reports in: it prints positions with 3 decimals in mm and
 * with 4 in inch (N_DECIMAL_COORDVALUE_MM / _INCH). Undefined when unclear.
 */
export function unitsOfReport(raw: string): ReportUnits | undefined {
	const decimals = new Set([...raw.replace(/:[01]\]$/, "").matchAll(/\.(\d+)/g)].map((m) => m[1].length));
	if (decimals.size !== 1) return undefined;
	return decimals.has(3) ? "mm" : decimals.has(4) ? "inch" : undefined;
}

/**
 * G38.3 used as a GUARDED positioning move: it must travel the whole way
 * WITHOUT contact. GRBL 1.1 then reports `[PRB:…:0]` and no alarm; `:1` means
 * the probe touched something on the way (it stopped there). Takes the first
 * PRB line of `text` as the guard's report and returns the remaining text.
 * `plunge`: the move goes down beside the workpiece (Z), otherwise parallel to the edge.
 */
export function takeGuardReport(text: string, reportUnits: ReportUnits, plunge = false): { rest: string; pos?: MPos; error?: string } {
	const name = plunge ? "guarded plunge" : "guarded parallel move";
	const lines = text.split(/\r?\n/);
	const idx = lines.findIndex((l) => l.trim().startsWith("[PRB:"));
	if (idx < 0) {
		// No report at all: an ALARM/error further down explains why; otherwise the answer is incomplete.
		const failure = parseProbeResponse(text, reportUnits);
		return failure.ok ? { rest: text, error: `No report from the ${name} (G38.3). Aborted.` } : { rest: text, error: failure.error };
	}
	const before = parseProbeResponse(lines.slice(0, idx).join("\n"), reportUnits);
	if (!before.ok) return { rest: text, error: before.error };
	const rep = parsePrbLine(lines[idx], reportUnits);
	if (!rep) return { rest: text, error: `Unreadable report from the ${name}: "${lines[idx].trim()}". Aborted.` };
	if (rep.ok) {
		return {
			rest: text,
			error: plunge
				? `Probe touched the workpiece while moving down beside it (G38.3) (${rep.raw}). The move was stopped there. Aborted.`
				: `Probe touched something during the parallel move (G38.3) (${rep.raw}) – the edge is closer than the back-off distance (too much skew?). The move was stopped there. Aborted.`,
		};
	}
	return { rest: [...lines.slice(0, idx), ...lines.slice(idx + 1)].join("\n"), pos: rep.pos };
}

/**
 * Parse everything GRBL answered to one block. Any `:0` report, ALARM or
 * error aborts: the caller must not generate further motion afterwards.
 */
export function parseProbeResponse(text: string, reportUnits: ReportUnits): ParseOutcome {
	const k = reportUnits === "inch" ? 25.4 : 1;
	const reports: ProbeReport[] = [];

	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;

		const alarm = line.match(/^ALARM:(\d+)/i);
		if (alarm) {
			const why = ALARM_TEXT[alarm[1]] ?? "unknown alarm";
			return { ok: false, error: `GRBL reports ALARM:${alarm[1]} (${why}). Aborted – check the machine, clear the alarm with $X.` };
		}
		const err = line.match(/^error:(\d+)/i);
		if (err) {
			return { ok: false, error: `GRBL reports error:${err[1]} – the block was not executed. Aborted.` };
		}
		if (!line.startsWith("[PRB:")) continue; // ok, status reports, echoes etc.

		const m = matchPrb(line);
		if (!m) return { ok: false, error: `Unreadable probe report: "${line}". Aborted.` };
		if (!m.ok) {
			return { ok: false, error: `Probing ended without contact (${line}). Aborted.` };
		}
		reports.push({ pos: mpos(m.x * k, m.y * k, m.z * k), ok: true, raw: line });
	}

	return { ok: true, reports };
}
