'use client'

import { Amplify } from 'aws-amplify'

import outputs from '../../amplify_outputs.json'

/**
 * The browser half of the configuration.
 *
 * `ssr: true` is what moves the tokens out of the tab and into cookies the
 * server can read. Nothing here holds a token any more — no `sessionStorage`,
 * no `localStorage` — so a script that runs on this origin has nothing to
 * exfiltrate. That was the one real cost of the static export, and it is gone
 * with it.
 */
Amplify.configure(outputs, { ssr: true })
