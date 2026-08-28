import assert from 'node:assert/strict'
import test from 'node:test'
import {
  claimTelegramDelivery,
  consumeTelegramUpdates,
  listTelegramChats,
  releaseTelegramDelivery,
  rememberTelegramChat,
  resetTelegramMemoryForTests
} from '../src/telegram.ts'

const update = {
  update_id: 451,
  message: {
    date: Math.floor(Date.now() / 1000),
    text: '/start',
    chat: { id: 77, first_name: 'New', last_name: 'User' }
  }
}

test.beforeEach(() => resetTelegramMemoryForTests())

test('consumes and claims a Telegram update only once', async () => {
  const requestBodies: any[] = []
  const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null
    requestBodies.push(body)
    const isAck = body && body.offset === 452
    return new Response(JSON.stringify({ ok: true, result: isAck ? [] : [update] }), {
      headers: { 'content-type': 'application/json' }
    })
  }

  const first = await consumeTelegramUpdates('test-token', undefined, fetcher as typeof fetch)
  const repeated = await consumeTelegramUpdates('test-token', undefined, fetcher as typeof fetch)

  assert.equal(first.length, 1)
  assert.equal(repeated.length, 0)
  assert.equal(requestBodies.filter(body => body?.offset === 452).length, 2)
})

test('deduplicates each bulletin per recipient and allows retry after failure', async () => {
  assert.equal(await claimTelegramDelivery(undefined, 'daily|2026-08-28', 77), true)
  assert.equal(await claimTelegramDelivery(undefined, 'daily|2026-08-28', 77), false)
  assert.equal(await claimTelegramDelivery(undefined, 'daily|2026-08-28', 78), true)

  await releaseTelegramDelivery(undefined, 'daily|2026-08-28', 77)
  assert.equal(await claimTelegramDelivery(undefined, 'daily|2026-08-28', 77), true)
})

test('retains discovered subscribers after Telegram backlog is acknowledged', async () => {
  await rememberTelegramChat(undefined, { id: 77, name: 'New User' })
  await rememberTelegramChat(undefined, { id: 78, name: 'Operations' })

  assert.deepEqual(await listTelegramChats(undefined), [
    { id: 77, name: 'New User' },
    { id: 78, name: 'Operations' }
  ])
})
