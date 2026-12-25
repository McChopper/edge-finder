import { describe, expect, it } from "vitest";
import { parseArea } from "./area";

describe("stored area", () => {
	it("restores the multi-step area and falls back to the single program", () => {
		expect(parseArea("multi")).toBe("multi");
		expect(parseArea("single")).toBe("single");
		for (const v of [undefined, null, "", "x", 1, {}]) expect(parseArea(v)).toBe("single");
	});
});
