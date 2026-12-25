import { describe, expect, it } from "vitest";
import { createSync, mergeParams } from "./settings-sync";

describe("values shared by several windows", () => {
	it("takes over changed values and ignores missing, malformed and half-typed ones", () => {
		const now = { d: 2, wcs: 0, two: true, units: "mm" };
		expect(mergeParams(now, { d: 3, wcs: 2, two: true, units: "mm", other: 1 })).toEqual({ params: { ...now, d: 3, wcs: 2 }, changed: true });
		expect(mergeParams(now, { d: null, wcs: "2", two: 1 })).toEqual({ params: now, changed: false });
		expect(mergeParams(now, undefined).changed).toBe(false);
		// a field being typed here (NaN) is stored as null: nothing to take over
		expect(mergeParams({ d: Number.NaN }, { d: null }).changed).toBe(false);
	});

	const setup = () => {
		const s = { store: { a: { params: { d: 3 } } } as Record<string, unknown>, here: { d: 2 }, count: 0, pending: false, blocked: false, onLoad: () => {} };
		const sync = createSync({
			load: async (k) => (s.onLoad(), s.store[k]),
			writes: () => ({ count: s.count, pending: s.pending }),
			blocked: () => s.blocked,
		});
		sync.add({ key: "a", get: () => s.here, set: (p) => (s.here = p) });
		return { s, sync };
	};

	it("reports a change once, then the windows are equal", async () => {
		const { s, sync } = setup();
		expect(await sync.sync()).toBe(true);
		expect(s.here).toEqual({ d: 3 });
		expect(await sync.sync()).toBe(false);
	});

	it("never changes values during a run, also when the run began while reading", async () => {
		const { s, sync } = setup();
		s.blocked = true;
		expect(await sync.sync()).toBe(false);
		s.blocked = false;
		s.onLoad = () => (s.blocked = true);
		expect(await sync.sync()).toBe(false);
		expect(s.here).toEqual({ d: 2 });
	});

	it("does not undo an own change that is newer than the stored value", async () => {
		const { s, sync } = setup();
		s.pending = true;
		expect(await sync.sync()).toBe(false);
		s.pending = false;
		s.onLoad = () => s.count++; // changed here while reading
		expect(await sync.sync()).toBe(false);
		expect(s.here).toEqual({ d: 2 });
	});

	it("does not hang when the storage does not answer", async () => {
		const sync = createSync({ load: () => new Promise(() => {}), writes: () => ({ count: 0, pending: false }), blocked: () => false });
		sync.add({ key: "a", get: () => ({ d: 2 }), set: () => {} });
		expect(await sync.sync()).toBe(false);
	});
});
