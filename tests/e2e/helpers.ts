import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, type BrowserContext, type Page } from "@playwright/test";

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

export type Json = Record<string, any>;
export type Call = (name: string, args?: Json) => Promise<Json>;

/**
 * Spawn `cw mcp` (no browser opened) and connect a real MCP client over stdio.
 * The process gets its own temp `CW_HOME` (never `~/.cw`); pass `home` to start a second process on the same data.
 */
export async function connect(opts: { home?: string; env?: Record<string, string> } = {}): Promise<{ client: Client; call: Call; home: string }> {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "cw-e2e-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "mcp"],
    env: { ...getDefaultEnvironment(), CW_NO_OPEN: "1", CW_HOME: home, ...opts.env },
    stderr: "inherit",
  });
  const client = new Client({ name: "cw-e2e", version: "0.0.0" });
  await client.connect(transport);
  const call: Call = async (name, args = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    expect(res.isError ?? false, res.content[0]?.text).toBe(false);
    return JSON.parse(res.content[0]!.text) as Json;
  };
  return { client, call, home };
}

/** Like `call`, but returns the raw error text instead of failing on `isError`. */
export async function callRaw(client: Client, name: string, args: Json = {}): Promise<{ isError: boolean; text: string }> {
  const res = (await client.callTool({ name, arguments: args })) as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  return { isError: res.isError ?? false, text: res.content[0]?.text ?? "" };
}

/** Fill the first-open name prompt (D68) and press Start. */
export async function fillPrompt(page: Page, name: string): Promise<void> {
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("Name").fill(name);
  await dialog.getByRole("button", { name: "Start" }).click();
  await expect(dialog).toBeHidden();
}

/** Open the canvas link in a page of its own context and answer the name prompt. */
export async function openAs(context: BrowserContext, url: string, name: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  await fillPrompt(page, name);
  return page;
}

export const art = (page: Page) => page.locator(".art svg");
export const chip = (page: Page) => page.locator(".chip:not(.claude)");
