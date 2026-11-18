import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { integrationEvents, retryIntegrationEvent } from '../src/app/integration-events.ts'
import { Store } from '../src/app/store.ts'

describe('integration event operations', () => {
  it('lists GitLab targets and retries only unsent groups with fresh message ids', () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'integration-events-')), 'db.sqlite'))
    const sent: unknown[] = []
    store.set('gitlab-event:event-1', { status: 'queued', at: '2026-11-03T00:00:00Z', projectId: '1789', event: 'pipeline:failed', groups: ['g1', 'g2'], messageIds: { g1: 'm1', g2: 'm2' }, text: 'failed' })
    store.set('gitlab-event:event-2', { status: 'queued', groups: ['g1'], messageIds: { g1: 'm3' }, text: 'other' })
    store.receipts.add({ id: 'm1', channel: { source: 'tuitui', thread: 'tuitui:g1', address: { groupId: 'g1' } }, text: 'failed', kind: 'notice' })
    store.receipts.settle({ id: 'm1', channel: { source: 'tuitui', thread: 'tuitui:g1', address: { groupId: 'g1' } }, text: 'failed', kind: 'notice' }, 'sent')
    const view = integrationEvents(store, 10)
    expect(view.find(item => item.id === 'event-1')?.targets).toEqual(expect.arrayContaining([
      expect.objectContaining({ groupId: 'g1', status: 'sent' }), expect.objectContaining({ groupId: 'g2' }),
    ]))
    const result = retryIntegrationEvent(store, { send: message => { sent.push(message) } }, 'event-1')
    expect(result).toEqual({ queued: 1 })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ channel: { address: { groupId: 'g2' } }, text: 'failed' })
    store.close()
  })
})
