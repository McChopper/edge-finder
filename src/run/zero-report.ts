// Confirmation after a run: which zero points were written, and where they are.
// Pure functions. Read from the G10 lines that were really sent (GRBL answered
// every one of them with `ok`), not from the inputs.

import type { Corner, Direction, Operation } from "../gcode/types";
import type { MultiMode } from "../probe/session";

export type ZeroAxis = "X" | "Y" | "Z";
const AXES: ZeroAxis[] = ["X", "Y", "Z"];

export interface ZeroReport {
	/** "G54" … "G59", or "the active coordinate system" when gSender does not name it. */
	system: string;
	axes: ZeroAxis[];
}

/** `lines`: sent lines without comments. `activeWcs`: active system reported by gSender, needed for P0. */
export function zeroReport(lines: readonly string[], activeWcs?: string): ZeroReport | null {
	const found = new Set<string>();
	let p = 0;
	for (const line of lines) {
		const m = line.match(/^G10 L(?:2|20) P(\d)\b(.*)$/);
		if (!m) continue;
		p = Number(m[1]);
		for (const w of m[2].matchAll(/([XYZ])-?\d/g)) found.add(w[1]);
	}
	if (found.size === 0) return null;
	const system = p > 0 ? `G${53 + p}` : /^G5[4-9]$/.test(activeWcs ?? "") ? (activeWcs as string) : "the active coordinate system";
	return { system, axes: AXES.filter((a) => found.has(a)) };
}

/** Short form for the status line: "X0 Y0 set in G54". */
export const zeroSummary = (r: ZeroReport): string => `${r.axes.map((a) => `${a}0`).join(" ")} set in ${r.system}`;

/** "Label: value" lines for the result table; axes that were left alone are named too. */
export function zeroLines(r: ZeroReport, where: Partial<Record<ZeroAxis, string>>): string[] {
	const out = r.axes.map((a) => `${a}0: ${where[a] ?? "set"}`);
	const rest = AXES.filter((a) => !r.axes.includes(a));
	if (rest.length) out.push(`${rest.join(", ")}: not changed`);
	return out;
}

const SIDE: Record<Direction, string> = { "X+": "left edge", "X-": "right edge", "Y+": "front edge", "Y-": "back edge" };

/** Where the zero of each axis is after a single program. */
export function singlePlaces(op: Operation): Partial<Record<ZeroAxis, string>> {
	const corner = (c: Corner, what: string) => {
		const [y, x] = c.split("-");
		return { X: `${x} ${what}`, Y: `${y} ${what}` };
	};
	const Z = "workpiece surface";
	switch (op.kind) {
		case "z":
			return { Z };
		case "edge":
		case "outside-edge":
			return { [op.direction[0]]: SIDE[op.direction], Z };
		case "outside-corner":
			return { ...corner(op.corner, "edge"), Z };
		case "inside-corner":
			return corner(op.corner, "wall");
	}
}

/** Where the zero of each axis is after a multi-step sequence. */
export function multiPlaces(mode: MultiMode): Partial<Record<ZeroAxis, string>> {
	const center = { "rect-outside": "block", "rect-inside": "pocket", bore: "bore", boss: "boss" }[mode as string];
	if (center) return { X: `center of the ${center}`, Y: `center of the ${center}`, Z: mode === "boss" ? "top of the boss" : "workpiece surface" };
	return mode === "z-average" ? { Z: "average of the 5 points" } : {};
}

export interface AbortedZeros {
	/** Confirmed by GRBL. */
	done: ZeroReport | null;
	/** Sent, but the answer is missing (connection lost, timeout). */
	maybe: ZeroReport | null;
}

/** Zero points an aborted run has already written. `answers[i]` belongs to `lines[i]`; `sent` lines were sent. */
export function zeroAfterAbort(lines: readonly string[], answers: readonly string[], sent: number, activeWcs?: string): AbortedZeros {
	const out = lines.slice(0, sent);
	const ok = (i: number) => /(^|\n)ok\s*$/.test(answers[i] ?? "");
	const refused = (i: number) => /(^|\n)error:/.test(answers[i] ?? "");
	return {
		done: zeroReport(out.filter((_, i) => ok(i)), activeWcs),
		maybe: zeroReport(out.filter((_, i) => !ok(i) && !refused(i)), activeWcs),
	};
}

export function zeroAbortNote({ done, maybe }: AbortedZeros): string {
	const list = (r: ZeroReport) => `${r.axes.map((a) => `${a}0`).join(" ")} in ${r.system}`;
	if (!done && !maybe) return "No zero point was changed.";
	return `${done ? `Already changed: ${list(done)}. ` : ""}${maybe ? `Possibly changed: ${list(maybe)}. ` : ""}Set the zero points again before you work.`;
}
