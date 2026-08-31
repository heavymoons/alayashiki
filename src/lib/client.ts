'use client'

import { generateClient } from 'aws-amplify/data'

import type { Schema } from '../../amplify/data/resource'

import './amplify'

/**
 * Every operation on this client is a custom query or mutation. No generated
 * operation exists to call: the API is one authenticated surface, and each
 * request resolves a `Member` before it answers.
 */
export const client = generateClient<Schema>()

export type Viewer = NonNullable<Schema['getViewer']['returnType']>

export const fetchViewer = async (): Promise<Viewer | null> => {
  const { data, errors } = await client.queries.getViewer()
  // AppSync reports failures in `errors` rather than throwing.
  if (errors?.length) {
    console.error('getViewer failed', errors)
    throw new Error(errors[0]?.message ?? 'getViewer failed')
  }
  return data ?? null
}
