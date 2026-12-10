extends Node

const MAX_FRAME := 1048576
const PROTOCOL := 1
const MAX_ARTIFACTS := 8
const MAX_ARTIFACT_BYTES := 16777216

var _server := TCPServer.new()
var _peer: StreamPeerTCP = null
var _inbuf := ""
var _port := 0
var _token := ""
var _session_id := ""
var _project_id := ""
var _digest := ""
var _scene_id := ""
var _controlled := true
var _headless := true
var _debug := false
var _observe_only := false
var _allow_shutdown := true
var _ignore_stop := false
var _listen_delay_ms := 0
var _event_ring := 10000
var _listen_at_ms := 0
var _listening := false
var _instance_id := ""
var _conn_authed := false
var _scene: Node = null
var _sim = null
var _capture_id = null
var _crash_on_advance := false
var _artifacts := {}
var _artifact_meta := {}
var _artifact_bytes := 0
var _artifact_seq := 0

func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	_parse_args()
	# The bridge stays dormant unless a host launch passes a loopback port.
	# Editor import, check-only, and the resource checker must not open a socket.
	if _port <= 0:
		set_process(false)
		return
	if _token.is_empty() or _session_id.is_empty() or _project_id.is_empty():
		printerr("AGENT_BRIDGE CONFIG_INVALID")
		get_tree().quit(2)
		return
	_instance_id = _make_instance_id()
	_listen_at_ms = Time.get_ticks_msec() + _listen_delay_ms

func _process(_delta: float) -> void:
	if not _listening and Time.get_ticks_msec() >= _listen_at_ms:
		_start_listen()
	_poll()

func is_headless() -> bool:
	return _headless

func is_controlled() -> bool:
	return _controlled

func is_observe_only() -> bool:
	return _observe_only

func event_ring() -> int:
	return _event_ring

func bind_scene(scene: Node) -> void:
	_scene = scene
	_sim = scene.call("simulation")

func finish_capture(result, error) -> void:
	var id = _capture_id
	_capture_id = null
	if id == null:
		return
	if error != null:
		_reply(id, false, null, error)
		return
	var incoming_count := 0
	var incoming_bytes := 0
	for item in result.get("images", []):
		incoming_count += 1
		incoming_bytes += int((item["png"] as PackedByteArray).size())
	if not _can_store(incoming_count, incoming_bytes):
		_reply(id, false, null, {"code": "ARTIFACT_RETAINED", "message": "Earlier capture evidence is still transferring. Refusing to drop it.", "retryable": true})
		return
	var images: Array = []
	for item in result.get("images", []):
		var png: PackedByteArray = item["png"]
		_artifact_seq += 1
		var artifact_id := "cap_%d_%d" % [int(result.get("tick", 0)), _artifact_seq]
		if not _store_png(artifact_id, png):
			_reply(id, false, null, {"code": "ARTIFACT_RETAINED", "message": "Capture evidence could not be retained without dropping an incomplete transfer.", "retryable": true})
			return
		images.append({
			"id": artifact_id,
			"target": str(item.get("target", "")),
			"role": str(item.get("role", "")),
			"camera_or_target_id": str(item.get("camera_or_target_id", "")),
			"headset_eye": false,
			"width": int(item.get("width", 0)),
			"height": int(item.get("height", 0)),
			"byte_length": png.size(),
			"sha256": _sha256(png),
		})
	_reply(id, true, {
		"images": images,
		"tick": result.get("tick", null),
		"epoch": result.get("epoch", null),
		"renderer": str(result.get("renderer", "")),
	}, null)

func _parse_args() -> void:
	for arg in OS.get_cmdline_user_args():
		var text := str(arg)
		if text.begins_with("--mcp-port="):
			_port = int(text.trim_prefix("--mcp-port="))
		elif text.begins_with("--mcp-token="):
			_token = text.trim_prefix("--mcp-token=")
		elif text.begins_with("--mcp-session="):
			_session_id = text.trim_prefix("--mcp-session=")
		elif text.begins_with("--mcp-project="):
			_project_id = text.trim_prefix("--mcp-project=")
		elif text.begins_with("--mcp-digest="):
			_digest = text.trim_prefix("--mcp-digest=")
		elif text.begins_with("--mcp-scene-id="):
			_scene_id = text.trim_prefix("--mcp-scene-id=")
		elif text.begins_with("--mcp-controlled="):
			_controlled = text.ends_with("1") or text.ends_with("true")
		elif text.begins_with("--mcp-headless="):
			_headless = text.ends_with("1") or text.ends_with("true")
		elif text.begins_with("--mcp-debug-faults="):
			_debug = text.ends_with("1") or text.ends_with("true")
		elif text.begins_with("--mcp-observe-only="):
			_observe_only = text.ends_with("1") or text.ends_with("true")
		elif text.begins_with("--mcp-allow-shutdown="):
			_allow_shutdown = text.ends_with("1") or text.ends_with("true")
		elif text.begins_with("--mcp-ignore-stop="):
			_ignore_stop = text.ends_with("1") or text.ends_with("true")
		elif text.begins_with("--mcp-listen-delay-ms="):
			_listen_delay_ms = int(text.trim_prefix("--mcp-listen-delay-ms="))
		elif text.begins_with("--mcp-event-ring="):
			_event_ring = int(text.trim_prefix("--mcp-event-ring="))
	if _token.is_empty():
		_token = OS.get_environment("GODOT_MCP_TOKEN")
	OS.unset_environment("GODOT_MCP_TOKEN")

func _start_listen() -> void:
	_listening = true
	var err := _server.listen(_port, "127.0.0.1")
	if err != OK:
		printerr("AGENT_BRIDGE PORT_IN_USE %d" % _port)
		get_tree().quit(4)
		return
	printerr("AGENT_BRIDGE LISTENING %d" % _port)

func _poll() -> void:
	if not _listening:
		return
	if _peer != null:
		_peer.poll()
		if _peer.get_status() != StreamPeerTCP.STATUS_CONNECTED:
			_drop_peer(true)
	if _server.is_connection_available():
		var incoming := _server.take_connection()
		if _peer != null:
			incoming.disconnect_from_host()
		else:
			_peer = incoming
			_conn_authed = false
			_inbuf = ""
	if _peer == null:
		return
	_peer.poll()
	var status := _peer.get_status()
	if status != StreamPeerTCP.STATUS_CONNECTED:
		_drop_peer(true)
		return
	var available := _peer.get_available_bytes()
	if available > 0:
		_inbuf += _peer.get_utf8_string(available)
	if _inbuf.to_utf8_buffer().size() > MAX_FRAME and not _inbuf.contains("\n"):
		_reply(null, false, null, {"code": "FRAME_TOO_LARGE", "message": "Frame exceeds 1 MiB.", "retryable": false})
		_drop_peer(true)
		return
	var guard := 0
	while _inbuf.contains("\n") and guard < 8 and _capture_id == null:
		guard += 1
		var newline := _inbuf.find("\n")
		var line := _inbuf.substr(0, newline).strip_edges()
		_inbuf = _inbuf.substr(newline + 1)
		if line.is_empty():
			continue
		if line.to_utf8_buffer().size() > MAX_FRAME:
			_reply(null, false, null, {"code": "FRAME_TOO_LARGE", "message": "Frame exceeds 1 MiB.", "retryable": false})
			_drop_peer(true)
			return
		_handle_line(line)

func _handle_line(line: String) -> void:
	var parsed = JSON.parse_string(line)
	if typeof(parsed) != TYPE_DICTIONARY:
		_reply(null, false, null, {"code": "MALFORMED_FRAME", "message": "Frame is not a JSON object.", "retryable": false})
		return
	var message: Dictionary = parsed
	if int(message.get("v", -1)) != PROTOCOL:
		_reply(message.get("id", null), false, null, {"code": "PROTOCOL_MISMATCH", "message": "Unsupported bridge protocol.", "retryable": false})
		return
	if str(message.get("session_id", "")) != _session_id:
		_reply(message.get("id", null), false, null, {"code": "SESSION_MISMATCH", "message": "Session identity does not match this process.", "retryable": false})
		return
	var method := str(message.get("method", ""))
	var params = message.get("params", {})
	if typeof(params) != TYPE_DICTIONARY:
		params = {}
	if method != "handshake" and not _conn_authed:
		_reply(message.get("id", null), false, null, {"code": "UNAUTHENTICATED", "message": "Handshake required.", "retryable": false})
		return
	var requested_instance := _text(message.get("instance_id", ""))
	if _conn_authed and requested_instance != "" and requested_instance != _instance_id:
		_reply(message.get("id", null), false, null, {"code": "INSTANCE_MISMATCH", "message": "Instance identity does not match this process.", "retryable": false})
		return
	_dispatch(message.get("id", null), method, params)

func _reject_observe(id) -> bool:
	if _observe_only:
		_reply(id, false, null, {"code": "OBSERVE_ONLY", "message": "Session is observe-only. Mutations are disabled.", "retryable": false})
		return true
	return false

func _dispatch(id, method: String, params: Dictionary) -> void:
	match method:
		"handshake":
			_handshake(id, params)
		"ping":
			_reply(id, true, _identity(), null)
		"snapshot":
			_require_sim(id, func() -> void:
				var after_event := int(params.get("after_event", 0))
				var limit := int(params.get("event_limit", 100))
				_reply(id, true, _sim.call("snapshot", after_event, limit), null)
			)
		"record_marker":
			_require_sim(id, func() -> void:
				if not _sim.has_method("record_marker"):
					_reply(id, false, null, {"code": "UNSUPPORTED_CAPABILITY", "message": "Scene does not support marker recording.", "retryable": false})
					return
				var label := _text(params.get("label", ""))
				var note := _text(params.get("note", ""))
				_from_sim(id, _sim.call("record_marker", label, note))
			)
		"reset":
			if _reject_observe(id):
				return
			_require_sim(id, func() -> void:
				if not _epoch_matches(id, params):
					return
				var sim_result: Dictionary = _sim.call("reset_scenario", str(params.get("scenario_id", "")), int(params.get("seed", -1)))
				if bool(sim_result.get("ok", false)):
					sim_result["artifacts_retained"] = _release_completed_artifacts()
				_from_sim(id, sim_result)
			)
		"enqueue_intent":
			if _reject_observe(id):
				return
			_require_sim(id, func() -> void:
				if not _epoch_matches(id, params):
					return
				var values = params.get("values", {})
				if typeof(values) != TYPE_DICTIONARY:
					values = {}
				var before_epoch := int(_sim.epoch)
				var sim_result: Dictionary = _sim.call("enqueue", str(params.get("intent_id", "")), values, int(params.get("hold_ticks", 0)))
				if bool(sim_result.get("ok", false)) and int(_sim.epoch) != before_epoch:
					sim_result["artifacts_retained"] = _release_completed_artifacts()
				_from_sim(id, sim_result)
			)
		"advance":
			if _reject_observe(id):
				return
			_require_sim(id, func() -> void:
				if not _epoch_matches(id, params):
					return
				if _crash_on_advance:
					printerr("AGENT_BRIDGE CRASH_INJECTED")
					OS.kill(OS.get_process_id())
					return
				_from_sim(id, _sim.call("advance", int(params.get("ticks", 0))))
			)
		"debug_arm_crash":
			if not _debug:
				_reply(id, false, null, {"code": "INVALID_REQUEST", "message": "Debug faults are disabled.", "retryable": false})
				return
			_crash_on_advance = true
			_reply(id, true, {"armed": true}, null)
		"clear_inputs":
			if _reject_observe(id):
				return
			_require_sim(id, func() -> void:
				_from_sim(id, _sim.call("clear_inputs", params.get("new_lease", false) == true))
			)
		"resume":
			if _reject_observe(id):
				return
			_require_sim(id, func() -> void:
				if params.has("expected_epoch") and not _epoch_matches(id, params):
					return
				_from_sim(id, _sim.call("resume"))
			)
		"replay_tracking":
			if _reject_observe(id):
				return
			_require_sim(id, func() -> void:
				if params.has("expected_epoch") and not _epoch_matches(id, params):
					return
				if not _sim.has_method("set_replay_tracking"):
					_reply(id, true, {"supported": false, "epoch": int(_sim.epoch), "tick": int(_sim.tick)}, null)
					return
				_from_sim(id, _sim.call("set_replay_tracking", params))
			)
		"capture":
			_capture(id, params)
		"pull_artifact":
			_pull(id, params)
		"shutdown":
			if _ignore_stop:
				_reply(id, true, {"ignored": true}, null)
				return
			if not _allow_shutdown:
				_reply(id, false, null, {"code": "SHUTDOWN_DISABLED", "message": "Remote shutdown is disabled for this observe-only session.", "retryable": false})
				return
			_reply(id, true, {"stopping": true}, null)
			get_tree().call_deferred("quit", 0)
		"debug_crash":
			if not _debug:
				_reply(id, false, null, {"code": "INVALID_REQUEST", "message": "Debug faults are disabled.", "retryable": false})
				return
			printerr("AGENT_BRIDGE CRASH_INJECTED")
			OS.kill(OS.get_process_id())
		_:
			_reply(id, false, null, {"code": "UNKNOWN_METHOD", "message": "Method is not allowlisted.", "retryable": false})

func _handshake(id, params: Dictionary) -> void:
	if not _token_ok(_text(params.get("token", ""))):
		_reply(id, false, null, {"code": "HANDSHAKE_REJECTED", "message": "Token rejected.", "retryable": false})
		return
	if _text(params.get("project_id", "")) != _project_id:
		_reply(id, false, null, {"code": "HANDSHAKE_REJECTED", "message": "Project identity rejected.", "retryable": false})
		return
	if int(params.get("protocol", -1)) != PROTOCOL:
		_reply(id, false, null, {"code": "HANDSHAKE_REJECTED", "message": "Protocol rejected.", "retryable": false})
		return
	var requested := _text(params.get("instance_id", ""))
	if requested != "" and requested != _instance_id:
		_reply(id, false, null, {"code": "HANDSHAKE_REJECTED", "message": "Instance identity rejected.", "retryable": false})
		return
	_conn_authed = true
	_reply(id, true, _identity(), null)

func _identity() -> Dictionary:
	var ready := _sim != null
	return {
		"protocol": PROTOCOL,
		"instance_id": _instance_id,
		"project_id": _project_id,
		"session_id": _session_id,
		"source_digest": _digest,
		"pid": OS.get_process_id(),
		"sim_ready": ready,
		"epoch": int(_sim.epoch) if ready else null,
		"tick": int(_sim.tick) if ready else null,
		"renderer": _scene.call("renderer_name") if _scene != null else "unavailable",
		"controlled": _controlled,
		"observe_only": _observe_only,
		"scene_id": _scene_id,
		"authenticated": true,
		"paused": bool(_sim.paused) if ready else false,
		"capabilities": {
			"capture": "unsupported" if _headless else "cockpit_and_instrument_subviewport",
			"headset_eye": false,
			"observe_only": _observe_only,
			"markers": ready and _sim.has_method("record_marker"),
		},
	}

func _capture(id, params: Dictionary) -> void:
	if _scene == null:
		_reply(id, false, null, {"code": "NOT_READY", "message": "Scene is not ready.", "retryable": true})
		return
	if _headless:
		_reply(id, false, null, {"code": "UNSUPPORTED_CAPABILITY", "message": "Headless mode cannot capture images.", "retryable": false})
		return
	if not _epoch_matches(id, params):
		return
	var started: Dictionary = _scene.call("begin_capture", params)
	if not bool(started.get("ok", false)):
		_reply(id, false, null, started.get("error", {}))
		return
	_capture_id = id

func _pull(id, params: Dictionary) -> void:
	var artifact_id := _text(params.get("id", ""))
	if not _artifacts.has(artifact_id):
		_reply(id, false, null, {"code": "ARTIFACT_FORBIDDEN", "message": "Artifact is not available in this process.", "retryable": false})
		return
	var data: PackedByteArray = _artifacts[artifact_id]
	var offset := int(params.get("offset", 0))
	var length := int(params.get("length", 1))
	if offset < 0 or offset > data.size() or length < 1 or length > 262144:
		_reply(id, false, null, {"code": "INVALID_REQUEST", "message": "Artifact chunk bounds are invalid.", "retryable": false})
		return
	var count := mini(length, data.size() - offset)
	var slice := data.slice(offset, offset + count)
	_note_pull(artifact_id, offset, count)
	_reply(id, true, {
		"id": artifact_id,
		"offset": offset,
		"length": count,
		"total": data.size(),
		"sha256": _sha256(data),
		"data_b64": Marshalls.raw_to_base64(slice),
	}, null)

func _require_sim(id, action: Callable) -> void:
	if _sim == null:
		_reply(id, false, null, {"code": "NOT_READY", "message": "Simulation is not ready.", "retryable": true})
		return
	action.call()

func _epoch_matches(id, params: Dictionary) -> bool:
	if int(params.get("expected_epoch", -1)) != int(_sim.epoch):
		_reply(id, false, null, {"code": "EPOCH_MISMATCH", "message": "expected_epoch does not match the fixture epoch.", "retryable": false, "details": {"epoch": int(_sim.epoch)}})
		return false
	return true

func _from_sim(id, sim_result: Dictionary) -> void:
	if bool(sim_result.get("ok", false)):
		sim_result.erase("ok")
		_reply(id, true, sim_result, null)
	else:
		_reply(id, false, null, sim_result.get("error", {"code": "PROTOCOL_ERROR", "message": "Simulation rejected the command.", "retryable": false}))

func _reply(id, ok: bool, result, error) -> void:
	_send({
		"v": PROTOCOL,
		"id": id,
		"session_id": _session_id,
		"instance_id": _instance_id,
		"ok": ok,
		"result": result,
		"error": error,
	})

func _send(payload: Dictionary) -> void:
	if _peer == null:
		return
	var line := JSON.stringify(payload) + "\n"
	var bytes := line.to_utf8_buffer()
	if bytes.size() > MAX_FRAME:
		payload["ok"] = false
		payload["result"] = null
		payload["error"] = {"code": "FRAME_TOO_LARGE", "message": "Bridge reply exceeds 1 MiB.", "retryable": false}
		bytes = (JSON.stringify(payload) + "\n").to_utf8_buffer()
		if bytes.size() > MAX_FRAME:
			_drop_peer(true)
			return
	_peer.put_data(bytes)

func _drop_peer(clear_inputs: bool) -> void:
	var was_authed := _conn_authed
	if _peer != null:
		_peer.disconnect_from_host()
		_peer = null
	_inbuf = ""
	_conn_authed = false
	_capture_id = null
	_release_completed_artifacts()
	if clear_inputs and not _observe_only and was_authed and _sim != null:
		_sim.call("clear_inputs")

func _token_ok(got: String) -> bool:
	if got.length() != _token.length() or got.is_empty():
		return false
	var diff := 0
	for i in got.length():
		diff |= got.unicode_at(i) ^ _token.unicode_at(i)
	return diff == 0

func _text(value) -> String:
	if value == null:
		return ""
	var text := str(value)
	if text == "<null>":
		return ""
	return text

func _sha256(data: PackedByteArray) -> String:
	var ctx := HashingContext.new()
	ctx.start(HashingContext.HASH_SHA256)
	ctx.update(data)
	return ctx.finish().hex_encode()

func _can_store(count: int, bytes: int) -> bool:
	var slots := MAX_ARTIFACTS - _artifacts.size()
	var room := MAX_ARTIFACT_BYTES - _artifact_bytes
	for id in _artifact_meta.keys():
		var meta: Dictionary = _artifact_meta[id]
		if bool(meta.get("complete", false)):
			slots += 1
			room += int(meta.get("size", 0))
	return count <= slots and bytes <= room

func _store_png(artifact_id: String, png: PackedByteArray) -> bool:
	while _artifacts.size() >= MAX_ARTIFACTS or _artifact_bytes + png.size() > MAX_ARTIFACT_BYTES:
		if not _evict_one_completed():
			return false
	_artifacts[artifact_id] = png
	_artifact_meta[artifact_id] = {"size": png.size(), "pulled": 0, "complete": false}
	_artifact_bytes += png.size()
	return true

func _evict_one_completed() -> bool:
	for id in _artifacts.keys():
		var meta: Dictionary = _artifact_meta.get(id, {})
		if bool(meta.get("complete", false)):
			_artifact_bytes -= int(meta.get("size", 0))
			_artifacts.erase(id)
			_artifact_meta.erase(id)
			return true
	return false

func _note_pull(artifact_id: String, offset: int, count: int) -> void:
	if not _artifact_meta.has(artifact_id):
		return
	var meta: Dictionary = _artifact_meta[artifact_id]
	var pulled := int(meta.get("pulled", 0))
	if offset <= pulled:
		pulled = maxi(pulled, offset + count)
	meta["pulled"] = pulled
	if pulled >= int(meta.get("size", 0)):
		meta["complete"] = true
	_artifact_meta[artifact_id] = meta

func _release_completed_artifacts() -> Array:
	var retained: Array = []
	var drop: Array = []
	for id in _artifacts.keys():
		var meta: Dictionary = _artifact_meta.get(id, {})
		if bool(meta.get("complete", false)):
			drop.append(id)
		else:
			retained.append(str(id))
	for id in drop:
		var meta: Dictionary = _artifact_meta[id]
		_artifact_bytes -= int(meta.get("size", 0))
		_artifacts.erase(id)
		_artifact_meta.erase(id)
	return retained

func _make_instance_id() -> String:
	var rng := RandomNumberGenerator.new()
	rng.randomize()
	var text := ""
	for _i in 4:
		text += "%08x" % (rng.randi() & 0x7FFFFFFF)
	return text
