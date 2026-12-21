/** Open `url` in the default browser. Skipped when CW_NO_OPEN=1. Never throws; returns whether it tried. */
export async function openBrowser(url: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (env.CW_NO_OPEN === "1") return false;
  try {
    const { default: open } = await import("open");
    const child = await open(url);
    child.on("error", (e) => process.stderr.write(`cw: could not open browser: ${String(e)}\n`));
    child.unref();
    return true;
  } catch (e) {
    process.stderr.write(`cw: could not open browser: ${String(e)}\n`);
    return false;
  }
}
