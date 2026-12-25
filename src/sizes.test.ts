import { describe, expect, it } from "vitest";
import { DEFAULT_MULTI } from "./probe/session";
import { defaultSizes, restoreSizes, sizeFor, storeSize } from "./sizes";

describe("one size per place", () => {
	const p = { ...DEFAULT_MULTI, sizeX: 6, sizeY: 12 };
	it("a size typed for the bore does not reach any other place", () => {
		const s = storeSize(defaultSizes(), "bore", p);
		expect(sizeFor(s, "bore", "inside", "mm").sizeX).toBe(6);
		for (const m of ["boss", "rect-inside", "rect-outside", "calibrate"] as const) expect(sizeFor(s, m, "inside", "mm")).toEqual({ sizeX: 50, sizeY: 30 });
	});
	it("ring gauge and gauge block are separate references", () => {
		const s = storeSize(defaultSizes(), "calibrate", { ...p, calibKind: "outside" });
		expect(sizeFor(s, "calibrate", "outside", "mm").sizeX).toBe(6);
		expect(sizeFor(s, "calibrate", "inside", "mm").sizeX).toBe(50);
	});
	it("keeps the last valid size while a value is half typed", () => {
		const s = storeSize(defaultSizes(), "bore", p);
		expect(storeSize(s, "bore", { ...p, sizeX: Number.NaN })).toEqual(s);
	});
	it("does not drift when the units change again and again", () => {
		let s = storeSize(defaultSizes(), "bore", { ...p, sizeX: 6.13 });
		for (let i = 0; i < 20; i++) {
			const units = i % 2 ? "mm" : "inch";
			s = storeSize(s, "bore", { ...p, units, ...sizeFor(s, "bore", "inside", units) });
		}
		expect(sizeFor(s, "bore", "inside", "mm").sizeX).toBe(6.13);
	});
	it("takes the one size of older versions for the place used last", () => {
		const s = restoreSizes({ sizeX: 6 }, "bore", p);
		expect([sizeFor(s, "bore", "inside", "mm").sizeX, sizeFor(s, "boss", "inside", "mm").sizeX]).toEqual([6, 50]);
		expect(restoreSizes(s, "boss", p)).toEqual(s);
	});
});
