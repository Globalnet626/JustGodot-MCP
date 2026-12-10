/**
 * Cockpit Test motion oracle. These numbers describe game/scripts/skate_motion.gd
 * and game/scripts/chassis_motor.gd. They are not the fixture oracle.
 * tests/godot-mcp-fixture still treats a full forward command as immediate 2 m/s,
 * so 60 ticks displace 2 m.
 */

export const COCKPIT_DT_SECONDS = 1 / 60;
export const COCKPIT_MAX_SPEED_MPS = 8;
export const COCKPIT_BOOST_SPEED_MPS = 18;
export const COCKPIT_ACCELERATION_MPS2 = 8;
export const COCKPIT_BOOST_ACCELERATION_MPS2 = 16;
export const COCKPIT_BRAKING_MPS2 = 12;
export const COCKPIT_INPUT_DEADZONE = 0.12;
export const COCKPIT_BOOST_RESERVE_SECONDS = 3;
export const COCKPIT_BOOST_RECHARGE_DELAY_SECONDS = 1;
export const COCKPIT_BOOST_RECHARGE_SECONDS = 6;
export const COCKPIT_FORWARD_60_POSITION_M = [0, 0, -4];
export const COCKPIT_FORWARD_60_VELOCITY_MPS = [0, 0, -8];
export const COCKPIT_STRAFE_30_POSITION_M = [1, 0, 0];
export const COCKPIT_STRAFE_30_VELOCITY_MPS = [4, 0, 0];
export const COCKPIT_BOOST_60_POSITION_M = [0, 0, -8];
export const COCKPIT_BOOST_60_VELOCITY_MPS = [0, 0, -16];
export const MOVE_DISPLACEMENT_TOLERANCE_M = 0.01;
export const ZERO_DISPLACEMENT_TOLERANCE_M = 0.0001;
export const VELOCITY_TOLERANCE_MPS = 0.02;

export const COCKPIT_MOTION_MODEL =
  "character_body_sweep_fixed_dt with trapezoidal 60 Hz steps and CharacterBody3D capsule collision against static world geometry. " +
  "Full-scale cruise input is radially limited to 8 m/s (boost 18 m/s) with deadzone 0.12. " +
  "Normal acceleration is 8 m/s^2, boost acceleration is 16 m/s^2, and ordinary braking is 12 m/s^2. " +
  "Boost reserve drains over 3.0 s continuous active movement, waits 1.0 s before recharging, and refills in 6.0 s. " +
  "On flat open ground from rest, 60 full-forward ticks reach z=-4 m at 8 m/s, 30 full-strafe ticks reach x=1 m at 4 m/s, " +
  "and 60 boosted full-forward ticks reach z=-8 m at 16 m/s (subject to explicit body-contact/ground tolerance in the full scene). " +
  "clear_inputs and safety interlocks zero velocity immediately. " +
  "Heading 0 leaves this translation oracle unchanged. Yaw is a separate 60 Hz scalar. " +
  "The original fixture oracle is unchanged (immediate 2 m/s, 60 ticks = 2 m).";

export function trapezoidRamp(ticks: number, acceleration: number, maxSpeed: number, dt: number): { distance: number; speed: number } {
  let speed = 0;
  let distance = 0;
  for (let step = 0; step < ticks; step += 1) {
    const next = Math.min(maxSpeed, speed + acceleration * dt);
    distance += (speed + next) * 0.5 * dt;
    speed = next;
  }
  return { distance, speed };
}
