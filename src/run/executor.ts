// Live execution of G-code lines on a classic GRBL 1.1 controller.
// Pure TypeScript: no DOM, no SDK. The SDK is reached only through the
// injected `MachineLink` (implemented in src/host.ts), so this module is fully
// testable against a virtual GRBL.
//
// Rules:
//   - one line at a time; the next line is sent only after GRBL answered `ok`,
//   - `error:`, `ALARM:`, `[PRB:…:0]`, an unreadable `[PRB:…]`, no answer
//     (timeout), a lost connection, an Alarm state or the stop button abort
//     immediately: no further line is sent,
//   - after an abort the machine is stopped (feed hold, then soft reset) unless
//     it is already standing still.

import { parseProbeResponse, takeGuardReport } from "../probe/prb";

/** Probe input from GRBL's status report: `Pn:` contains `P` → triggered. Unknown without a status report. */
export type ProbeState = "free" | "triggered" | "unknown";

/** What the host reports about the controller. `activeState` is GRBL's state word ("Idle", "Run", "Hold", "Alarm", …). */
export interface MachineStatus {
	connected: boolean;
	activeState: string | null;
	probe: ProbeState;
	/** Active coordinate system ("G54" …) as gSender last read it from GRBL. */
	wcs?: string;
}

/**
 * Probe state from gSender's parsed status (`state.status`): `pinState` holds one
 * key per letter of GRBL's `Pn:` field and is rebuilt on every status report;
 * `probeActive` is gSender's own `raw.includes("Pn:P")`. No status → unknown.
 */
export function probeStateFrom(status: unknown): ProbeState {
	if (!status || typeof status !== "object") return "unknown";
	const st = status as { pinState?: unknown; probeActive?: unknown };
	if (st.pinState && typeof st.pinState === "object") return (st.pinState as Record<string, unknown>).P ? "triggered" : "free";
	if (typeof st.pinState === "string") return st.pinState.includes("P") ? "triggered" : "free";
	if (typeof st.probeActive === "boolean") return st.probeActive ? "triggered" : "free";
	return "unknown";
}

/** Answer to one line: every line GRBL printed, and whether a terminator (ok / error / ALARM / startup banner) arrived. */
export interface LineAnswer {
	lines: string[];
	complete: boolean;
}

export interface MachineLink {
	/** Send ONE line and collect the answer until a terminator or the timeout. May reject (port closed, host busy). */
	sendLine(line: string, timeoutMs: number): Promise<LineAnswer>;
	/** Realtime feed hold (`!`). */
	feedHold(): Promise<void>;
	/** Realtime soft reset (Ctrl-X). */
	softReset(): Promise<void>;
	/** Live status; called immediately when known and on every change. Returns unsubscribe. */
	onStatus(cb: (s: MachineStatus) => void): () => void;
}

/**
 * Terminators of one line's answer. GRBL's startup banner ("Grbl 1.1h ['$' for help]")
 * is one too: after a soft reset no `ok` will ever come for the line in flight.
 */
export const ANSWER_END = /^(ok|error:\s*\d+|ALARM:\s*\d+|Grbl \S+.*)$/;

export const IDLE = "Idle";

const ALARM_STATE = "Machine reports an alarm. Aborted – check the machine, clear the alarm with $X.";

export function isIdle(s: MachineStatus): boolean {
	return s.connected && s.activeState === IDLE;
}

/** The lines that are actually sent: comments removed, blank lines dropped. */
export function sendableLines(gcode: string): string[] {
	return gcode
		.split(/\r?\n/)
		.map((l) => l.replace(/\([^)]*\)/g, "").replace(/;.*$/, "").trim())
		.filter(Boolean);
}

const BASE_TIMEOUT_MS = 60_000;

/**
 * How long to wait for the answer to one line. GRBL answers a G38.2 only after
 * the probe move ended, so the timeout grows with search distance / feed.
 * Other lines are acknowledged when buffered (G10 waits for the buffer to drain).
 */
export function lineTimeoutMs(line: string): number {
	if (!/^G38\.[23]\b/.test(line)) return BASE_TIMEOUT_MS;
	const dist = Math.max(...[...line.matchAll(/[XYZ](-?\d+(?:\.\d+)?)/g)].map((m) => Math.abs(Number(m[1]))), 0);
	const feed = Number(line.match(/F(\d+(?:\.\d+)?)/)?.[1]);
	if (!(feed > 0)) return BASE_TIMEOUT_MS;
	return Math.max(BASE_TIMEOUT_MS / 4, Math.ceil((dist / feed) * 60_000 * 1.5) + 5_000);
}

/** Check one answer. Returns an error text (for the UI) or undefined when GRBL said `ok`. */
export function checkAnswer(line: string, answer: LineAnswer): string | undefined {
	let text = answer.lines.join("\n");
	// G38.3 is only used as a guarded positioning move: [PRB:…:0] (no contact) is the
	// good case, [PRB:…:1] means it touched something and stopped → abort.
	if (/^G38\.3\b/.test(line)) {
		const g = takeGuardReport(text, "mm", /^G38\.3 Z/.test(line));
		if (g.error) return `“${line}”: ${g.error}`;
		text = g.rest;
	}
	// Report units do not matter here: only failures are of interest.
	const parsed = parseProbeResponse(text, "mm");
	if (!parsed.ok) return `“${line}”: ${parsed.error}`;
	const last = answer.lines[answer.lines.length - 1]?.trim() ?? "";
	if (/^Grbl /.test(last)) return `“${line}”: GRBL was reset (${last}). Aborted.`;
	if (!answer.complete || last !== "ok") {
		return `“${line}”: no complete answer from GRBL (timeout or connection interrupted). Aborted.`;
	}
	return undefined;
}

export type RunOutcome =
	| { ok: true; answers: string[] }
	| { ok: false; error: string; answers: string[]; sent: number };

const STOP_SETTLE_MS = 250;
const STOP_MAX_WAIT_MS = 1500;
const IDLE_POLL_MS = 50;
/** How long a continuation block waits for the machine to report Idle after the previous block. */
export const CONTINUE_IDLE_WAIT_MS = 10_000;

type Timer = (ms: number) => Promise<void>;
const realSleep: Timer = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One controller per machine, shared by both tabs: only one run at a time.
 */
export class LiveRunner {
	private status: MachineStatus = { connected: false, activeState: null, probe: "unknown" };
	private running = false;
	private abortReason: string | null = null;
	/** The stop button already stopped the machine during this run. */
	private stoppedByUser = false;
	private readonly listeners = new Set<() => void>();
	private readonly unsubscribe: () => void;

	constructor(
		private readonly link: MachineLink,
		private readonly sleep: Timer = realSleep,
	) {
		this.unsubscribe = link.onStatus((s) => this.onStatus(s));
	}

	dispose(): void {
		this.unsubscribe();
		this.listeners.clear();
	}

	get machine(): MachineStatus {
		return this.status;
	}
	get busy(): boolean {
		return this.running;
	}
	/** Start allowed: connected, Idle and nothing running. */
	get canStart(): boolean {
		return !this.running && isIdle(this.status);
	}
	/** GRBL reports the probe input as triggered (Pn:P). */
	get probeTriggered(): boolean {
		return this.status.connected && this.status.probe === "triggered";
	}

	/** Re-render hook for the UI. Returns unsubscribe. */
	subscribe(cb: () => void): () => void {
		this.listeners.add(cb);
		return () => this.listeners.delete(cb);
	}

	private notify(): void {
		for (const cb of this.listeners) cb();
	}

	private onStatus(s: MachineStatus): void {
		this.status = { ...s };
		if (this.running && !this.abortReason) {
			if (!s.connected) this.abortReason = "Connection to the machine lost. Aborted.";
			else if (s.activeState?.startsWith("Alarm")) this.abortReason = ALARM_STATE;
		}
		this.notify();
	}

	/**
	 * Wait until the reported state is Idle. gSender reports the state only
	 * periodically, so right after the previous block it may still say "Run".
	 * Returns early on stop, disconnect or alarm (abortReason is then set).
	 */
	private async waitForIdle(maxMs: number): Promise<boolean> {
		const t0 = Date.now();
		let waited = 0;
		while (!isIdle(this.status)) {
			if (this.abortReason || !this.status.connected || this.status.activeState?.startsWith("Alarm")) return false;
			if (waited >= maxMs) return false;
			await this.sleep(IDLE_POLL_MS);
			waited = Math.max(waited + IDLE_POLL_MS, Date.now() - t0);
		}
		return !this.abortReason;
	}

	/**
	 * Send `lines` one by one. `onLine(i)` is called before line i is sent.
	 * Refuses to start unless connected and Idle. With `waitIdleMs` (continuation
	 * blocks of a multi-step session) it first waits up to that long for Idle.
	 */
	async run(
		lines: readonly string[],
		onLine?: (index: number) => void,
		opts: { requireProbeFree?: boolean; waitIdleMs?: number } = {},
	): Promise<RunOutcome> {
		const answers: string[] = [];
		if (this.running) return { ok: false, error: "A sequence is already running.", answers, sent: 0 };
		if (!isIdle(this.status) && opts.waitIdleMs && opts.waitIdleMs > 0 && this.status.connected) {
			// Counts as running, so the stop button aborts the wait.
			this.running = true;
			this.abortReason = null;
			this.stoppedByUser = false;
			this.notify();
			let idle = false;
			try {
				idle = await this.waitForIdle(opts.waitIdleMs);
			} finally {
				this.running = false;
				this.notify();
			}
			if (!idle) {
				const error =
					this.abortReason ??
					(!this.status.connected
						? "Connection to the machine lost. Aborted."
						: this.status.activeState?.startsWith("Alarm")
							? ALARM_STATE
							: `Machine did not reach the Idle state within ${(opts.waitIdleMs / 1000).toFixed(0)} s (state: ${this.status.activeState ?? "unknown"}). Nothing sent. Aborted.`);
				if (!this.stoppedByUser) await this.stopMachine();
				return { ok: false, error, answers, sent: 0 };
			}
		}
		if (!isIdle(this.status)) {
			return { ok: false, error: "Machine is not connected or not in the Idle state.", answers, sent: 0 };
		}
		// Beginning of a sequence: the probe must be free before any motion. (Later steps
		// legitimately start in contact – the retract follows the previous probe.)
		if (opts.requireProbeFree && this.status.probe === "triggered") {
			return { ok: false, error: "Probe is already triggered (Pn:P) – check the probe, cable and workpiece. Nothing sent.", answers, sent: 0 };
		}
		if (lines.length === 0) return { ok: true, answers };

		this.running = true;
		this.abortReason = null;
		this.stoppedByUser = false;
		this.notify();
		let sent = 0;
		const fail = async (error: string): Promise<RunOutcome> => {
			if (!this.stoppedByUser) await this.stopMachine();
			return { ok: false, error, answers, sent };
		};

		try {
			for (let i = 0; i < lines.length; i++) {
				if (this.abortReason) return await fail(this.abortReason);
				onLine?.(i);
				let answer: LineAnswer;
				try {
					sent++;
					answer = await this.link.sendLine(lines[i], lineTimeoutMs(lines[i]));
				} catch (err) {
					const why = err instanceof Error ? err.message : String(err);
					return await fail(this.abortReason ?? `“${lines[i]}” could not be sent: ${why}. Aborted.`);
				}
				answers.push(answer.lines.join("\n"));
				const bad = checkAnswer(lines[i], answer);
				// An abort raised while waiting wins: the answer may be stale. Only the bare alarm state
				// gives way to an answer that names the cause; either can arrive first.
				if (this.abortReason) {
					const cause = this.abortReason === ALARM_STATE && /^(ALARM:|error:|\[PRB:)/m.test(answer.lines.join("\n")) ? bad : undefined;
					return await fail(cause ?? this.abortReason);
				}
				if (bad) return await fail(bad);
			}
			return { ok: true, answers };
		} finally {
			this.running = false;
			this.notify();
		}
	}

	/**
	 * Stop button: always allowed. Aborts a running sequence (no further line)
	 * and stops the machine.
	 */
	async stop(): Promise<void> {
		if (this.running) {
			this.abortReason ??= "Stop pressed.";
			this.stoppedByUser = true;
		}
		this.notify();
		await this.stopMachine(true);
	}

	/**
	 * Feed hold first, so the axes decelerate and GRBL keeps its position; then
	 * a soft reset clears the planner buffer and the probe cycle. Skipped when
	 * the machine is not connected, or already in Idle/Alarm without `force`.
	 */
	private async stopMachine(force = false): Promise<void> {
		const st = this.status;
		if (!st.connected) return;
		if (!force && (st.activeState === IDLE || st.activeState?.startsWith("Alarm"))) return;
		try {
			await this.link.feedHold();
		} catch {
			// fall through to the reset
		}
		const t0 = Date.now();
		let waited = 0;
		while (waited < STOP_MAX_WAIT_MS) {
			const a = this.status.activeState ?? "";
			if (!this.status.connected) return;
			if (a.startsWith("Hold") || a === IDLE || a.startsWith("Alarm") || a.startsWith("Door")) {
				await this.sleep(STOP_SETTLE_MS);
				break;
			}
			await this.sleep(50);
			waited = Math.max(waited + 50, Date.now() - t0);
		}
		try {
			await this.link.softReset();
		} catch {
			// nothing more we can do from here
		}
	}
}
