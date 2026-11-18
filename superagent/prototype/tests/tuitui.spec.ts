import { describe, expect, it, vi } from 'vitest'
import { receiveTuiTuiEvent, runTuiTui, sendTuiTui, type TuiTuiConfig, type TuiTuiSocket } from '../src/sources/tuitui.ts'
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
  it('sends text to a group and rejects partial delivery', async () => {
    process.env.TUITUI_SECRET = 'secret'
    const fetcher = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({ togroups: ['g1'], text: { content: 'hello' } })
      return new Response(JSON.stringify({ errcode: 0, fails: [] }), { status: 200 })
    })
    await expect(sendTuiTui(config, message, fetcher)).resolves.toBe('sent')
    const referenced = { ...message, channel: { ...message.channel, address: { ...message.channel.address, messageId: 'msg-1', senderId: 'alice' } } }
    await sendTuiTui(config, referenced, fetcher)
    expect(fetcher).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ body: expect.stringContaining('reference_msgid') }))
    const external = { ...config, sendBaseUrl: 'https://im.live.360.cn:8282/robot' }
    await sendTuiTui(external, message, fetcher)
    expect(fetcher).toHaveBeenLastCalledWith(expect.stringContaining('/robot/message/custom/send?'), expect.anything())
    const partial = vi.fn(async () => new Response(JSON.stringify({ errcode: 0, fails: ['g1'] }), { status: 200 }))
    await expect(sendTuiTui(config, message, partial)).rejects.toThrow('partially')
    delete process.env.TUITUI_SECRET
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

describe('TuiTui long-lived connection', () => {
  it('judges every message by the configuration saved now, not the one the connection opened with', async () => {
    process.env.TUITUI_SECRET = 'secret'
    let current: TuiTuiConfig = config
    const { context: base, receive } = context()
    const listeners: Record<string, ((event: { data?: unknown }) => void)[]> = {}
    const socket: TuiTuiSocket = { addEventListener: (type, listener) => { (listeners[type] ??= []).push(listener) }, send: vi.fn(), close: vi.fn() }
    const ctx = { ...base, receive, config: () => current, report: vi.fn(), ready: Promise.resolve() } as unknown as Parameters<typeof runTuiTui>[0]
    const controller = new AbortController()
    const running = runTuiTui(ctx, controller.signal, () => socket)
    await vi.waitFor(() => expect(listeners.open?.length).toBeGreaterThan(0))
    listeners.open!.forEach(listener => listener({}))
    await vi.waitFor(() => expect(listeners.message?.length).toBeGreaterThan(0))
    const frame = (id: string, group: string) => ({ data: JSON.stringify({ event_id: id, header: {}, body: { event: 'group_chat', user_account: 'alice',
      data: { group_id: group, at_me: true, msgid: `m-${id}`, text: '@bot 当前是哪个分支' } } }) })
    // The operator adds a group in the panel while the connection stays up.
    listeners.message!.forEach(listener => listener(frame('before', 'g2')))
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ ack: 'before' })))
    expect(receive).not.toHaveBeenCalled()
    current = { ...config, groups: [{ groupId: 'g1' }, { groupId: 'g2' }] }
    listeners.message!.forEach(listener => listener(frame('after', 'g2')))
    await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(1))
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ groupId: 'g2' }) }))
    controller.abort(); listeners.close?.forEach(listener => listener({}))
    await running.catch(() => {})
    delete process.env.TUITUI_SECRET
  })
})
