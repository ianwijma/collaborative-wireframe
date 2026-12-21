import type { Diagnostic } from "../iw/types.js";

export const INPUT_FILE = "<input>";

export interface UnsupportedInit {
  line: number;
  /** 1-based char column of the statement start */
  column: number;
  /** 1-based, exclusive end column; 0 = none */
  endColumn: number;
  sourceLine: string;
  message: string;
  label?: string;
  help?: string;
}

/** Our own diagnostic: same fields as an IW Diagnostic, kind "unsupported", severity "error". */
export function unsupportedDiagnostic(init: UnsupportedInit): Diagnostic {
  return {
    kind: "unsupported",
    severity: "error",
    message: init.message,
    file: INPUT_FILE,
    line: init.line,
    column: init.column,
    end_column: init.endColumn,
    source_line: init.sourceLine,
    label: init.label ?? "not supported here",
    help: init.help ?? "",
  };
}

/** rustc-style block, no colour, same layout as IW's `formatted`. */
export function formatDiagnostic(d: Diagnostic): string {
  const out: string[] = [`${d.severity}: ${d.message}`];
  if (d.line > 0) {
    const gutter = " ".repeat(String(d.line).length);
    out.push(`${gutter}--> ${d.file}:${d.line}:${Math.max(d.column, 1)}`);
    out.push(`${gutter} |`);
    out.push(`${d.line} | ${d.source_line}`);
    if (d.column > 0) {
      const width = Math.max(1, (d.end_column > d.column ? d.end_column : d.column + 1) - d.column);
      const label = d.label ? ` ${d.label}` : "";
      out.push(`${gutter} | ${" ".repeat(d.column - 1)}${"^".repeat(width)}${label}`);
    }
    if (d.help) out.push(`${gutter} = help: ${d.help}`);
  }
  return out.join("\n");
}

export function formatDiagnostics(list: readonly Diagnostic[]): string {
  return list.map(formatDiagnostic).join("\n\n");
}
