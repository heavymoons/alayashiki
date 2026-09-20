import { describe, expect, it } from 'vitest'

import { addressedTag, finishedByTag, participantTag } from '../../shared/keys'
import { holdersOf } from '../../shared/decisions'
import { ACTOR_TAG_PREFIXES, actorTagPrefix, rewriteActorTags } from './actors'

describe('which tags carry an actor', () => {
  it('is exactly the three namespaces the key builders make out of a member id', () => {
    expect([...ACTOR_TAG_PREFIXES]).toEqual(['userId:', 'user:', 'finishedBy:'])
    expect(ACTOR_TAG_PREFIXES).toEqual([participantTag(''), addressedTag(''), finishedByTag('')])
  })

  it('tells `userId:` from `user:`, which one is not a prefix of', () => {
    expect(actorTagPrefix(participantTag('m1'))).toBe('userId:')
    expect(actorTagPrefix(addressedTag('m1'))).toBe('user:')
    expect(actorTagPrefix(finishedByTag('m1'))).toBe('finishedBy:')
  })

  it('leaves everything a person typed alone', () => {
    for (const tag of ['topic:export', 'repo:heavymoons/alayashiki', 'type:research', 'username:m1']) {
      expect(actorTagPrefix(tag)).toBeUndefined()
    }
  })
})

describe('naming every actor in an object’s tags as the owner', () => {
  it('rewrites the value and keeps the namespace', () => {
    expect(rewriteActorTags([participantTag('them'), 'topic:export'], 'me')).toEqual([
      participantTag('me'),
      'topic:export',
    ])
  })

  it('keeps the order the archive had', () => {
    expect(rewriteActorTags(['topic:a', participantTag('them'), 'topic:b'], 'me')).toEqual([
      'topic:a',
      participantTag('me'),
      'topic:b',
    ])
  })

  it('collapses two members of the old workspace into one tag', () => {
    // Two `ObjectTag` rows with one key, and a transaction naming one item
    // twice, is what this is here to stop.
    expect(rewriteActorTags([addressedTag('alice'), addressedTag('bob'), 'topic:a'], 'me')).toEqual([
      addressedTag('me'),
      'topic:a',
    ])
  })

  it('leaves a tag that is already the owner’s exactly as it is', () => {
    const tags = [participantTag('me'), addressedTag('me'), finishedByTag('me')]
    expect(rewriteActorTags(tags, 'me')).toEqual(tags)
  })

  it('makes the holder of a task the reader, which is what the rewrite is for', () => {
    expect(holdersOf(rewriteActorTags([addressedTag('them')], 'me'))).toEqual(['me'])
  })

  it('answers with an empty list for an object with no tags at all', () => {
    expect(rewriteActorTags([], 'me')).toEqual([])
  })
})
