extends RefCounted

const DT := 1.0 / 60.0
const SPEED := 2.0
const MAX_TICKS := 600
const MAX_QUEUE := 32

var epoch := 0
var tick := 0
var controlled := true
var paused := false
var scenario_id := ""
var seed_value := 0
var marker := 0
var aux_on := false
var main_on := false
var mobility_on := false
var restraint_engaged := true
var pos := Vector3.ZERO
var vel := Vector3.ZERO
var commanded_forward := 0.0
var commanded_strafe := 0.0
var last_applied := 0

var _move: Dictionary = {}
var _move_active := false
var _queue: Array = []
var _events: Array = []
var _next_event := 1
var _command_seq := 0
var _ring := 10000

func boot(is_controlled: bool, ring: int) -> void:
	controlled = is_controlled
	_ring = max(1, ring)
	epoch = 0
	tick = 0
	_events.clear()
	_next_event = 1
	_command_seq = 0
	reset_scenario("cold_start_v1", 12345)

func reset_scenario(next_scenario: String, next_seed: int) -> Dictionary:
	if next_scenario != "cold_start_v1" and next_scenario != "event_flood_v1":
		return _fail("INVALID_REQUEST", "Scenario is not registered.")
	if next_seed < 0 or next_seed > 4294967295:
		return _fail("INVALID_REQUEST", "Seed is outside uint32.")
	scenario_id = next_scenario
	seed_value = next_seed
	marker = _lcg(next_seed)
	epoch += 1
	tick = 0
	aux_on = false
	main_on = false
	mobility_on = false
	restraint_engaged = true
	pos = Vector3.ZERO
	vel = Vector3.ZERO
	commanded_forward = 0.0
	commanded_strafe = 0.0
	_move_active = false
	_move = {}
	_queue.clear()
	_events.clear()
	_next_event = 1
	_command_seq = 0
	last_applied = 0
	paused = false
	_push_event({"type": "reset", "scenario_id": scenario_id, "seed": seed_value, "marker": marker, "intent_id": "", "command_seq": 0, "reason": "reset"})
	return {"ok": true, "epoch": epoch, "tick": tick, "marker": marker, "state": state_body(), "produced_events": [_events[_events.size() - 1]]}

func enqueue(intent_id: String, values: Dictionary, hold_ticks: int) -> Dictionary:
	var checked := _validate_intent(intent_id, values, hold_ticks)
	if not bool(checked.get("ok", false)):
		return checked
	if _queue.size() >= MAX_QUEUE:
		return _fail("QUEUE_FULL", "The intent queue is full. Pending commands were kept.")
	_command_seq += 1
	var scheduled := tick + 1
	_queue.append({
		"seq": _command_seq,
		"scheduled_tick": scheduled,
		"intent_id": intent_id,
		"values": values.duplicate(true),
		"hold_ticks": hold_ticks,
	})
	return {"ok": true, "queued": true, "command_seq": _command_seq, "scheduled_tick": scheduled, "intent_id": intent_id, "epoch": epoch, "tick": tick}

func advance(count: int) -> Dictionary:
	if count < 1 or count > MAX_TICKS:
		return _fail("INVALID_REQUEST", "Tick count must be an integer from 1 to 600.")
	if not controlled:
		return _fail("CONTROLLED_REQUIRED", "Real-time sessions reject advance.")
	if paused:
		return _fail("PAUSED", "Controlled scenario is paused.")
	var before := _next_event
	var start_tick := tick
	for _step in count:
		tick += 1
		_expire_move()
		_apply_due()
		_integrate()
	return {
		"ok": true,
		"committed_tick": tick,
		"tick_delta": tick - start_tick,
		"epoch": epoch,
		"produced_events": _events_since(before),
		"state": state_body(),
	}

func clear_inputs(_new_lease := false) -> Dictionary:
	var before := _next_event
	for item in _queue:
		_push_event({"type": "input_expired", "intent_id": str(item["intent_id"]), "command_seq": int(item["seq"]), "reason": "lease_cleared"})
	_queue.clear()
	if _move_active:
		_push_event({"type": "input_expired", "intent_id": "move", "command_seq": int(_move.get("seq", 0)), "reason": "lease_cleared"})
	_move_active = false
	_move = {}
	commanded_forward = 0.0
	commanded_strafe = 0.0
	vel = Vector3.ZERO
	paused = true
	return {"ok": true, "paused": true, "produced_events": _events_since(before), "state": state_body()}

func resume() -> Dictionary:
	paused = false
	return {"ok": true, "paused": false, "state": state_body()}

func snapshot(after_event: int, event_limit: int) -> Dictionary:
	var body := state_body()
	var page := _page(after_event, event_limit)
	body["events"] = page["events"]
	body["event_gap"] = page["gap"]
	body["oldest_retained_seq"] = page["oldest_retained_seq"]
	body["next_event_seq"] = _next_event
	body["event_page_truncated"] = page["truncated"]
	return body

func state_body() -> Dictionary:
	var held = null
	if _move_active:
		var remaining := int(_move["start"]) + int(_move["hold"]) - tick
		held = {
			"forward": float(_move["forward"]),
			"strafe": float(_move["strafe"]),
			"remaining_ticks": remaining,
			"command_seq": int(_move["seq"]),
		}
	return {
		"epoch": epoch,
		"tick": tick,
		"paused": paused,
		"controlled": controlled,
		"sections": {
			"systems": {
				"phase": _phase(),
				"aux_power": "on" if aux_on else "off",
				"main_power": "on" if main_on else "off",
				"mobility": "enabled" if mobility_on else "disabled",
				"restraint": "engaged" if restraint_engaged else "released",
			},
			"motion": {
				"commanded": {"forward": commanded_forward, "strafe": commanded_strafe},
				"position_m": {"x": pos.x, "y": pos.y, "z": pos.z},
				"velocity_mps": {"x": vel.x, "y": vel.y, "z": vel.z},
				"held_move": held,
			},
			"scenario": {
				"scenario_id": scenario_id,
				"seed": seed_value,
				"marker": marker,
				"epoch": epoch,
				"tick": tick,
				"simulation_seconds": float(tick) * DT,
				"dt_seconds": DT,
			},
			"diagnostics": {
				"last_applied_command_sequence": last_applied,
				"pending_commands": _queue.size(),
				"bridge_protocol": 1,
			},
			"capabilities": {
				"controlled": controlled,
				"advance": "accepted" if controlled else "rejected",
				"physics": "explicit_kinematic_dt",
				"dt_seconds": DT,
				"speed_mps": SPEED,
				"coordinate_convention": "godot_y_up_forward_minus_z_strafe_plus_x",
				"physics_body": null,
				"event_ring": _ring,
			},
		},
	}

func _validate_intent(intent_id: String, values: Dictionary, hold_ticks: int) -> Dictionary:
	if typeof(values) != TYPE_DICTIONARY:
		return _fail("INVALID_INTENT", "Intent values must be an object.")
	if intent_id == "move":
		if hold_ticks < 1 or hold_ticks > MAX_TICKS:
			return _fail("INVALID_INTENT", "Movement requires hold_ticks from 1 to 600.")
		if values.size() != 2 or not values.has("forward") or not values.has("strafe"):
			return _fail("INVALID_INTENT", "Movement values are forward and strafe.")
		if not _unit(values["forward"]) or not _unit(values["strafe"]):
			return _fail("INVALID_INTENT", "Movement values must be numbers from -1 to 1.")
		return {"ok": true}
	if hold_ticks != 0:
		return _fail("INVALID_INTENT", "Latched switches do not accept hold_ticks.")
	var key := "engaged" if intent_id == "restraint" else "enabled"
	if intent_id != "aux_power" and intent_id != "main_power" and intent_id != "mobility" and intent_id != "restraint":
		return _fail("INVALID_INTENT", "Intent is not allowlisted.")
	if values.size() != 1 or not values.has(key) or typeof(values[key]) != TYPE_BOOL:
		return _fail("INVALID_INTENT", "Switch value is missing or not a boolean.")
	return {"ok": true}

func _unit(value) -> bool:
	if typeof(value) != TYPE_FLOAT and typeof(value) != TYPE_INT:
		return false
	var number := float(value)
	return is_finite(number) and number >= -1.0 and number <= 1.0

func _apply_due() -> void:
	var keep: Array = []
	for item in _queue:
		if int(item["scheduled_tick"]) == tick:
			_apply_item(item)
		else:
			keep.append(item)
	_queue = keep

func _apply_item(item: Dictionary) -> void:
	var intent_id := str(item["intent_id"])
	var values: Dictionary = item["values"]
	var seq := int(item["seq"])
	last_applied = seq
	if intent_id == "move":
		var reason := _move_block_reason()
		if reason != "":
			_push_event({"type": "command_rejected", "intent_id": intent_id, "command_seq": seq, "reason": reason})
			return
		_move = {
			"start": tick,
			"hold": int(item["hold_ticks"]),
			"forward": float(values["forward"]),
			"strafe": float(values["strafe"]),
			"seq": seq,
		}
		_move_active = true
		_push_event({"type": "command_applied", "intent_id": intent_id, "command_seq": seq, "reason": "accepted"})
		return
	if intent_id == "aux_power":
		aux_on = bool(values["enabled"])
	elif intent_id == "main_power":
		main_on = bool(values["enabled"])
	elif intent_id == "mobility":
		mobility_on = bool(values["enabled"])
	elif intent_id == "restraint":
		restraint_engaged = bool(values["engaged"])
	_push_event({"type": "command_applied", "intent_id": intent_id, "command_seq": seq, "reason": "latched"})

func _expire_move() -> void:
	if not _move_active:
		return
	if tick >= int(_move["start"]) + int(_move["hold"]):
		_push_event({"type": "input_expired", "intent_id": "move", "command_seq": int(_move["seq"]), "reason": "hold_elapsed"})
		_move_active = false
		_move = {}
		commanded_forward = 0.0
		commanded_strafe = 0.0
		vel = Vector3.ZERO

func _integrate() -> void:
	if _move_active:
		var blocked := _move_block_reason()
		if blocked != "":
			# An active hold is cancelled, not merely masked, when power, mobility, or restraint changes.
			_push_event({"type": "input_cancelled", "intent_id": "move", "command_seq": int(_move.get("seq", 0)), "reason": blocked})
			_move_active = false
			_move = {}
			commanded_forward = 0.0
			commanded_strafe = 0.0
			vel = Vector3.ZERO
		else:
			commanded_forward = float(_move["forward"])
			commanded_strafe = float(_move["strafe"])
			vel = Vector3(commanded_strafe * SPEED, 0.0, -commanded_forward * SPEED)
	else:
		commanded_forward = 0.0
		commanded_strafe = 0.0
		vel = Vector3.ZERO
	pos += vel * DT
	if scenario_id == "event_flood_v1":
		_push_event({"type": "flood", "intent_id": "", "command_seq": 0, "reason": "ring"})

func _move_block_reason() -> String:
	if not aux_on:
		return "auxiliary_power_off"
	if not main_on:
		return "main_power_off"
	if not mobility_on:
		return "mobility_disabled"
	if restraint_engaged:
		return "restraint_engaged"
	return ""

func _phase() -> String:
	if not aux_on:
		return "cold"
	if not main_on:
		return "aux_ready"
	if not mobility_on:
		return "powered"
	if restraint_engaged:
		return "mobile"
	return "free"

func _push_event(event: Dictionary) -> void:
	event["seq"] = _next_event
	_next_event += 1
	event["tick"] = tick
	event["epoch"] = epoch
	_events.append(event)
	while _events.size() > _ring:
		_events.pop_front()

func _events_since(before: int) -> Array:
	var out: Array = []
	for event in _events:
		if int(event["seq"]) >= before:
			out.append(event)
	return out

func _page(after_event: int, event_limit: int) -> Dictionary:
	var limit: int = max(1, min(event_limit, 1000))
	var oldest: int = _next_event
	if _events.size() > 0:
		oldest = int(_events[0]["seq"])
	var gap: bool = after_event + 1 < oldest
	var out: Array = []
	for event in _events:
		if int(event["seq"]) > after_event:
			out.append(event)
			if out.size() >= limit:
				break
	var truncated := false
	if out.size() >= limit and out.size() > 0 and _events.size() > 0:
		var last_out: int = int(out[out.size() - 1]["seq"])
		var last_all: int = int(_events[_events.size() - 1]["seq"])
		truncated = last_all > last_out
	return {"events": out, "gap": gap, "oldest_retained_seq": oldest, "truncated": truncated}

func _lcg(seed: int) -> int:
	# Same 32-bit LCG step as tools/godot-mcp/src/oracle.ts fixtureMarker.
	var mixed := seed & 0xFFFFFFFF
	mixed = (1664525 * mixed + 1013904223) & 0xFFFFFFFF
	return mixed

func _fail(code: String, message: String) -> Dictionary:
	return {"ok": false, "error": {"code": code, "message": message, "retryable": false}}

# PARSE_ANCHOR
