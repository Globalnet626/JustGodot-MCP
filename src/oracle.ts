/**
 * Documented fixture RNG. This is a 32-bit numerical-recipes LCG step, not
 * Godot's global random. The same function is implemented in fixture_sim.gd.
 * marker = (1664525 * (seed mod 2^32) + 1013904223) mod 2^32
 */
export function fixtureMarker(seed: number): number {
  const s0 = seed >>> 0;
  return (Math.imul(1664525, s0) + 1013904223) >>> 0;
}

export const FIXTURE_DT_SECONDS = 1 / 60;
export const FIXTURE_SPEED_MPS = 2;
export const COLD_SEED = 12345;
export const COLD_SCENARIO = "cold_start_v1";
export const MOVE_DISPLACEMENT_TOLERANCE_M = 0.001;
export const ZERO_DISPLACEMENT_TOLERANCE_M = 0.00001;
export const VELOCITY_TOLERANCE_MPS = 0.00001;

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export function compareVector(
  actual: number[],
  expected: number[],
  tolerance: number,
): { ok: boolean; details: Record<string, unknown> } {
  const axes = ["x", "y", "z"];
  const mismatches: Record<string, unknown>[] = [];
  for (let i = 0; i < 3; i += 1) {
    const a = actual[i];
    const e = expected[i];
    const abs = a === undefined || e === undefined ? Number.POSITIVE_INFINITY : Math.abs(a - e);
    if (!(abs <= tolerance)) {
      mismatches.push({
        axis: axes[i],
        expected: e ?? null,
        actual: a ?? null,
        tolerance,
        abs_error: Number.isFinite(abs) ? abs : null,
      });
    }
  }
  return {
    ok: mismatches.length === 0,
    details: {
      expected,
      actual,
      tolerance_m: tolerance,
      unit: "meters",
      mismatches,
    },
  };
}
