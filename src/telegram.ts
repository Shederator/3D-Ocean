// Telegram Bot API helpers with server-side idempotency.
// A D1 binding is optional for local compatibility, but production should bind
// DB and apply migrations/0001_telegram_delivery_dedupe.sql. D1 is what makes
// claims durable across Worker isolates; the in-memory fallback only protects a
// single isolate.

type TelegramFetch = typeof fetch

export type D1Like = {
  prepare(query: string): any
}

export type TelegramChat = { id: number; name: string }

const claimedUpdates = new Set<number>()
const claimedDeliveries = new Set<string>()
const subscribers = new Map<number, string>()

export async function telegramAPI(
  token: string,
  method: string,
  body?: Record<string, unknown>,
  fetcher: TelegramFetch = fetch
): Promise<any> {
  const response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  })
  return response.json()
}

export async function claimTelegramUpdate(db: D1Like | undefined, updateId: number): Promise<boolean> {
  if (!db) {
    if (claimedUpdates.has(updateId)) return false
    claimedUpdates.add(updateId)
    return true
  }
  const result = await db.prepare(
    'INSERT OR IGNORE INTO telegram_updates (update_id, claimed_at) VALUES (?, CURRENT_TIMESTAMP)'
  ).bind(updateId).run()
  return (result.meta?.changes || 0) > 0
}

export async function claimTelegramDelivery(
  db: D1Like | undefined,
  dedupeKey: string,
  chatId: number
): Promise<boolean> {
  const key = `${dedupeKey}|${chatId}`
  if (!db) {
    if (claimedDeliveries.has(key)) return false
    claimedDeliveries.add(key)
    return true
  }
  const result = await db.prepare(
    'INSERT OR IGNORE INTO telegram_deliveries (dedupe_key, chat_id, claimed_at) VALUES (?, ?, CURRENT_TIMESTAMP)'
  ).bind(dedupeKey, chatId).run()
  return (result.meta?.changes || 0) > 0
}

export async function releaseTelegramDelivery(
  db: D1Like | undefined,
  dedupeKey: string,
  chatId: number
): Promise<void> {
  const key = `${dedupeKey}|${chatId}`
  if (!db) {
    claimedDeliveries.delete(key)
    return
  }
  await db.prepare(
    'DELETE FROM telegram_deliveries WHERE dedupe_key = ? AND chat_id = ?'
  ).bind(dedupeKey, chatId).run()
}

export async function rememberTelegramChat(db: D1Like | undefined, chat: TelegramChat): Promise<void> {
  if (!db) {
    subscribers.set(chat.id, chat.name)
    return
  }
  await db.prepare(`
    INSERT INTO telegram_subscribers (chat_id, name, active, updated_at)
    VALUES (?, ?, 1, CURRENT_TIMESTAMP)
    ON CONFLICT(chat_id) DO UPDATE SET
      name = excluded.name, active = 1, updated_at = CURRENT_TIMESTAMP
  `).bind(chat.id, chat.name).run()
}

export async function deactivateTelegramChat(db: D1Like | undefined, chatId: number): Promise<void> {
  if (!db) {
    subscribers.delete(chatId)
    return
  }
  await db.prepare(
    'UPDATE telegram_subscribers SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE chat_id = ?'
  ).bind(chatId).run()
}

export async function listTelegramChats(db: D1Like | undefined): Promise<TelegramChat[]> {
  if (!db) return [...subscribers].map(([id, name]) => ({ id, name }))
  const result = await db.prepare(
    'SELECT chat_id AS id, name FROM telegram_subscribers WHERE active = 1 ORDER BY chat_id'
  ).all()
  return (result.results || []).map((row: any) => ({ id: Number(row.id), name: String(row.name) }))
}

/**
 * Fetch pending Telegram updates and immediately advance the Bot API offset.
 * Advancing the offset prevents a handled /start from remaining in Telegram's
 * backlog forever. The durable update claim prevents concurrent Worker
 * requests from welcoming the same update twice.
 */
export async function consumeTelegramUpdates(
  token: string,
  db?: D1Like,
  fetcher: TelegramFetch = fetch
): Promise<any[]> {
  const response = await telegramAPI(token, 'getUpdates', {
    timeout: 0,
    allowed_updates: ['message', 'my_chat_member', 'channel_post']
  }, fetcher)
  if (!response.ok || !Array.isArray(response.result) || response.result.length === 0) return []

  const updates = response.result
  const maxUpdateId = Math.max(...updates.map((update: any) => Number(update.update_id)))

  // Confirm the batch before performing side effects. If the request dies after
  // this point, D1 still records any side effect we did claim; old updates will
  // not be replayed by every future browser poll.
  await telegramAPI(token, 'getUpdates', { offset: maxUpdateId + 1, limit: 1, timeout: 0 }, fetcher)

  const claimed: any[] = []
  for (const update of updates) {
    const updateId = Number(update.update_id)
    if (Number.isFinite(updateId) && await claimTelegramUpdate(db, updateId)) claimed.push(update)
  }
  return claimed
}

export function resetTelegramMemoryForTests(): void {
  claimedUpdates.clear()
  claimedDeliveries.clear()
  subscribers.clear()
}
