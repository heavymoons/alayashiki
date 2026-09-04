/**
 * How a tool's return value becomes what the protocol sends back.
 *
 * Every tool here used to answer the same way — one text block holding its
 * value as JSON — which is why an agent could be handed a link to a picture and
 * never see the picture. MCP has an image block; nothing filled one.
 *
 * The shape is decided by the value rather than by the tool, so a tool that
 * sometimes has bytes and sometimes has only a link needs no second code path:
 * it returns what it has, and this reads it. The two field names below are the
 * whole agreement between them.
 */

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

/** The base64 bytes to show, and what they are. Present together or not at all. */
export const IMAGE_DATA_FIELD = 'imageBase64'
export const IMAGE_TYPE_FIELD = 'imageMediaType'

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

/**
 * The blocks one tool result becomes.
 *
 * When bytes are there they lead, and the rest of the value follows as text
 * with those two fields taken out — a megabyte of base64 repeated as JSON
 * beside the picture would be the same bytes billed twice against a response
 * that has a ceiling.
 */
export const toolContent = (value: unknown): ContentBlock[] => {
  const record = asRecord(value)
  const data = record?.[IMAGE_DATA_FIELD]
  const mimeType = record?.[IMAGE_TYPE_FIELD]
  if (!record || typeof data !== 'string' || typeof mimeType !== 'string') {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  }

  const rest = { ...record }
  delete rest[IMAGE_DATA_FIELD]
  delete rest[IMAGE_TYPE_FIELD]
  return [
    { type: 'image', data, mimeType },
    { type: 'text', text: JSON.stringify(rest, null, 2) },
  ]
}
