extends SceneTree

const PATHS := [
	"res://scenes/fixture.tscn",
	"res://scripts/fixture_main.gd",
	"res://scripts/fixture_sim.gd",
	"res://addons/agent_bridge/agent_bridge.gd",
]

func _initialize() -> void:
	var failed := false
	for resource_path in PATHS:
		var loaded = load(resource_path)
		if loaded == null:
			printerr("RESOURCE_LOAD_FAIL %s" % resource_path)
			failed = true
		else:
			print("RESOURCE_LOAD_OK %s" % resource_path)
	print("CHECK_RESOURCES_DONE")
	quit(1 if failed else 0)
