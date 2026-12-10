extends Node3D

const VIEW_SIZE := Vector2i(320, 180)
const INSTRUMENT_SIZE := Vector2i(160, 90)

var sim = null
var instrument: SubViewport
var headless := false
var _capture_pending := false
var _capture_wait := 0
var _capture_targets: Array = []

func _ready() -> void:
	var bridge := get_node("/root/AgentBridge")
	sim = preload("res://scripts/fixture_sim.gd").new()
	headless = bool(bridge.call("is_headless"))
	sim.call("boot", bool(bridge.call("is_controlled")), int(bridge.call("event_ring")))
	_build_visuals()
	if not headless:
		RenderingServer.frame_post_draw.connect(_on_frame_post_draw)
		get_window().title = "Godot MCP fixture"
		get_window().size = VIEW_SIZE
		get_window().position = Vector2i(60, 60)
	bridge.call("bind_scene", self)

func simulation():
	return sim

func renderer_name() -> String:
	var display := str(DisplayServer.get_name())
	var method := str(ProjectSettings.get_setting("rendering/renderer/rendering_method"))
	return "%s/%s" % [display, method]

func begin_capture(params: Dictionary) -> Dictionary:
	if headless:
		return _fail("UNSUPPORTED_CAPABILITY", "Headless mode cannot capture images.")
	if _capture_pending:
		return _fail("BUSY", "A capture is already running.")
	if params.has("expected_tick") and params["expected_tick"] != null:
		if int(params["expected_tick"]) != int(sim.tick):
			return _fail("TICK_MISMATCH", "Fixture tick does not match expected_tick.")
	var targets = params.get("targets", [])
	if typeof(targets) != TYPE_ARRAY or targets.is_empty():
		return _fail("INVALID_REQUEST", "No capture targets were requested.")
	for target in targets:
		if _canonical_target(str(target)) == "":
			return _fail("INVALID_REQUEST", "Capture target is not registered.")
	_capture_targets = targets.map(func(target): return _canonical_target(str(target)))
	_capture_wait = 2
	_capture_pending = true
	instrument.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	return {"ok": true, "pending": true}

func _on_frame_post_draw() -> void:
	if not _capture_pending:
		return
	_capture_wait -= 1
	if _capture_wait > 0:
		return
	_capture_pending = false
	var images: Array = []
	var failure: Dictionary = {}
	for target in _capture_targets:
		var encoded := _encode_target(str(target))
		if not bool(encoded.get("ok", false)):
			failure = encoded
			break
		images.append(encoded)
	instrument.render_target_update_mode = SubViewport.UPDATE_DISABLED
	var bridge := get_node("/root/AgentBridge")
	if not failure.is_empty():
		bridge.call("finish_capture", null, failure.get("error", {}))
	else:
		bridge.call("finish_capture", {
			"images": images,
			"tick": sim.tick,
			"epoch": sim.epoch,
			"renderer": renderer_name(),
		}, null)

func _encode_target(target: String) -> Dictionary:
	var canonical := _canonical_target(str(target))
	var viewport: Viewport = get_viewport() if canonical == "primary" else instrument
	var role := "primary_view" if canonical == "primary" else "instrument_view"
	var camera_id := "PrimaryCamera" if canonical == "primary" else "InstrumentView"
	var texture := viewport.get_texture()
	if texture == null:
		return _fail("CAPTURE_FAILED", "Viewport texture is unavailable.")
	var image := texture.get_image()
	if image == null or image.is_empty():
		return _fail("CAPTURE_FAILED", "Viewport image is empty.")
	var png := image.save_png_to_buffer()
	if png.is_empty():
		return _fail("CAPTURE_FAILED", "PNG encoding returned no bytes.")
	return {
		"ok": true,
		"target": target,
		"role": role,
		"camera_or_target_id": camera_id,
		"headset_eye": false,
		"width": image.get_width(),
		"height": image.get_height(),
		"png": png,
	}

func _build_visuals() -> void:
	var camera := Camera3D.new()
	camera.name = "CockpitCamera"
	camera.position = Vector3(0, 1.2, 2.4)
	camera.current = true
	add_child(camera)
	var marker := MeshInstance3D.new()
	var box := BoxMesh.new()
	var material := StandardMaterial3D.new()
	material.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	material.albedo_color = Color(0.95, 0.15, 0.55)
	box.material = material
	marker.mesh = box
	marker.position = Vector3(0, 1.0, 0)
	add_child(marker)
	var layer := CanvasLayer.new()
	var backdrop := ColorRect.new()
	backdrop.color = Color(0.86, 0.08, 0.52)
	backdrop.position = Vector2.ZERO
	backdrop.size = Vector2(VIEW_SIZE)
	layer.add_child(backdrop)
	var label := Label.new()
	label.text = "COCKPIT"
	label.position = Vector2(16, 18)
	label.add_theme_font_size_override("font_size", 42)
	label.add_theme_color_override("font_color", Color(1, 1, 1))
	layer.add_child(label)
	add_child(layer)
	instrument = SubViewport.new()
	instrument.name = "InstrumentPrimary"
	instrument.size = INSTRUMENT_SIZE
	instrument.transparent_bg = false
	instrument.disable_3d = true
	instrument.render_target_update_mode = SubViewport.UPDATE_DISABLED
	var panel := ColorRect.new()
	panel.color = Color(0.05, 0.78, 0.95)
	panel.position = Vector2.ZERO
	panel.size = Vector2(INSTRUMENT_SIZE)
	instrument.add_child(panel)
	var instrument_label := Label.new()
	instrument_label.text = "INSTRUMENT"
	instrument_label.position = Vector2(8, 30)
	instrument_label.add_theme_font_size_override("font_size", 20)
	instrument.add_child(instrument_label)
	add_child(instrument)

func _fail(code: String, message: String) -> Dictionary:
	return {"ok": false, "error": {"code": code, "message": message, "retryable": code == "CAPTURE_FAILED" or code == "BUSY"}}

## Accepts the current target names and the pre-0.1.1 aliases.
func _canonical_target(target: String) -> String:
	match target:
		"primary", "cockpit":
			return "primary"
		"instrument", "instrument_primary":
			return "instrument"
		_:
			return ""
