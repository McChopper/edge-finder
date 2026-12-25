// The ONLY module that talks to gSender. Allowed since v0.2: `file`, `storage`
// and `machine` (live probing). Never import `gsender`, `gcode` or parser
// functions here — see CLAUDE.md.
//
// `machine` is used for exactly this, nothing else:
//   - machine.getContext()                 → connected flag at start-up
//   - machine.addListener(...)             → "controller:state" (activeState), "serialport:open"/"serialport:close"
//   - machine.query(line, { until, ... })  → send ONE G-code line, collect GRBL's answer
//   - machine.command(<HostCommand>)       → only "checkStateUpdate", "feedhold", "reset"
import { file, machine, storage } from "@sienci/gsender-plugin-sdk";
import { ANSWER_END, type LineAnswer, type MachineLink, type MachineStatus, probeStateFrom } from "./run/executor";

export async function loadSettings<T>(key = "settings"): Promise<T | undefined> {
	try {
		return await storage.get<T>(key);
	} catch {
		return undefined; // outside gSender or no grant: just use defaults
	}
}

let writeCount = 0;
let writesOpen = 0;
/** Own writes so far, and whether one is still on its way (see settings-sync.ts). */
export const settingsWrites = () => ({ count: writeCount, pending: writesOpen > 0 });

export async function saveSettings(value: unknown, key = "settings"): Promise<void> {
	writeCount++;
	writesOpen++;
	try {
		await storage.set(key, value);
	} catch {
		// non-fatal
	} finally {
		writesOpen--;
	}
}

export async function exportGcode(content: string, fileName: string): Promise<{ success: boolean; message: string }> {
	return saveFile(content, fileName, "Save probing G-code", { name: "G-code", extensions: ["nc", "gcode"] });
}

/** Plain text export, e.g. the session protocol: deliberately NOT a runnable G-code file. */
export async function exportText(content: string, fileName: string): Promise<{ success: boolean; message: string }> {
	return saveFile(content, fileName, "Save log", { name: "Text", extensions: ["txt"] });
}

async function saveFile(
	content: string,
	fileName: string,
	title: string,
	filter: { name: string; extensions: string[] },
): Promise<{ success: boolean; message: string }> {
	try {
		return await file.openSaveDialog({ content, options: { defaultFileName: fileName, title, filters: [filter] } });
	} catch (err) {
		return { success: false, message: err instanceof Error ? err.message : String(err) };
	}
}

/** Clipboard API needs the manifest's "clipboard-write" permission; fall back to execCommand. */
export async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.setAttribute("readonly", "");
		ta.style.position = "fixed";
		ta.style.opacity = "0";
		document.body.appendChild(ta);
		ta.select();
		let ok = false;
		try {
			ok = document.execCommand("copy");
		} catch {
			ok = false;
		}
		ta.remove();
		return ok;
	}
}

// ---------------------------------------------------------------------------
// Machine link (live probing, v0.2)
// ---------------------------------------------------------------------------

/** The only host commands this plugin may issue (see gSender src/server/controllers). */
type HostCommand = "checkStateUpdate" | "feedhold" | "reset";

/** Controller type gSender reports for classic GRBL 1.1. grblHAL ("grblHAL") is not supported. */
const CLASSIC_GRBL = "Grbl";

function command(cmd: HostCommand): Promise<unknown> {
	return machine.command(cmd);
}

function activeStateOf(type: unknown, state: unknown): string | null {
	if (typeof type === "string" && type !== CLASSIC_GRBL) return `Unsupported (${type})`;
	const s = (state as { status?: { activeState?: unknown } } | null)?.status?.activeState;
	return typeof s === "string" && s ? s : null;
}

/** Probe pin from the same controller:state payload; unknown until GRBL sent a real status (activeState set). */
function probeOf(state: unknown): MachineStatus["probe"] {
	const st = (state as { status?: { activeState?: unknown } } | null)?.status;
	if (!st || typeof st.activeState !== "string" || !st.activeState) return "unknown";
	return probeStateFrom(st);
}

/** Active coordinate system from the same payload (`parserstate.modal.wcs`, gSender's copy of GRBL's $G). */
function wcsOf(state: unknown): string | undefined {
	const wcs = (state as { parserstate?: { modal?: { wcs?: unknown } } } | null)?.parserstate?.modal?.wcs;
	return typeof wcs === "string" ? wcs : undefined;
}

export function createMachineLink(): MachineLink {
	return {
		async sendLine(line: string, timeoutMs: number): Promise<LineAnswer> {
			const res = await machine.query(line, { until: ANSWER_END, timeout: timeoutMs, maxLines: 50 });
			return { lines: res.lines, complete: res.complete && res.reason === "until" };
		},
		async feedHold(): Promise<void> {
			await command("feedhold");
		},
		async softReset(): Promise<void> {
			await command("reset");
		},
		onStatus(cb: (s: MachineStatus) => void): () => void {
			let status: MachineStatus = { connected: false, activeState: null, probe: "unknown" };
			const push = (patch: Partial<MachineStatus>) => {
				status = { ...status, ...patch };
				if (!status.connected) {
					status.activeState = null;
					status.probe = "unknown";
					status.wcs = undefined;
				}
				cb(status);
			};
			const offs: Array<() => void> = [];
			try {
				offs.push(
					machine.addListener("controller:state", (type, state) =>
						push({ connected: true, activeState: activeStateOf(type, state), probe: probeOf(state), wcs: wcsOf(state) }),
					),
					machine.addListener("serialport:open", () => {
						push({ connected: true });
						void command("checkStateUpdate").catch(() => undefined);
					}),
					machine.addListener("serialport:close", () => push({ connected: false })),
				);
			} catch {
				// outside gSender or no grant: stays "not connected"
			}
			cb(status);
			machine
				.getContext()
				.then((ctx) => {
					const connected = !!(ctx as { connected?: unknown } | null)?.connected;
					push({ connected });
					// Ask the controller to re-emit its state so activeState is known right away.
					if (connected) void command("checkStateUpdate").catch(() => undefined);
				})
				.catch(() => push({ connected: false }));
			return () => offs.forEach((off) => off());
		},
	};
}
