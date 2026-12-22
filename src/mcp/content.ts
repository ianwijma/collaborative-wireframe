/** A tool result made of several content blocks (text and images); `wrap` in server.ts passes it through as is. */
export type ContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export class McpContent {
  constructor(public readonly content: ContentBlock[]) {}
}

export function imageBlock(data: Uint8Array, mimeType = "image/png"): ContentBlock {
  return { type: "image", data: Buffer.from(data).toString("base64"), mimeType };
}
