import { createServerRunner } from '@aws-amplify/adapter-nextjs'
import { getCurrentUser } from 'aws-amplify/auth/server'
import { NextRequest, NextResponse } from 'next/server'
import { expect, it } from 'vitest'

it('reports a request without tokens as unauthenticated in the real Amplify adapter', async () => {
  const { runWithAmplifyServerContext } = createServerRunner({
    config: { Auth: { Cognito: { userPoolId: 'ap-northeast-1_example', userPoolClientId: 'example' } } },
  })

  const result = runWithAmplifyServerContext({
    nextServerContext: { request: new NextRequest('https://wiki.example.com/pages'), response: NextResponse.next() },
    operation: (context) => getCurrentUser(context),
  })

  await expect(result).rejects.toBeInstanceOf(Error)
  await expect(result).rejects.toMatchObject({ name: 'UserUnAuthenticatedException' })
})
