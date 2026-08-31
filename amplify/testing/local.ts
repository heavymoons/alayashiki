/**
 * Talking to DynamoDB Local.
 *
 * The handlers build their own clients at import time, so the endpoint has to
 * be in the environment before they load — the AWS SDK reads
 * `AWS_ENDPOINT_URL_DYNAMODB` on its own, which is what lets these tests run
 * the real handler code rather than a copy of it.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'

export const LOCAL_ENDPOINT = process.env.DDB_LOCAL_ENDPOINT ?? 'http://localhost:8123'

export const localClient = (): DynamoDBClient =>
  new DynamoDBClient({
    endpoint: LOCAL_ENDPOINT,
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  })

/** Whether the container is up. Without it the suite skips rather than fails. */
export const localAvailable = async (): Promise<boolean> => {
  try {
    const response = await fetch(LOCAL_ENDPOINT, { method: 'GET' })
    return response.status < 500
  } catch {
    return false
  }
}

/** Puts the endpoint and table names where the handlers will find them. */
export const useLocalEnvironment = (environment: Record<string, string>): void => {
  process.env.AWS_ENDPOINT_URL_DYNAMODB = LOCAL_ENDPOINT
  process.env.AWS_REGION = 'ap-northeast-1'
  process.env.AWS_ACCESS_KEY_ID = 'local'
  process.env.AWS_SECRET_ACCESS_KEY = 'local'
  for (const [key, value] of Object.entries(environment)) process.env[key] = value
}
