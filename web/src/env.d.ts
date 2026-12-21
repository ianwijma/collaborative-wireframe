/// <reference types="vite/client" />

declare module "@ianwijma/instant-wireframe/loader" {
  export interface RenderSvgResult {
    svg: string;
    width: number;
    height: number;
    warnings: unknown[];
    diagnostics?: unknown[];
  }
  export function init(opts?: { base?: string }): Promise<unknown>;
  export function renderSvg(src: string, opts?: { style?: string; seed?: number }): RenderSvgResult;
}
