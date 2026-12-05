import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * Sends one webhook event to every enabled destination (#323).
 *
 * Invoked asynchronously by the objects function, after a page or file
 * transition has committed, and by nothing else: it has no URL, no schedule
 * and no place in the data API. Its grants are a `Query` of the destinations
 * table and nothing more (`backend.ts`).
 *
 * The timeout covers the worst case the bounds in `shared/webhooks.ts`
 * allow — ten destinations, three at a time, each given three attempts of five
 * seconds with waits between them — with room to spare.
 */
export const webhookDelivery = defineFunction({
  name: 'webhook-delivery',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 120,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
