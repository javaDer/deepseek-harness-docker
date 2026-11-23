import { describe, expect, it, vi } from 'vitest'
import type { TuituiSubscribeOptions } from '@qihoo/tuitui-bot-sdk'
import { approvalCard, approvalCardPush, receiveTuiTuiEvent, runTuiTui, sendTuiTui, type TuiTuiClient, type TuiTuiConfig } from '../src/sources/tuitui.ts'
import type { SourceContext } from '../src/sources/host.ts'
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
