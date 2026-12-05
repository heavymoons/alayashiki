import { defineData } from '@aws-amplify/backend'

import { apiKeys } from '../functions/api-keys/resource'
import { bookmarks } from '../functions/bookmarks/resource'
import { bootstrap } from '../functions/bootstrap/resource'
import { members } from '../functions/members/resource'
import { mcp } from '../functions/mcp/resource'
import { objects } from '../functions/objects/resource'
import { preferences } from '../functions/preferences/resource'
import { viewer } from '../functions/viewer/resource'
import { webhooks } from '../functions/webhooks/resource'
import { workspace } from '../functions/workspace/resource'
import { buildSchema } from './schema'

export type { Schema } from './schema'

const schema = buildSchema({ apiKeys, bookmarks, bootstrap, members, mcp, objects, preferences, viewer, webhooks, workspace })

export const data = defineData({
  schema,
  authorizationModes: {
    // No public surface: every page is behind login, and no API key mode exists
    // to widen it. Declarative rules compose with OR, so an added public rule
    // could only ever grant more.
    defaultAuthorizationMode: 'userPool',
  },
})
