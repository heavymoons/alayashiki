/**
 * Where a body lives.
 *
 * The threshold is measured in UTF-8 bytes because that is what DynamoDB
 * charges against the item limit — not characters. Japanese runs three bytes
 * per character, which makes the difference a real trap rather than a pedantic
 * one in a product that treats Japanese as first class.
 */
import { INLINE_CONTENT_LIMIT_BYTES } from './constants'

const encoder = new TextEncoder()

export const utf8ByteLength = (value: string): number => encoder.encode(value).length

/** At the limit exactly, the body still stores inline; past it, it goes to S3. */
export const storesInline = (value: string): boolean =>
  utf8ByteLength(value) <= INLINE_CONTENT_LIMIT_BYTES
