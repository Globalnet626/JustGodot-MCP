export interface XrProbeObservation {
  code: number | null;
  timedOut: boolean;
  truncated: boolean;
  text: string;
  mobileSupported: boolean;
}

export function classifyXrProbe(input: XrProbeObservation) {
  const marker = (name: string) => input.text.split(/\r?\n/).some((line) => line.trim() === name);
  const initialized = marker("XR_INTERFACE_INITIALIZED");
  const ready = initialized && marker("XR_SESSION_READY");
  const focused = ready && marker("XR_SESSION_FOCUSED");
  const renderer = input.text.match(/^XR_RENDERER\s+([^\r\n]+)$/m)?.[1]?.trim() ?? null;
  const base = { interface_initialized: initialized, session_ready: ready, session_focused: focused, renderer };
  const failure = (status: string, errorCode: string, message: string) => ({ ...base, ok: false, status, error_code: errorCode, message });
  if (input.timedOut) return failure("timeout", "TIMEOUT", "The VR probe exceeded its deadline; its owned process was stopped.");
  if (input.truncated || /SCRIPT ERROR|Parse Error/.test(input.text)) {
    return failure("incomplete_or_script_error", "PROCESS_FAILED", "The VR probe produced incomplete diagnostics or a script error.");
  }
  if (input.text.includes("XR_ERROR_FORM_FACTOR_UNAVAILABLE")) {
    return failure("headset_unavailable", "HEADSET_UNAVAILABLE", "The runtime loaded but no requested headset system is currently available.");
  }
  if (input.text.includes("XR_ERROR_RUNTIME_UNAVAILABLE")) {
    return failure("runtime_unavailable", "XR_RUNTIME_UNAVAILABLE", "The OpenXR loader could not load a runtime for this process.");
  }
  if (marker("XR_INIT_FAILED")) return failure("initialization_failed", "XR_INIT_FAILED", "OpenXR did not initialize for this launch.");
  if (!input.mobileSupported || !renderer?.endsWith("/mobile")) {
    return failure("renderer_unverified", "RENDERER_UNVERIFIED", "The required Mobile renderer was not confirmed; fallback rendering is not a pass.");
  }
  if (!initialized) return failure("process_failed", "PROCESS_FAILED", "The process did not confirm OpenXR interface initialization.");
  if (!focused || input.code !== 0 || marker("XR_PROBE_NOT_READY")) {
    return failure(ready ? "session_not_focused" : "interface_only", "NOT_READY", "Interface initialization alone does not establish a focused headset session.");
  }
  return { ...base, ok: true, status: "session_focused", error_code: null, message: "A focused OpenXR session was observed. No optical image, controller feel or comfort was verified." };
}
