/** Diagnostic shape of Instant Wireframe (spec 2.3) plus our own kind "unsupported". */
export type DiagnosticKind =
  | "warning"
  | "overlap"
  | "outside"
  | "text-overflow"
  | "hidden"
  | "unsupported";

export interface Diagnostic {
  kind: DiagnosticKind;
  severity: string;
  message: string;
  file: string;
  /** 1-based line */
  line: number;
  /** 1-based chars, 0 = none */
  column: number;
  /** 1-based chars, 0 = none */
  end_column: number;
  source_line: string;
  label: string;
  help: string;
}

export interface CheckResult {
  diagnostics: Diagnostic[];
  /** rustc-style text without colour */
  formatted: string;
}

export interface SvgResult {
  svg: string;
  width: number;
  height: number;
  diagnostics: Diagnostic[];
}
