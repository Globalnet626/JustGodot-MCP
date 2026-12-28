# Changelog

All notable changes to this project are documented here.

The format follows Keep a Changelog, and this project uses semantic versioning.

## 0.1.3 (2026-12-27)

### Changed

- `@modelcontextprotocol/sdk` updated from 1.32.2 to 1.32.3.

### Security

- Transitive dependency `hono` updated from 4.13.20 to 4.13.28 (GHSA-fchq-xxfc-3c5m, low severity). The advisory covers the AWS Lambda adapters, which this stdio host never loads.

## 0.1.2 (2026-12-09)

### Fixed

- The `replay` CLI rejected `--project-id`, `--scene-id` and `--project-root` as unknown arguments, so it could not be used in a workspace with more than one project. The flags are now accepted, and a unit test covers them.

## 0.1.1 (2026-12-09)

### Changed

- Capture target `cockpit` renamed to `primary`.
- Capture target `instrument_primary` renamed to `instrument`.
- Intent `cockpit_command` renamed to `command`.
- Bridge capability `cockpit_and_instrument_subviewport` renamed to `registered_targets`.
- The `replay` CLI takes `--project-id`, `--scene-id` and `--project-root` and defaults to the only registered project and scene.
- Optional `registry.local.json` (or `GODOT_MCP_REGISTRY_FILE`) overlay for registering projects without editing tracked source.

### Deprecated

- The old names above are still accepted on input (including inside `godot_sequence` steps) and rewritten to the new names before validation. Stored recordings that contain `cockpit_command` still replay. The old names will be removed in 0.2.0.

### Removed

- Project-specific smoke and oracle modules that were not usable outside the original project.

### Fixed

- Package metadata pointed at the wrong repository URL.

## 0.1.0

- First public release.
