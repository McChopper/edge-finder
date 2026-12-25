// Coordinate frames. GRBL reports probe contacts in machine coordinates
// (MPos); a job runs in work coordinates (WPos, G54…G59). Mixing them puts
// the machine somewhere else than intended, so the multi-step code works in
// MPos ONLY and the types make the other frame unrepresentable here:
//   - positioning to computed points:  G53 G0/G1 (machine coordinates)
//   - writing the result:              G10 L2 (offset = MPos of the new zero)
// There is deliberately no WPos type in src/probe/.

declare const mposBrand: unique symbol;

/** A point in machine coordinates, always in mm. */
export interface MPos {
	readonly x: number;
	readonly y: number;
	readonly z: number;
	readonly [mposBrand]: true;
}

export function mpos(x: number, y: number, z: number): MPos {
	return { x, y, z } as MPos;
}

export function withAxis(p: MPos, axis: "x" | "y" | "z", value: number): MPos {
	return mpos(axis === "x" ? value : p.x, axis === "y" ? value : p.y, axis === "z" ? value : p.z);
}
