export interface Diagnostic {
  severity: "error" | "warning" | "info";
  phase: string;
  code: string;
  message: string;
  file: string | null;
  line: number | null;
  column: number | null;
  raw_log_artifact_id?: string;
}

const ANSI = /\u001b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

export function parseGodotOutput(raw: string, phase: string): Diagnostic[] {
  const text = stripAnsi(raw);
  const lines = text.split(/\r?\n/);
  const diagnostics: Diagnostic[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.includes(".NET Sdk not found")) {
      diagnostics.push({
        severity: "warning",
        phase,
        code: "DOTNET_SDK_ABSENT",
        message:
          "The mono editor reported that .NET SDK 10.0.8 is not installed. GDScript validation continues when the project contains no C# sources.",
        file: null,
        line: null,
        column: null,
      });
      continue;
    }
    const parse = line.match(/Parse Error:\s*(.*)$/);
    if (parse || line.includes("SCRIPT ERROR:")) {
      const window = lines.slice(i, i + 5).join("\n");
      const loc = window.match(/\((res:\/\/[^()]+?):(\d+)\)/);
      diagnostics.push({
        severity: "error",
        phase,
        code: "PARSE_ERROR",
        message: (parse?.[1] ?? line).trim(),
        file: loc?.[1] ?? null,
        line: loc?.[2] ? Number(loc[2]) : null,
        column: null,
      });
      continue;
    }
    const loadFail = line.match(/Failed to load script "([^"]+)" with error "([^"]+)"/);
    if (loadFail) {
      diagnostics.push({
        severity: "error",
        phase,
        code: "SCRIPT_LOAD_FAILED",
        message: loadFail[2] ?? "script load failed",
        file: loadFail[1] ?? null,
        line: null,
        column: null,
      });
      continue;
    }
    const resourceFail = line.match(/RESOURCE_LOAD_FAIL\s+(\S+)/);
    if (resourceFail) {
      diagnostics.push({
        severity: "error",
        phase,
        code: "RESOURCE_LOAD_FAIL",
        message: `Failed to load ${resourceFail[1]}`,
        file: resourceFail[1] ?? null,
        line: null,
        column: null,
      });
      continue;
    }
    if (/^\s*(ERROR:|SCRIPT ERROR:)/.test(line)) {
      diagnostics.push({
        severity: "error",
        phase,
        code: "ENGINE_ERROR",
        message: line.trim(),
        file: null,
        line: null,
        column: null,
      });
    }
  }
  return diagnostics;
}

export function hasBlockingDiagnostic(diagnostics: Diagnostic[]): boolean {
  return diagnostics.some((item) => item.severity === "error");
}

export function resourceCheckError(input: {
  timedOut: boolean;
  truncated: boolean;
  code: number | null;
  text: string;
}): { code: string; message: string } | null {
  if (input.timedOut) return { code: "TIMEOUT", message: "Resource check timed out." };
  if (input.truncated) return { code: "TRUNCATED", message: "Resource check output was truncated." };
  const complete = input.code === 0
    && input.text.includes("CHECK_RESOURCES_DONE")
    && input.text.includes("RESOURCE_LOAD_OK")
    && !input.text.includes("RESOURCE_LOAD_FAIL");
  if (!complete) {
    return { code: "RESOURCE_CHECK_INCOMPLETE", message: "The resource checker did not report a complete successful load." };
  }
  return null;
}
