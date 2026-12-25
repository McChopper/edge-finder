import { describe, expect, it, vi } from "vitest";
import { DEFAULT_PARAMS, generate } from "../gcode/generate";
import { abortSession, currentStep, DEFAULT_MULTI, type MultiMode, type MultiParams, type Session, startSession, submitResponse } from "../probe/session";
import { bore, box, type Collides, Grbl, halfPlane, type V } from "../testing/virtual-grbl";
import { ANSWER_END, checkAnswer, type LineAnswer, LiveRunner, lineTimeoutMs, type MachineLink, type MachineStatus, probeStateFrom, sendableLines } from "./executor";

// ---------------------------------------------------------------------------
// Fake host link. By default every line goes to the virtual GRBL (machine
// coordinates only, collision checks, ALARM:5 without contact).
// ---------------------------------------------------------------------------

class FakeLink implements MachineLink {
	sent: string[] = [];
	calls: string[] = [];
	private cb: ((s: MachineStatus) => void) | null = null;
	status: MachineStatus = { connected: true, activeState: "Idle", probe: "free" };
	/** Override per test; return undefined to fall through to the virtual GRBL. */
	hook: ((line: string, n: number) => Promise<LineAnswer | undefined> | LineAnswer | undefined) | null = null;

	constructor(public grbl: Grbl | null = null) {}

	emit(s: Partial<MachineStatus>): void {
		this.status = { ...this.status, ...s };
		this.cb?.(this.status);
	}

	onStatus(cb: (s: MachineStatus) => void): () => void {
		this.cb = cb;
		cb(this.status);
		return () => (this.cb = null);
	}

	async sendLine(line: string): Promise<LineAnswer> {
		this.sent.push(line);
		const h = await this.hook?.(line, this.sent.length);
		if (h) return h;
		if (!this.grbl) return { lines: ["ok"], complete: true };
		const lines = this.grbl.run(line).split("\n").filter(Boolean);
		return { lines, complete: lines.length > 0 && ANSWER_END.test(lines[lines.length - 1]) };
	}

	async feedHold(): Promise<void> {
		this.calls.push("feedhold");
		this.emit({ activeState: "Hold" });
	}

	async softReset(): Promise<void> {
		this.calls.push("reset");
		this.emit({ activeState: "Idle" });
	}
}

const noSleep = async () => {};

async function liveMulti(mode: MultiMode, params: Partial<MultiParams>, world: Collides, start: V) {
	const started = startSession(mode, { ...DEFAULT_MULTI, ...params });
	if (!started.ok) throw new Error(started.errors.join("; "));
	let s: Session = started.session;
	const grbl = new Grbl(world, start);
	const link = new FakeLink(grbl);
	const runner = new LiveRunner(link, noSleep);
	let guard = 0;
	while (s.status === "running") {
		const step = currentStep(s);
		if (!step) break;
		const res = await runner.run(sendableLines(step.gcode));
		// Same rule as the UI: a failed run always aborts, even if a partial answer looked valid.
		s = res.ok ? submitResponse(s, res.answers.join("\n")) : abortSession(s, res.error, res.answers.join("\n"));
		if (++guard > 20) throw new Error("does not terminate");
	}
	return { s, grbl, link };
}

describe("helpers", () => {
	it("sends no comments and no blank lines", () => {
		expect(sendableLines("(a)\nG21\n\n  G91 (x) \nG38.2 Z-5 F100\n")).toEqual(["G21", "G91", "G38.2 Z-5 F100"]);
	});
	it("waits long enough for a slow probe move", () => {
		expect(lineTimeoutMs("G0 X1")).toBe(60_000);
		// 20 mm at 10 mm/min = 120 s → ×1.5 + 5 s
		expect(lineTimeoutMs("G38.2 Z-20 F10")).toBe(185_000);
		expect(lineTimeoutMs("G38.2 X2 F150")).toBe(15_000);
	});
	it("treats GRBL's startup banner as the end of an answer (soft reset)", () => {
		expect(ANSWER_END.test("Grbl 1.1h ['$' for help]")).toBe(true);
		expect(checkAnswer("G38.2 Z-5 F100", { lines: ["Grbl 1.1h ['$' for help]"], complete: true })).toMatch(/was reset/);
	});
	it("accepts only a complete ok", () => {
		expect(checkAnswer("G0 X1", { lines: ["ok"], complete: true })).toBeUndefined();
		expect(checkAnswer("G0 X1", { lines: [], complete: false })).toMatch(/no complete answer/);
		expect(checkAnswer("G38.2 Z-5 F100", { lines: ["[PRB:0.000,0.000,-5.000:0]", "ok"], complete: true })).toMatch(/without contact/);
		expect(checkAnswer("G0 X1", { lines: ["error:20"], complete: true })).toMatch(/error:20/);
		expect(checkAnswer("G0 X1", { lines: ["ALARM:2"], complete: true })).toMatch(/ALARM:2/);
	});
	it("accepts PRB reports of 4-axis GRBL builds", () => {
		expect(checkAnswer("G38.2 X20 F150", { lines: ["[PRB:163.895,-139.600,-9.100,0.000:1]", "ok"], complete: true })).toBeUndefined();
		expect(checkAnswer("G38.2 X20 F150", { lines: ["[PRB:163.895,-139.600,-9.100,0.000:0]", "ok"], complete: true })).toMatch(/without contact/);
	});
});

describe("continuation blocks wait for Idle", () => {
	/** Sleep that reports Idle after `n` polls, like gSender's periodic status report catching up. */
	const idleAfter = (link: FakeLink, n: number, state: Partial<MachineStatus> = { activeState: "Idle" }) => {
		let calls = 0;
		return async () => {
			if (++calls === n) link.emit(state);
		};
	};
	it("still reports Run right after the previous block: waits, then sends", async () => {
		const link = new FakeLink();
		link.emit({ activeState: "Run" });
		const runner = new LiveRunner(link, idleAfter(link, 3));
		const r = await runner.run(["G90", "G53 G0 X117"], undefined, { waitIdleMs: 10_000 });
		expect(r.ok).toBe(true);
		expect(link.sent).toEqual(["G90", "G53 G0 X117"]);
		expect(link.calls).toEqual([]);
	});
	it("never becomes Idle: sends nothing, stops the machine, clear error", async () => {
		const link = new FakeLink();
		link.emit({ activeState: "Run" });
		const runner = new LiveRunner(link, async () => {});
		const r = await runner.run(["G90"], undefined, { waitIdleMs: 500 });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/did not reach the Idle state.*Run/);
		expect(link.sent).toEqual([]);
		expect(link.calls).toEqual(["feedhold", "reset"]);
	});
	it("alarm or disconnect while waiting: sends nothing", async () => {
		for (const state of [{ activeState: "Alarm" }, { connected: false }]) {
			const link = new FakeLink();
			link.emit({ activeState: "Run" });
			const runner = new LiveRunner(link, idleAfter(link, 2, state));
			const r = await runner.run(["G90"], undefined, { waitIdleMs: 10_000 });
			expect(r.ok).toBe(false);
			expect(link.sent).toEqual([]);
		}
	});
	it("stop button while waiting: sends nothing", async () => {
		const link = new FakeLink();
		link.emit({ activeState: "Run" });
		let runner!: LiveRunner;
		let calls = 0;
		runner = new LiveRunner(link, async () => {
			if (++calls === 2) await runner.stop();
		});
		const r = await runner.run(["G90"], undefined, { waitIdleMs: 10_000 });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/Stop/);
		expect(link.sent).toEqual([]);
	});
	it("without waitIdleMs the first block still refuses at once", async () => {
		const link = new FakeLink();
		link.emit({ activeState: "Run" });
		const r = await new LiveRunner(link, async () => {
			throw new Error("must not wait");
		}).run(["G90"]);
		expect(r.ok).toBe(false);
		expect(link.sent).toEqual([]);
	});
});

describe("start gate", () => {
	it("refuses unless connected and Idle", async () => {
		const link = new FakeLink();
		const runner = new LiveRunner(link, noSleep);
		expect(runner.canStart).toBe(true);
		for (const s of [{ connected: false }, { connected: true, activeState: "Run" }, { activeState: "Alarm" }, { activeState: null }]) {
			link.emit({ connected: true, activeState: "Idle", ...s });
			expect(runner.canStart).toBe(false);
			const r = await runner.run(["G21"]);
			expect(r.ok).toBe(false);
		}
		expect(link.sent).toEqual([]);
	});
	it("runs only one sequence at a time", async () => {
		const link = new FakeLink();
		let release!: () => void;
		link.hook = (_l, n) => (n === 1 ? new Promise<LineAnswer>((r) => (release = () => r({ lines: ["ok"], complete: true }))) : undefined);
		const runner = new LiveRunner(link, noSleep);
		const first = runner.run(["G21", "G90"]);
		expect(runner.canStart).toBe(false);
		const second = await runner.run(["G91"]);
		expect(second.ok).toBe(false);
		release();
		expect((await first).ok).toBe(true);
		expect(link.sent).toEqual(["G21", "G90"]);
	});
});

describe("live multi-step runs against the virtual GRBL", () => {
	it("rectangle outside: complete run sets the zero from machine coordinates", async () => {
		const { s, grbl, link } = await liveMulti("rect-outside", { sizeX: 50, sizeY: 30 }, box(100, 150, 50, 80, -40), { x: 126.2, y: 64.3, z: -30 });
		expect(s.status).toBe("done");
		expect(grbl.offsets[1].x).toBeCloseTo(125, 2);
		expect(grbl.offsets[1].y).toBeCloseTo(65, 2);
		expect(grbl.offsets[1].z).toBeCloseTo(-40, 2);
		expect(link.sent.some((l) => l.includes("("))).toBe(false);
		expect(link.calls).toEqual([]);
	});

	it("no contact (ALARM:5): aborts at once, sends nothing after the failed probe", async () => {
		// Bore is much larger than the nominal size: the first X probe finds no wall.
		const { s, link } = await liveMulti("bore", { sizeX: 20 }, bore(0, 0, 40, -10), { x: 0, y: 0, z: -12 });
		expect(s.status).toBe("aborted");
		expect(s.error).toMatch(/ALARM:5|without contact/);
		expect(link.sent[link.sent.length - 1]).toMatch(/^G38\.2/);
	});
});

describe("aborts", () => {
	const LINES = ["G21", "G91", "G38.2 Z-10 F100", "G1 Z2 F100", "G38.2 Z-4 F25", "G90"];

	it("error: stops sending and stops a moving machine with feed hold, then reset", async () => {
		const link = new FakeLink();
		link.hook = (line) => {
			if (line.startsWith("G1")) {
				link.emit({ activeState: "Run" });
				return { lines: ["error:22"], complete: true };
			}
			return { lines: line.startsWith("G38") ? ["[PRB:0.000,0.000,-5.000:1]", "ok"] : ["ok"], complete: true };
		};
		const r = await new LiveRunner(link, noSleep).run(LINES);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/error:22/);
		expect(link.sent).toEqual(LINES.slice(0, 4));
		expect(link.calls).toEqual(["feedhold", "reset"]);
	});

	it("[PRB:…:0] aborts even when GRBL answered ok", async () => {
		const link = new FakeLink();
		link.hook = (line) => (line.startsWith("G38") ? { lines: ["[PRB:0.000,0.000,-10.000:0]", "ok"], complete: true } : undefined);
		const r = await new LiveRunner(link, noSleep).run(LINES);
		expect(r.ok).toBe(false);
		expect(link.sent).toEqual(LINES.slice(0, 3));
	});

	it("timeout (no terminator) aborts", async () => {
		const link = new FakeLink();
		link.hook = (line) => (line.startsWith("G38") ? { lines: [], complete: false } : undefined);
		const r = await new LiveRunner(link, noSleep).run(LINES);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/no complete answer/);
		expect(link.sent).toHaveLength(3);
	});

	it("a rejected send (host busy / port closed) aborts", async () => {
		const link = new FakeLink();
		link.hook = (line) => (line === "G91" ? Promise.reject(new Error("Another query is already in flight")) : undefined);
		const r = await new LiveRunner(link, noSleep).run(LINES);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/in flight/);
		expect(link.sent).toEqual(["G21", "G91"]);
	});

	it("lost connection while waiting: aborts, no further line, no stop command to a closed port", async () => {
		const link = new FakeLink();
		link.hook = (line) => {
			if (!line.startsWith("G38")) return undefined;
			link.emit({ connected: false, activeState: null });
			return { lines: [], complete: false };
		};
		const runner = new LiveRunner(link, noSleep);
		const r = await runner.run(LINES);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/Connection/);
		expect(link.sent).toHaveLength(3);
		expect(link.calls).toEqual([]);
		expect(runner.canStart).toBe(false);
	});

	it("Alarm state during the run aborts (e.g. hard limit after ok)", async () => {
		const link = new FakeLink();
		link.hook = (line) => {
			if (line === "G91") link.emit({ activeState: "Alarm" });
			return undefined;
		};
		const r = await new LiveRunner(link, noSleep).run(LINES);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/alarm/);
		expect(link.sent).toEqual(["G21", "G91"]);
		expect(link.calls).toEqual([]); // already stopped by GRBL
	});

	it("names the cause also when the alarm state arrives before the answer", async () => {
		const link = new FakeLink();
		link.hook = (line) => {
			if (!line.startsWith("G38")) return undefined;
			link.emit({ activeState: "Alarm" });
			return { lines: ["ALARM:5"], complete: true };
		};
		const r = await new LiveRunner(link, noSleep).run(LINES);
		expect(!r.ok && r.error).toMatch(/ALARM:5 \(no contact/);
		expect(link.sent).toHaveLength(3);
	});

	it("stop button during a probe: feed hold first, then one soft reset, nothing sent afterwards", async () => {
		const link = new FakeLink();
		const runner = new LiveRunner(link, noSleep);
		let answer!: (a: LineAnswer) => void;
		link.hook = (line) => {
			if (!line.startsWith("G38")) return undefined;
			link.emit({ activeState: "Run" });
			return new Promise<LineAnswer>((r) => (answer = r));
		};
		const run = runner.run(LINES);
		await vi.waitFor(() => expect(link.sent).toHaveLength(3));
		await runner.stop();
		answer({ lines: ["Grbl 1.1h ['$' for help]"], complete: true }); // the reset ends the capture
		const r = await run;
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/Stop/);
		expect(link.sent).toEqual(LINES.slice(0, 3));
		expect(link.calls).toEqual(["feedhold", "reset"]);
	});

	it("stop button is allowed while nothing runs", async () => {
		const link = new FakeLink();
		await new LiveRunner(link, noSleep).stop();
		expect(link.calls).toEqual(["feedhold", "reset"]);
		const off = new FakeLink();
		off.status = { connected: false, activeState: null, probe: "unknown" };
		await new LiveRunner(off, noSleep).stop();
		expect(off.calls).toEqual([]);
	});
});

describe("single program over the live runner", () => {
	it("every generated line is sent in order and acknowledged", async () => {
		const res = generate({ kind: "outside-corner", corner: "front-left" }, DEFAULT_PARAMS);
		expect(res.ok).toBe(true);
		const lines = sendableLines(res.gcode);
		const link = new FakeLink();
		// a free plunge beside the workpiece
		link.hook = (line) => (line.startsWith("G38.3") ? { lines: ["[PRB:0.000,0.000,-5.000:0]", "ok"], complete: true } : undefined);
		const seen: number[] = [];
		const r = await new LiveRunner(link, noSleep).run(lines, (i) => seen.push(i));
		expect(r.ok).toBe(true);
		expect(link.sent).toEqual(lines);
		expect(seen).toEqual(lines.map((_, i) => i));
	});
});

describe("safety: no SDK in src/run", () => {
	it("reaches the machine only through the injected MachineLink", async () => {
		const { readFileSync, readdirSync } = await import("node:fs");
		const dir = new URL("./", import.meta.url);
		for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))) {
			expect(readFileSync(new URL(f, dir), "utf8")).not.toMatch(/gsender-plugin-sdk/);
		}
	});
});

describe("probe input (Pn:P)", () => {
	it("reads gSender's parsed status", () => {
		expect(probeStateFrom({ activeState: "Idle", pinState: { P: true } })).toBe("triggered");
		expect(probeStateFrom({ activeState: "Idle", pinState: { Z: true } })).toBe("free");
		expect(probeStateFrom({ activeState: "Idle", pinState: {} })).toBe("free");
		expect(probeStateFrom({ activeState: "Idle", probeActive: true })).toBe("triggered");
		expect(probeStateFrom(null)).toBe("unknown");
		expect(probeStateFrom({})).toBe("unknown");
	});
	it("refuses the start of a sequence while the probe is triggered, nothing is sent", async () => {
		const link = new FakeLink();
		link.status = { connected: true, activeState: "Idle", probe: "triggered" };
		const runner = new LiveRunner(link, noSleep);
		expect(runner.probeTriggered).toBe(true);
		const r = await runner.run(["G21", "G91", "G38.2 Z-5 F100"], undefined, { requireProbeFree: true });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/triggered/);
		expect(link.sent).toEqual([]);
	});
	it("allows a continuation step that starts in contact (retract after the previous probe)", async () => {
		const link = new FakeLink();
		link.status = { connected: true, activeState: "Idle", probe: "triggered" };
		const r = await new LiveRunner(link, noSleep).run(["G1 Z2 F150"]);
		expect(r.ok).toBe(true);
	});
	it("unknown probe state does not count as triggered", () => {
		const link = new FakeLink();
		link.status = { connected: true, activeState: "Idle", probe: "unknown" };
		expect(new LiveRunner(link, noSleep).probeTriggered).toBe(false);
	});
});

describe("guarded G38.3 offset (skew)", () => {
	it("[PRB:…:0] is the good answer for G38.3, [PRB:…:1] aborts", () => {
		expect(checkAnswer("G38.3 X50 F150", { lines: ["[PRB:50.000,-6.000,-5.000:0]", "ok"], complete: true })).toBeUndefined();
		expect(checkAnswer("G38.3 X50 F150", { lines: ["[PRB:20.000,-6.000,-5.000:1]", "ok"], complete: true })).toMatch(/touched/);
		expect(checkAnswer("G38.3 X50 F150", { lines: ["ALARM:4"], complete: true })).toMatch(/ALARM:4/);
		expect(checkAnswer("G38.3 X50 F150", { lines: ["ok"], complete: true })).toMatch(/No report/);
		// G38.2 keeps the strict rule
		expect(checkAnswer("G38.2 X50 F150", { lines: ["[PRB:50.000,-6.000,-5.000:0]", "ok"], complete: true })).toMatch(/without contact/);
		expect(lineTimeoutMs("G38.3 X100 F100")).toBe(95_000);
	});
	it("live skew run: tilted edge measured, nothing written", async () => {
		const t = (0.4 * Math.PI) / 180;
		const { s, grbl, link } = await liveMulti("skew", { skewEdge: "x", skewDir: 1, skewLength: 80, xyClearance: 5, tolerance: 1 }, halfPlane({ x: 0, y: 0 }, { x: -Math.sin(t), y: Math.cos(t) }, -10), { x: 0, y: -4, z: -12 });
		expect(s.status).toBe("done");
		expect(s.results.angleDeg).toBeCloseTo(0.4, 2);
		expect(link.sent.filter((l) => l.startsWith("G38.3"))).toEqual([`G38.3 X80 F${DEFAULT_MULTI.fastFeed}`]);
		expect(Object.keys(grbl.offsets)).toHaveLength(0);
	});
	it("live skew run: edge too close → G38.3 touches, run stops before the G38.2 of point 2", async () => {
		const t = (-3 * Math.PI) / 180;
		const { s, link } = await liveMulti("skew", { skewEdge: "x", skewDir: 1, skewLength: 100, xyClearance: 5, tolerance: 0.5 }, halfPlane({ x: 0, y: 0 }, { x: -Math.sin(t), y: Math.cos(t) }, -10), { x: 0, y: -4, z: -12 });
		expect(s.status).toBe("aborted");
		expect(link.sent[link.sent.length - 1]).toMatch(/^G38\.3/);
		expect(link.sent.filter((l) => l.startsWith("G38.2"))).toHaveLength(2); // only point 1 (two-stage)
	});
});
