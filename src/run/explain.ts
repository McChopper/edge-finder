// Plain words for an aborted run. The raw GRBL text is kept as `detail`.
// Pure function: no DOM, no SDK.

export interface Explanation {
	text: string;
	/** Technical text, only when it says more than `text`. */
	detail?: string;
}

/** `check`: what the operator should look at first when the probe found nothing. */
export function explainAbort(raw: string, check: string): Explanation {
	const say = (text: string): Explanation => ({ text, detail: raw });
	if (/^Stop pressed/.test(raw)) return { text: "Stopped with the Stop button." };
	if (/without contact|ALARM:5\b/.test(raw)) return say(`The probe found nothing within its search distance. Check ${check}.`);
	if (/ALARM:4\b/.test(raw)) return say("The probe was already touching something before the move. Move it clear and check probe and cable.");
	if (/ALARM:1\b/.test(raw)) return say("A limit switch was hit. Move the axis clear, then home the machine again.");
	if (/ALARM:2\b/.test(raw)) return say("The next move would leave the travel of the machine. Move the workpiece or use smaller distances.");
	if (/ALARM:|reports an alarm/.test(raw)) return say("The machine reports an alarm. Check the machine and clear the alarm.");
	if (/error:\d+/.test(raw)) return say("The controller did not accept a command.");
	if (/while moving down beside it/.test(raw)) return say(`The probe touched the workpiece on its way down beside it and stopped. The workpiece reaches further out than expected. Check ${check}.`);
	if (/G38\.3\) \(\[PRB/.test(raw)) return say("The probe touched the edge while moving along it. The edge is more skewed than expected: use a larger back-off distance or a shorter measuring distance.");
	const units = raw.match(/^GRBL reports positions in (\w+)/);
	if (units) return say(`The machine reports positions in ${units[1]}, but this is set differently here. Under “More settings”, set “GRBL report ($13)” to ${units[1]}.`);
	const size = raw.match(/measured (.+?), expected (.+?) ± tolerance/);
	if (size) return say(`The measured size (${size[1]}) does not match the entered size (${size[2]}). Check the entered size and the start position, and look for chips.`);
	if (/no complete answer|could not be sent|was reset/.test(raw)) return say("The machine did not answer as expected. Check the connection.");
	return { text: raw };
}

const CLEAR: Record<string, string> = { "X+": "to the left (X-)", "X-": "to the right (X+)", "Y+": "to the front (Y-)", "Y-": "to the back (Y+)", "Z-": "up (Z+)" };

/**
 * Which way the probe comes clear after an abort: opposite to its last probing move.
 * Empty when the last motion was no probing move or ended without contact.
 * `answers[i]` belongs to `lines[i]`; `sent` lines were sent.
 */
export function clearNote(lines: readonly string[], answers: readonly string[], sent: number): string {
	for (let i = Math.min(sent, lines.length) - 1; i >= 0; i--) {
		if (!/^(G53 )?G([01]|38\.[23]) /.test(lines[i])) continue;
		const m = lines[i].match(/^G38\.[23] ([XYZ])(-?)/);
		const way = m && CLEAR[`${m[1]}${m[2] || "+"}`];
		if (!way) return "";
		const answer = answers[i] ?? "";
		if (/^\[PRB:.*:1\]$/m.test(answer)) return `The probe still touches the workpiece. Move it ${way} first.`;
		return /ALARM:|error:|:0\]/.test(answer) ? "" : `If the probe touches the workpiece, move it ${way} first.`;
	}
	return "";
}
