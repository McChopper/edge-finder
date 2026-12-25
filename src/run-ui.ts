// Shared control panel for both workflows: Start and Stop plus one status
// line, nothing else. Commands always go to the machine: no dry run since v0.6.4, no confirmation tick since v0.10.0, no single step
// since v0.11.0.
// Vanilla DOM, no SDK: the machine is reached only through the LiveRunner.

import type { LiveRunner } from "./run/executor";

export interface RunBarOptions {
	/** Prefix for element ids (unique per workflow). */
	id: string;
	runner: LiveRunner;
	/** Is there something valid to run right now (G-code ok, session running …)? */
	ready: () => boolean;
	/** Shown while `ready` is false and no other message is set. */
	notReadyText: () => string;
	onStart: () => void | Promise<void>;
	/** Takes over values changed in another window; true = something changed, so nothing is started. */
	refreshValues: () => Promise<boolean>;
	/** Called after the stop button was handled. A run in progress reports its own abort, see `onStart`. */
	onStop: () => void;
	/** The next start begins a sequence: it needs a free probe (Pn without P). */
	probeMustBeFree?: () => boolean;
}

export interface RunBar {
	/** Result or progress message; empty = show why Start is locked, or "Ready". */
	setStatus(text: string, kind?: "info" | "error" | "ok"): void;
	refresh(): void;
}

const ICON_START = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.2v11.6L13.6 8z"/></svg>';
const ICON_STOP = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3h10v10H3z"/></svg>';

export function createRunBar(container: HTMLElement, o: RunBarOptions): RunBar {
	const key = (id: string, cls: string, icon: string, label: string) => {
		const b = document.createElement("button");
		b.type = "button";
		b.id = `${o.id}-${id}`;
		b.className = `key ${cls}`;
		b.innerHTML = icon; // static markup from above
		b.append(label);
		return b;
	};
	const start = key("run-start", "key-start", ICON_START, "Start");
	const stop = key("run-stop", "key-stop", ICON_STOP, "Stop");
	const keys = document.createElement("div");
	keys.className = "keys";
	keys.append(start, stop);

	const status = document.createElement("p");
	status.className = "run-status";
	status.setAttribute("role", "status");

	container.classList.add("run");
	container.replaceChildren(keys, status);

	let pending = false; // an onStart call is in progress
	let stopped = false; // Stop was pressed since the last Start
	let message = "";
	let kind: "info" | "error" | "ok" = "info";

	/** Why Start is locked right now, "" if it is not. */
	const lockReason = (): string => {
		const m = o.runner.machine;
		if (!m.connected) return "Machine not connected";
		if (o.runner.probeTriggered && o.probeMustBeFree?.()) return "Probe is triggered – move it clear";
		if (!o.runner.canStart) return `Machine is not idle (${m.activeState ?? "state unknown"})`;
		if (!o.ready()) return o.notReadyText();
		return "";
	};

	const refresh = () => {
		const running = pending || o.runner.busy;
		const lock = running ? "" : lockReason();
		start.disabled = running || lock !== "";
		stop.disabled = false; // always clickable
		container.dataset.state = running ? "running" : lock ? "locked" : "ready";
		const text = message || lock || (running ? "Running …" : "Ready");
		// a finished or aborted run keeps its message; the reason for a lock is added to it
		const full = message && lock && lock !== o.notReadyText() ? `${text} ${lock}.` : text;
		if (status.textContent !== full) status.textContent = full;
		status.className = `run-status ${message ? kind : "info"}`;
	};

	start.addEventListener("click", async () => {
		if (pending) return;
		pending = true;
		stopped = false;
		refresh();
		try {
			const changed = await o.refreshValues();
			if (stopped) {
				message = "Stopped, nothing was started.";
				kind = "info";
			} else if (changed) {
				message = "The values were changed in the other Edge Finder window. Check them, then press Start again.";
				kind = "error";
			} else await o.onStart();
		} finally {
			pending = false;
			refresh();
		}
	});
	stop.addEventListener("click", async () => {
		stopped = true;
		const wasRunning = pending || o.runner.busy;
		await o.runner.stop();
		if (!wasRunning) o.onStop();
		refresh();
	});
	o.runner.subscribe(refresh);
	refresh();

	return {
		setStatus(text, k = "info") {
			message = text;
			kind = k;
			refresh();
		},
		refresh,
	};
}
