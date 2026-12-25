// Keeps the values equal in all open Edge Finder windows (Tools page and the
// window on the Carve page). gSender has no change event for plugin storage, so
// the stored values are read again regularly and right before every start.
// Only values are taken over, never the chosen place. Pure: storage is injected.

type Params = Record<string, unknown>;

/** Stored values over the current ones; missing, malformed and half-typed (NaN → null) entries are ignored. */
export function mergeParams<T extends object>(current: T, saved: unknown): { params: T; changed: boolean } {
	const now = current as Params;
	const stored = (saved && typeof saved === "object" ? saved : {}) as Params;
	const out: Params = { ...now };
	let changed = false;
	for (const key of Object.keys(now)) {
		const v = stored[key];
		if (typeof v !== typeof now[key] || (typeof v === "number" && !Number.isFinite(v)) || v === now[key]) continue;
		out[key] = v;
		changed = true;
	}
	return { params: out as T, changed };
}

export interface SyncPart<T extends object> {
	/** Storage key; the values are stored under `params`. */
	key: string;
	get: () => T;
	/** Show the values. Must not store them again. */
	set: (params: T) => void;
}

export interface SyncDeps {
	load: (key: string) => Promise<unknown>;
	/** Number of own changes so far, and whether one is still being stored: then the stored values are older. */
	writes: () => { count: number; pending: boolean };
	/** A run is in progress: its values must not change. */
	blocked: () => boolean;
}

/** Longest wait for the storage before a start; without an answer the shown values count. */
const LOAD_TIMEOUT_MS = 1000;

export function createSync(deps: SyncDeps) {
	const parts: Array<SyncPart<object>> = [];
	return {
		add<T extends object>(part: SyncPart<T>): void {
			parts.push(part as unknown as SyncPart<object>);
		},
		/** Takes over values changed in another window. Returns true when something changed here. */
		async sync(): Promise<boolean> {
			const before = deps.writes();
			if (deps.blocked() || before.pending) return false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<null>((r) => (timer = setTimeout(() => r(null), LOAD_TIMEOUT_MS)));
			const stored = await Promise.race([Promise.all(parts.map((p) => deps.load(p.key))), timeout]);
			clearTimeout(timer);
			const after = deps.writes();
			if (!stored || deps.blocked() || after.pending || after.count !== before.count) return false;
			let any = false;
			parts.forEach((p, i) => {
				const { params, changed } = mergeParams(p.get(), (stored[i] as { params?: unknown } | null | undefined)?.params);
				if (!changed) return;
				any = true;
				p.set(params);
			});
			return any;
		},
	};
}
