/** Inspectable GitLab/TuiTui integration receipts and safe replay of durable GitLab notifications. */
import type { OutboundMessage } from '../core/index.ts'
import type { Outbox } from './outbox.ts'
import type { Store } from './store.ts'

export interface IntegrationEventView {
  id: string
  source: 'gitlab' | 'tuitui'
  status: string
  reason?: string
  at?: string
  projectId?: string
  event?: string
  groupId?: string
  messageId?: string
  senderId?: string
  groups?: string[]
  messageIds?: Record<string, string>
  text?: string
  targets?: { groupId: string; messageId?: string; status?: string; attempts?: number; error?: string }[]
}
const decode = (row: { key: unknown; value: unknown }): IntegrationEventView => {
  const key = String(row.key), value = JSON.parse(String(row.value)) as Record<string, unknown>
  const source = key.startsWith('gitlab-event:') ? 'gitlab' : 'tuitui'
  return { id: key.slice(key.indexOf(':') + 1), source, status: String(value.status ?? 'unknown'), ...value as Omit<IntegrationEventView, 'id' | 'source' | 'status'> }
}
export function integrationEvents(store: Store, limit: number): IntegrationEventView[] {
  const rows = store.db.prepare("SELECT key, value FROM kv WHERE key LIKE 'gitlab-event:%' OR key LIKE 'tuitui-event:%' ORDER BY rowid DESC LIMIT ?").all(limit) as { key: unknown; value: unknown }[]
  return rows.map(row => {
    const event = decode(row)
    if (event.source !== 'gitlab' || !event.groups?.length) return event
    return { ...event, targets: event.groups.map(groupId => {
      const raw = JSON.parse(String(row.value)) as { messageIds?: Record<string, string> }
      const id = raw.messageIds?.[groupId] ?? ''
      const receipt = id ? store.receipts.get(id) : undefined
      const effect = id ? store.db.prepare("SELECT attempts, error FROM effect WHERE kind = 'reply' AND key = ?").get(id) as { attempts?: number; error?: string } | undefined : undefined
      return { groupId, messageId: id || undefined, status: receipt?.status, attempts: effect?.attempts, error: effect?.error || undefined }
    }) }
  })
}
export function retryIntegrationEvent(store: Store, outbox: Pick<Outbox, 'send'>, id: string): { queued: number } {
  const row = store.db.prepare('SELECT key, value FROM kv WHERE key = ?').get(`gitlab-event:${id}`) as { key: unknown; value: unknown } | undefined
  if (!row) throw new Error('Integration event not found')
  const event = JSON.parse(String(row.value)) as { groups?: string[]; text?: string; projectId?: string; event?: string; messageIds?: Record<string, string> }
  if (!event.groups?.length || !event.text || !event.messageIds) throw new Error('Integration event has no replayable notification')
  let queued = 0
  const messageIds = { ...event.messageIds }
  const retryAt = new Date().toISOString()
  for (const groupId of event.groups) {
    const originalId = event.messageIds[groupId] ?? `${id}:${groupId}`
    const existing = store.receipts.get(originalId)
    if (existing?.status === 'sent') continue
    const messageId = existing?.status === 'dropped' ? `${originalId}:retry:${Date.now()}` : originalId
    messageIds[groupId] = messageId
    const message: OutboundMessage = { id: messageId, channel: { source: 'tuitui', thread: `tuitui:${groupId}`, address: { groupId } }, kind: 'notice', text: event.text }
    outbox.send(message)
    queued++
  }
  store.set(`gitlab-event:${id}`, { ...event, messageIds, status: queued ? 'retrying' : 'sent', retryAt, groups: event.groups })
  return { queued }
}
