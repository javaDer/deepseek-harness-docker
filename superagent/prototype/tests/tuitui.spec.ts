import { describe, expect, it, vi } from 'vitest'
import type { TuituiSubscribeOptions } from '@qihoo/tuitui-bot-sdk'
import { approvalCard, approvalCardPush, receiveTuiTuiEvent, runTuiTui, sendTuiTui, tuituiKind, type TuiTuiClient, type TuiTuiConfig } from '../src/sources/tuitui.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import type { OutboundMessage } from '../src/core/index.ts'
import groupChat from './fixtures/tuitui-group-chat.json' with { type: 'json' }
import keepalive from './fixtures/tuitui-keepalive.json' with { type: 'json' }
import realGroupChat from './fixtures/tuitui-real-group-chat.json' with { type: 'json' }

const config: TuiTuiConfig = { appid: 'app', secretEnv: 'TUITUI_SECRET', sendBaseUrl: 'https://alarm.im.qihoo.net', websocketUrl: 'wss://alarm.im.qihoo.net/callback/ws', groups: [{ groupId: 'g1' }] }
const message: OutboundMessage = { id: 'm1', channel: { source: 'tuitui', thread: 'tuitui:g1', address: { groupId: 'g1' } }, kind: 'notice', text: 'hello' }
const context = () => {
  const records = new Map<string, unknown>()
  const receive = vi.fn()
  return {
    receive,
    context: { atomic: <T>(work: () => T) => work(), state: { get: <V>(key: string) => records.get(key) as V | undefined,
      set: (key: string, value: unknown) => records.set(key, value), keys: () => [] } } as unknown as Pick<SourceContext, 'state' | 'atomic' | 'receive'>,
  }
}

describe('TuiTui', () => {
  it('sends text to a group through the SDK and rejects partial delivery', async () => {
    const sendText = vi.fn(async () => ({ errcode: 0, fails: [] as unknown[] }))
    const client = () => ({ im: { sendText } }) as unknown as TuiTuiClient
    await expect(sendTuiTui(config, message, client)).resolves.toBe('sent')
    expect(sendText).toHaveBeenLastCalledWith({ to: { groupId: 'g1' }, text: 'hello', at: [] })
    const referenced = { ...message, channel: { ...message.channel, address: { ...message.channel.address, messageId: 'msg-1', senderId: 'alice' } } }
    await sendTuiTui(config, referenced, client)
    expect(sendText).toHaveBeenLastCalledWith({ to: { groupId: 'g1' }, text: 'hello', at: ['alice'], referenceMessageId: 'msg-1' })
    sendText.mockResolvedValueOnce({ errcode: 0, fails: ['g1'] })
    await expect(sendTuiTui(config, message, client)).rejects.toThrow('partially')
  })
  it('ACKs, converts mentioned allowlisted messages into Triggers, and deduplicates', async () => {
    const socket = { send: vi.fn() }
    const { context: base, receive } = context()
    const h = { ...base, receive }
    const event = JSON.stringify({ event_id: 'evt-1', header: {}, body: { event: 'group_chat', data: { group_id: 'g1', at_me: true, msgid: 'msg-1', user_account: 'alice', timestamp: '1679454800', text: '@bot fix it' } } })
    await receiveTuiTuiEvent(h, socket, event, config)
    await receiveTuiTuiEvent(h, socket, event, config)
    expect(socket.send).toHaveBeenCalledTimes(2)
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ ack: 'evt-1' }))
    expect(receive).toHaveBeenCalledTimes(1)
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ source: 'tuitui', addressed: 'mention', actor: { source: 'tuitui', id: 'alice' },
      threads: [{ source: 'tuitui', id: 'g1:msg-1' }], text: '@bot fix it' }))
  })
  it('parses the captured live TuiTui group_chat frame, whose sender sits beside data', async () => {
    const socket = { send: vi.fn() }
    const { context: base, receive } = context()
    await receiveTuiTuiEvent({ ...base, receive }, socket, JSON.stringify(realGroupChat), { groups: [{ groupId: '7653013246214836' }] })
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ actor: { source: 'tuitui', id: 'zhangzhaofa' }, text: expect.stringContaining('查看当前项目失败的 Pipeline'),
      meta: expect.objectContaining({ messageId: '7704323054892819312' }) }))
  })
  it('acknowledges a frame it cannot read without storing or starting anything', async () => {
    const socket = { send: vi.fn() }
    const { context: base, receive } = context()
    await receiveTuiTuiEvent({ ...base, receive }, socket, JSON.stringify({ event_id: 'odd-1', body: 'not an object' }), config)
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ ack: 'odd-1' }))
    expect(receive).not.toHaveBeenCalled()
  })
  it('parses the documented group_chat envelope and honors at_me', async () => {
    const socket = { send: vi.fn() }
    const { context: base, receive } = context()
    const h = { ...base, receive }
    await receiveTuiTuiEvent(h, socket, JSON.stringify({ ...groupChat, event_id: 'doc-1', body: { ...groupChat.body, data: { ...groupChat.body.data, group_id: 'g1', msgid: 'msg-doc', user_account: 'alice' } } }), config)
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ text: '@WisGit守护者 帮我确认一下', meta: expect.objectContaining({ messageId: 'msg-doc' }) }))
  })
  it('ACKs keepalive without treating it as a message', async () => {
    const socket = { send: vi.fn() }
    const { context: base, receive } = context()
    const h = { ...base, receive }
    await receiveTuiTuiEvent(h, socket, JSON.stringify({ ...keepalive, event_id: 'keep-1' }), config)
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ ack: 'keep-1' }))
    expect(receive).not.toHaveBeenCalled()
  })
  it('ignores unmentioned or unconfigured group messages', async () => {
    const socket = { send: vi.fn() }
    const { context: base, receive } = context()
    const h = { ...base, receive }
    await receiveTuiTuiEvent(h, socket, JSON.stringify({ event_id: 'evt-2', header: {}, body: { event: 'group_chat', data: { group_id: 'other', at_me: true, msgid: 'msg-2', user_account: 'alice', timestamp: '1679454800', text: '@bot' } } }), config)
    await receiveTuiTuiEvent(h, socket, JSON.stringify({ event_id: 'evt-3', header: {}, body: { event: 'group_chat', data: { group_id: 'g1', at_me: false, msgid: 'msg-3', user_account: 'alice', timestamp: '1679454800', text: 'hello' } } }), config)
    expect(receive).not.toHaveBeenCalled()
    expect(socket.send).toHaveBeenCalledTimes(2)
  })
})

describe('TuiTui per-group listen mode', () => {
  const watched: TuiTuiConfig = { ...config, groups: [{ groupId: 'g1' }, { groupId: 'g2', listen: 'mentions' }, { groupId: 'g3', listen: 'all' }] }
  const frame = (id: string, group: string, atMe: boolean, text: string) => JSON.stringify({ event_id: id, header: {},
    body: { event: 'group_chat', data: { group_id: group, at_me: atMe, msgid: `msg-${id}`, user_account: 'bob', timestamp: '1679454800', text } } })
  const run = async (data: string, extra: Record<string, unknown> = {}) => {
    const { context: base, receive } = context()
    const ctx = { ...base, receive, ...extra }
    await receiveTuiTuiEvent(ctx as never, { send: vi.fn() }, data, watched)
    return { receive, state: base.state as { get: <V>(k: string) => V | undefined } }
  }
  it('parses a stored group without listen as mentions only', () => {
    const parsed = tuituiKind.schema.parse({ groups: [{ groupId: 'old' }] })
    expect(parsed.groups[0]!.listen).toBeUndefined()
    expect(tuituiKind.scope!({ meta: { groupId: 'old' } }, parsed)).toEqual({ listened: true, observed: false, row: 'old' })
    expect(() => tuituiKind.schema.parse({ groups: [{ groupId: 'x', listen: '*' }] })).toThrow()
  })
  it('keeps ignoring unmentioned messages in default and mentions groups', async () => {
    for (const group of ['g1', 'g2']) {
      const { receive, state } = await run(frame(`quiet-${group}`, group, false, 'pipeline is red'))
      expect(receive).not.toHaveBeenCalled()
      expect(state.get(`tuitui-event:quiet-${group}`)).toMatchObject({ status: 'ignored', reason: 'not_mentioned' })
    }
  })
  it('receives an unmentioned message from anyone in an all group as an unaddressed Trigger', async () => {
    const { receive } = await run(frame('all-1', 'g3', false, 'pipeline is red again'))
    expect(receive).toHaveBeenCalledTimes(1)
    const trigger = receive.mock.calls[0]![0]
    expect(trigger.addressed).toBeUndefined()
    expect(trigger).toMatchObject({ actor: { source: 'tuitui', id: 'bob' }, meta: { groupId: 'g3', mentioned: false }, text: 'pipeline is red again' })
  })
  it('still marks a mention in an all group as addressed', async () => {
    const { receive } = await run(frame('all-2', 'g3', true, '@bot fix it'))
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ addressed: 'mention', meta: expect.objectContaining({ mentioned: true }) }))
  })
  it('never runs plain chat in an all group as a command', async () => {
    const notify = vi.fn()
    const extra = { notify, tickets: { get: () => undefined }, triggers: { get: () => undefined }, config: () => ({ projects: [] }) }
    const { receive, state } = await run(frame('all-3', 'g3', false, '/approve t-1'), extra)
    expect(notify).not.toHaveBeenCalled()
    expect(state.get('tuitui-event:all-3')).toMatchObject({ status: 'received' })
    expect(receive.mock.calls[0]![0].addressed).toBeUndefined()
  })
  it('ignores an unconfigured group even when another group listens to all', async () => {
    const { receive, state } = await run(frame('other-1', 'g9', false, 'hello'))
    expect(receive).not.toHaveBeenCalled()
    expect(state.get('tuitui-event:other-1')).toMatchObject({ reason: 'group_not_configured' })
  })
  it('declares observed scope and an admission row for each configured group, without wildcards', () => {
    expect(tuituiKind.scope!({ meta: { groupId: 'g2' } }, watched)).toEqual({ listened: true, observed: false, row: 'g2' })
    expect(tuituiKind.scope!({ meta: { groupId: 'g3' } }, watched)).toEqual({ listened: true, observed: true, row: 'g3' })
    expect(tuituiKind.scope!({ meta: { groupId: 'g9' } }, watched)).toEqual({ listened: false, reason: 'group_not_configured' })
    const rows = tuituiKind.policy!.rows!(watched as never)
    expect(rows.map(row => row.id)).toEqual(['g1', 'g2', 'g3'])
    expect(rows[0]!.cells).toEqual({ listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false })
    expect(rows[2]!.cells).toEqual({ listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true })
  })
  it('lets anyone in an all group originate an inferred candidate only through its own admission row', () => {
    const settings = (admission: Record<string, unknown>, mode: 'off' | 'observe' | 'auto' = 'auto') => SettingsSchema.parse({ eval: { mode },
      sources: { tuitui: { enabled: true, config: watched } }, policy: { sources: { tuitui: { allowed: [], admission } } } })
    const gate = (s: ReturnType<typeof settings>, groupId: string, addressed?: 'mention') => {
      const sources = new SourceRegistry(() => s)
      sources.register(tuituiKind)
      const thread = { key: `tuitui:${groupId}:m`, ref: { source: 'tuitui', id: `${groupId}:m` }, createdAt: '', subscriptions: [], correlated: [], pending: [], meta: {} }
      return settingsPolicy(s, sources).gate({ id: 't', source: 'tuitui', threads: [{ source: 'tuitui', id: `${groupId}:m` }], actor: { source: 'tuitui', id: 'bob' },
        human: true, at: '', text: 'pipeline is red', ...addressed ? { addressed } : {}, meta: { groupId, messageId: 'm', mentioned: !!addressed } }, thread as never, [])
    }
    // Defaults keep the old behavior: an unlisted sender is ignored everywhere.
    expect(gate(settings({}), 'g3')).toMatchObject({ admissible: false })
    expect(gate(settings({ g3: { unlistedUnaddressed: 'inferred' } }), 'g3')).toMatchObject({ admissible: true, strength: 'inferred', basis: { row: 'g3', cell: 'unlistedUnaddressed' } })
    expect(gate(settings({ g3: { unlistedUnaddressed: 'inferred' } }, 'off'), 'g3')).toMatchObject({ admissible: false })
    // The g3 row grants nothing to the mentions-only g2.
    expect(gate(settings({ g3: { unlistedUnaddressed: 'inferred' }, g2: { unlistedUnaddressed: 'inferred' } }), 'g2')).toMatchObject({ admissible: false })
    expect(gate(settings({ g3: { unlistedAddressed: 'explicit' } }), 'g3', 'mention')).toMatchObject({ admissible: true, strength: 'explicit' })
    expect(() => settings({ g3: { unlistedUnaddressed: 'explicit' } })).toThrow()
  })
})

describe('TuiTui interactive cards', () => {
  const cardConfig = { ...config, groups: [{ groupId: 'g1' }] }
  it('builds an approval card with approve/reject buttons that encode the text commands', () => {
    expect(approvalCard('t-1', 'abcdef123456', '2026-11-20T00:00:00Z')).toMatchObject({
      body: { title: '工单 t-1 等待审批' },
      action: [{ name: 'approve', value: '/approve t-1' }, { name: 'reject', value: '/reject t-1' }],
    })
  })
  it('runs a button click like a text command, notifies, and updates the card in place', async () => {
    const { context: base, receive } = context()
    const notify = vi.fn(), tickets = { get: () => undefined }, report = vi.fn()
    const state = base.state as { get: <V>(k: string) => V | undefined; set: (k: string, v: unknown) => void }
    const ctx = { ...base, receive, notify, tickets, triggers: { get: () => undefined }, config: () => ({ projects: [] }), report } as never
    const click = { event_id: 'click-1', header: {}, body: { event: 'interactive_action', data: {
      action_name: 'approve', action_value: '/approve t-1', group_id: 'g1', msgid: 'card-1', user: { account: 'alice' } } } }
    await receiveTuiTuiEvent(ctx, { send: vi.fn() }, JSON.stringify(click), cardConfig)
    // runCommand refuses alice (no approvable project), but the click still ran as a command and was recorded.
    expect(state.get('tuitui-event:click-1')).toMatchObject({ status: 'command', command: 'approve' })
    expect(notify).toHaveBeenCalledTimes(1)
  })
  it('pushes an approval card for a pending approval of a ticket that started in a configured group, once', async () => {
    process.env.TUITUI_SECRET = 'secret'
    const { context: base, receive } = context()
    const sendInteractive = vi.fn(async () => ({ msgid: 'card-9' }))
    const client = () => ({ im: { sendInteractive } }) as unknown as TuiTuiClient
    const open = vi.fn(() => [{ id: 't-9', origin: { triggerId: 'tuitui:m-9' } }])
    const report = vi.fn()
    const state = base.state as { get: <V>(k: string) => V | undefined; set: (k: string, v: unknown) => void }
    state.set('gitlab-approval:t-9', { status: 'pending', sha: 'abcdef1234567890', expiresAt: '2026-11-20T00:00:00Z' })
    const ctx = { ...base, receive, tickets: { open }, triggers: { get: () => ({ channel: { address: { groupId: 'g1' } } }) }, report } as never
    approvalCardPush(cardConfig, ctx, client)
    await vi.waitFor(() => expect(sendInteractive).toHaveBeenCalledTimes(1))
    expect(sendInteractive).toHaveBeenCalledWith(expect.objectContaining({ to: { groupId: 'g1' } }))
    approvalCardPush(cardConfig, ctx, client)
    expect(sendInteractive).toHaveBeenCalledTimes(1)
    delete process.env.TUITUI_SECRET
  })
})

describe('TuiTui long-lived connection', () => {
  it('judges every SDK event by the configuration saved now, and unsubscribes on stop', async () => {
    process.env.TUITUI_SECRET = 'secret'
    let current: TuiTuiConfig = config
    const { context: base, receive } = context()
    let options: TuituiSubscribeOptions | undefined
    const unsubscribe = vi.fn()
    const client = () => ({ event: { subscribe: (o: TuituiSubscribeOptions) => { options = o; return { unsubscribe } } } }) as unknown as TuiTuiClient
    const report = vi.fn()
    const ctx = { ...base, receive, config: () => current, report, ready: Promise.resolve() } as unknown as Parameters<typeof runTuiTui>[0]
    const controller = new AbortController()
    const running = runTuiTui(ctx, controller.signal, client)
    await vi.waitFor(() => expect(options).toBeDefined())
    options!.onConnected!()
    expect(report).toHaveBeenLastCalledWith('websocket', expect.objectContaining({ state: 'ready' }))
    const body = (id: string, group: string) => ({ event: 'group_chat', user_account: 'alice', data: { group_id: group, at_me: true, msgid: `m-${id}`, text: '@bot 当前是哪个分支' } })
    // The operator adds a group in the panel while the connection stays up.
    await options!.onEvent!(body('before', 'g2') as never)
    expect(receive).not.toHaveBeenCalled()
    current = { ...config, groups: [{ groupId: 'g1' }, { groupId: 'g2' }] }
    await options!.onEvent!(body('after', 'g2') as never)
    await options!.onEvent!(body('after', 'g2') as never)
    expect(receive).toHaveBeenCalledTimes(1)
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ groupId: 'g2' }) }))
    controller.abort()
    await running
    expect(unsubscribe).toHaveBeenCalled()
    delete process.env.TUITUI_SECRET
  })
})
