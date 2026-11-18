/** TuiTui source: durable group delivery over REST and an optional inbound WebSocket connection. */
import type { Context } from '@deepseek-ai/cordis'
import { isoTime, key, type ChannelRef, type OutboundMessage, type Trigger } from '../core/index.ts'
import { z } from 'zod'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ChannelLink, SourceKind } from './kind.ts'
import { drain, stash } from './inbox.ts'
import { parseCommand, runCommand, type CommandContext } from './tuitui-commands.ts'

export const inject = ['orchestrator']
export const SOURCE = 'tuitui'
const MAX_TEXT = 50_000
const DEFAULT_SEND_BASE_URL = 'https://alarm.im.qihoo.net'
const DEFAULT_WEBSOCKET_URL = 'wss://alarm.im.qihoo.net/callback/ws'
const GroupSchema = z.object({ groupId: z.string().trim().min(1), name: z.string().trim().max(80).optional() }).strict()
const TuiTuiConfigSchema = z.object({
  appid: z.string().trim().default(''),
  secretEnv: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default('DSH_SUPERAGENT_TUITUI_SECRET'),
  sendBaseUrl: z.string().trim().url().default(DEFAULT_SEND_BASE_URL),
  websocketUrl: z.string().trim().url().default(DEFAULT_WEBSOCKET_URL),
  groups: z.array(GroupSchema).default([]),
}).strict()
export type TuiTuiConfig = z.infer<typeof TuiTuiConfigSchema>
const TuiTuiEnvelopeSchema = z.object({ event_id: z.string().min(1), header: z.record(z.string(), z.unknown()).default({}), body: z.record(z.string(), z.unknown()) }).strict()
const TuiTuiKeepaliveSchema = z.object({ event: z.literal('keepalive') }).strict()
const TuiTuiGroupChatSchema = z.object({
  event: z.literal('group_chat'),
  // Live frames carry the sender (`user_account`) and timestamp beside `data`, not in it (tests/fixtures/tuitui-real-group-chat.json).
  data: z.object({ group_id: z.string().min(1), at_me: z.boolean(), msgid: z.string().min(1), text: z.string() }).catchall(z.unknown()),
}).catchall(z.unknown())
export const TuiTuiFrameSchema = TuiTuiEnvelopeSchema
export type TuiTuiFrame = z.infer<typeof TuiTuiEnvelopeSchema>

type SocketEvent = { data?: unknown }
export interface TuiTuiSocket {
  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: SocketEvent) => void): void
  send(data: string): void
  close(): void
}
export type TuiTuiSocketFactory = (url: string) => TuiTuiSocket

const secretOf = (config: TuiTuiConfig): string => process.env[config.secretEnv] ?? ''
/** Removes the robot Secret, and any `secret=` or `auth=` query value, from text bound for health reports or logs. */
export const redactSecret = (config: TuiTuiConfig, text: string): string => {
  const secret = secretOf(config)
  const plain = secret ? text.split(secret).join('[redacted]') : text
  return plain.replace(/([?&](?:secret|auth)=)[^&\s"']+/gi, '$1[redacted]')
}
const sendUrl = (config: TuiTuiConfig): string => {
  const base = config.sendBaseUrl.replace(/\/$/, '')
  const endpoint = base.endsWith('/message/custom/send') ? base : `${base}/message/custom/send`
  const url = new URL(endpoint)
  url.searchParams.set('appid', config.appid)
  url.searchParams.set('secret', secretOf(config))
  return url.toString()
}
const websocketUrl = (config: TuiTuiConfig): string => {
  const url = new URL(config.websocketUrl)
  url.searchParams.set('auth', `${config.appid}.${secretOf(config)}`)
  return url.toString()
}

/** A send failed at HTTP, business, or partial-target level and should be retried by the Outbox. */
export class TuiTuiSendError extends Error {
  constructor(message: string, readonly code?: number) { super(message) }
}

export async function sendTuiTui(config: TuiTuiConfig, message: OutboundMessage, fetcher: typeof fetch = fetch): Promise<'sent'> {
  const groupId = message.channel.address.groupId
  if (!groupId) throw new Error('Missing TuiTui group ID')
  const response = await fetcher(sendUrl(config), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ togroups: [groupId], ...(message.channel.address.senderId ? { at: [message.channel.address.senderId] } : {}), msgtype: 'text', text: { content: message.text.slice(0, MAX_TEXT), ...(message.channel.address.messageId ? { reference_msgid: message.channel.address.messageId } : {}) } }),
  })
  const body = await response.json().catch(() => undefined) as unknown
  const result = z.looseObject({ errcode: z.number().optional(), errmsg: z.string().optional(), fails: z.array(z.unknown()).optional() }).safeParse(body)
  if (!response.ok) throw new TuiTuiSendError(`TuiTui HTTP ${response.status}`)
  if (!result.success || result.data.errcode !== 0) throw new TuiTuiSendError(result.success ? result.data.errmsg ?? 'TuiTui rejected the message' : 'Invalid TuiTui response', result.success ? result.data.errcode : undefined)
  if ((result.data.fails?.length ?? 0) > 0) throw new TuiTuiSendError('TuiTui partially failed to deliver the message')
  return 'sent'
}

const textValue = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>
    for (const key of ['text', 'content', 'value']) if (typeof object[key] === 'string') return object[key] as string
    return JSON.stringify(value)
  }
  return ''
}
const parseObject = (value: unknown): Record<string, unknown> => {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value === 'string') {
    try { return parseObject(JSON.parse(value)) } catch { return {} }
  }
  return {}
}
const objectOf = (value: unknown): Record<string, unknown> => parseObject(value)
const dataOf = (event: Record<string, unknown>): Record<string, unknown> => {
  for (const name of ['data', 'event_data', 'eventData', 'payload', 'message_data', 'messageData', 'body']) {
    const value = objectOf(event[name])
    if (Object.keys(value).length) return value
  }
  return event
}
const nestedOf = (event: Record<string, unknown>): Record<string, unknown>[] => {
  const root = dataOf(event)
  return [event, root, ...['data', 'event_data', 'eventData', 'payload', 'message_data', 'messageData', 'message', 'msg', 'body']
    .map(name => objectOf(root[name])).filter(value => Object.keys(value).length)]
}
const first = (...values: unknown[]): unknown => values.find(value => value !== undefined && value !== null && value !== '')
const stringOf = (...values: unknown[]): string => textValue(values.find(value => typeof value === 'string' || typeof value === 'number'))
const across = (event: Record<string, unknown>, names: readonly string[]): unknown[] => nestedOf(event).flatMap(item => names.map(name => item[name]))
const eventMessageIdOf = (event: Record<string, unknown>): string => stringOf(...across(event, ['message_id', 'messageId', 'msgid', 'msg_id', 'id']))
const senderIdOf = (event: Record<string, unknown>): string => stringOf(...across(event, ['user_account', 'userAccount', 'user_id', 'userId', 'uid', 'sender_id', 'senderId', 'from', 'id']))
const messageTextOf = (event: Record<string, unknown>): string => stringOf(...across(event, ['content', 'text', 'message_content', 'messageContent', 'body', 'msg', 'message']))
const timeOf = (event: Record<string, unknown>): string => {
  const value = first(...across(event, ['timestamp', 'time', 'create_time', 'createTime', 'created_at']))
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) {
    const milliseconds = Number(value) < 10_000_000_000 ? Number(value) * 1000 : Number(value)
    return new Date(milliseconds).toISOString()
  }
  return isoTime(String(value ?? new Date().toISOString()))
}
const textOf = async (data: unknown): Promise<string> => {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data)
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.text()
  return JSON.stringify(data)
}
const eventIdOf = (event: Record<string, unknown>, raw: string): string => {
  const id = event.event_id ?? event.eventId ?? event.id
  return typeof id === 'string' || typeof id === 'number' ? String(id) : key('tuitui-event', raw)
}
const groupIdOf = (event: Record<string, unknown>): string | undefined => {
  const value = first(...across(event, ['group_id', 'groupId', 'chat_id', 'chatId']))
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined
}
const mentionedOf = (event: Record<string, unknown>): boolean => {
  const text = messageTextOf(event)
  const values = across(event, ['mentioned', 'is_at', 'isAt', 'at_all', 'atAll', 'mention', 'mentions', 'at', 'at_info', 'atInfo'])
  return values.some(value => value === true || (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== '' && value !== false)) || /@[^\\s]+/.test(text)
}
const keepaliveOf = (event: Record<string, unknown>): boolean => across(event, ['event', 'type']).some(value => value === 'keepalive')
const senderHumanOf = (event: Record<string, unknown>): boolean => {
  const senderType = stringOf(...across(event, ['sender_type', 'senderType', 'user_type', 'userType']))
  return senderType !== 'bot' && senderType !== 'app' && senderType !== 'robot'
}
const ignoredReason = (event: Record<string, unknown>, groupIds: readonly string[]): string => {
  const group = groupIdOf(event), message = eventMessageIdOf(event), sender = senderIdOf(event)
  if (!group) return 'missing_group_id'
  if (!groupIds.includes(group)) return 'group_not_configured'
  if (!mentionedOf(event)) return 'not_mentioned'
  if (!message) return 'missing_message_id'
  if (!sender) return 'missing_sender_id'
  return 'unsupported_event'
}

export const tuituiChannel = (groupId: string, messageId: string): ChannelRef =>
  ({ source: SOURCE, thread: `tuitui:${groupId}:${messageId}`, address: { groupId, messageId } })
export const tuituiThreadId = (groupId: string, messageId: string, rootId?: string): string =>
  `${groupId}:${rootId || messageId}`
export const tuituiTriggerId = (messageId: string): string => key(SOURCE, messageId)
export function tuituiTrigger(event: Record<string, unknown>, groupIds: readonly string[]): Trigger | undefined {
  const groupId = groupIdOf(event), messageId = eventMessageIdOf(event), senderId = senderIdOf(event)
  if (!groupId || !groupIds.includes(groupId) || !mentionedOf(event) || !messageId || !senderId) return undefined
  const data = dataOf(event)
  const rootId = stringOf(data.root_id, data.rootId, data.reference_msgid, data.referenceMsgid)
  return { id: tuituiTriggerId(messageId), source: SOURCE, threads: [{ source: SOURCE, id: tuituiThreadId(groupId, messageId, rootId) }],
    actor: { source: SOURCE, id: senderId }, human: senderHumanOf(event), addressed: 'mention', at: timeOf(event), text: messageTextOf(event),
    channel: { ...tuituiChannel(groupId, messageId), address: { ...tuituiChannel(groupId, messageId).address, senderId } }, meta: { groupId, messageId, mentioned: true, ...(rootId ? { rootId } : {}) } }
}

/**
 * Receives one WebSocket frame. Its receipt, and the Trigger it carries or the command it runs, commit in one transaction before
 * the ACK; a failed commit sends no ACK, so TuiTui redelivers. The Engine takes the stashed Trigger after the ACK, and a hand-off
 * that fails or a crash leaves it in the inbox for the next drain, so no acknowledged message is lost.
 */
export async function receiveTuiTuiEvent(ctx: Pick<SourceContext, 'state' | 'atomic' | 'receive'> & Partial<CommandContext & Pick<SourceContext, 'notify'>>,
  socket: Pick<TuiTuiSocket, 'send'>, data: unknown, config: Pick<TuiTuiConfig, 'groups'>): Promise<void> {
  const raw = await textOf(data)
  let value: unknown
  try { value = JSON.parse(raw) } catch { return }
  const parsed = TuiTuiEnvelopeSchema.safeParse(value)
  // A frame we cannot read is acknowledged, or TuiTui would redeliver it forever; nothing is stored or started from it.
  if (!parsed.success) {
    const id = parseObject(value).event_id
    if (typeof id === 'string' && id) socket.send(JSON.stringify({ ack: id }))
    return
  }
  const event = parsed.data
  const body = event.body
  const bodyResult = body.event === 'keepalive' ? TuiTuiKeepaliveSchema.safeParse(body) : body.event === 'group_chat' ? TuiTuiGroupChatSchema.safeParse(body) : { success: false as const }
  const eventId = event.event_id
  const receiptKey = `tuitui-event:${eventId}`
  const groupIds = config.groups.map(group => group.groupId)
  const mentioned = bodyResult.success && body.event === 'group_chat' ? tuituiTrigger(event, groupIds) : undefined
  const command = mentioned && ctx.tickets && ctx.notify && ctx.config && ctx.triggers ? parseCommand(mentioned.text) : undefined
  const trigger = command ? undefined : mentioned
  const fresh = ctx.atomic(() => {
    if (ctx.state.get(receiptKey)) return false
    const status = body.event === 'keepalive' ? 'keepalive' : command ? 'command' : trigger ? 'received' : 'ignored'
    ctx.state.set(receiptKey, { eventId, groupId: groupIdOf(event), messageId: eventMessageIdOf(event), senderId: senderIdOf(event), status,
      ...command ? { command: command.name } : {},
      ...body.event === 'keepalive' || trigger || command ? {} : { reason: bodyResult.success ? ignoredReason(event, groupIds) : 'invalid_or_unsupported_body' }, at: new Date().toISOString() })
    if (trigger) stash(ctx, trigger)
    if (command && mentioned) {
      const text = runCommand(ctx as CommandContext, mentioned.actor.id, command)
      ctx.notify!({ id: key('tuitui-command', eventId), channel: mentioned.channel!, kind: 'notice', text })
    }
    return true
  })
  socket.send(JSON.stringify({ ack: eventId }))
  if (fresh && trigger) {
    await drain(ctx, [trigger.id])
    // Each new message also retries what an earlier failed hand-off left in the inbox.
    await drain(ctx).catch(() => 0)
  }
}

const wait = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return }
  const timer = setTimeout(resolve, ms)
  const abort = () => { clearTimeout(timer); reject(signal.reason) }
  signal.addEventListener('abort', abort, { once: true })
})
const defaultSocket: TuiTuiSocketFactory = url => new WebSocket(url) as unknown as TuiTuiSocket

export async function runTuiTui(ctx: SourceContext, signal: AbortSignal, factory: TuiTuiSocketFactory = defaultSocket): Promise<void> {
  let backoff = 1_000
  while (!signal.aborted) {
    const config = ctx.config<TuiTuiConfig>(SOURCE)
    if (!config) {
      ctx.report('websocket', health('paused', 'sourceOff'))
      await wait(5_000, signal).catch(() => {})
      continue
    }
    if (!config.appid || !secretOf(config)) {
      ctx.report('websocket', { state: 'error', detail: `Missing appid or ${config.secretEnv}`, at: new Date().toISOString() })
      await wait(30_000, signal).catch(() => {})
      continue
    }
    let socket: TuiTuiSocket | undefined
    try {
      ctx.report('websocket', { state: 'starting', detail: 'Connecting to TuiTui', at: new Date().toISOString() })
      socket = factory(websocketUrl(config))
      await new Promise<void>((resolve, reject) => {
        const stop = () => { socket?.close(); reject(signal.reason) }
        signal.addEventListener('abort', stop, { once: true })
        socket!.addEventListener('open', () => resolve())
        socket!.addEventListener('error', () => reject(new Error('TuiTui WebSocket error during connect')))
        socket!.addEventListener('close', () => reject(new Error('TuiTui WebSocket closed during connect')))
      })
      backoff = 1_000
      ctx.report('websocket', { state: 'ready', detail: 'TuiTui WebSocket connected', at: new Date().toISOString() })
      socket.addEventListener('message', event => {
        // The connection outlives the settings: judge each message by the configuration saved now, or a group added in the
        // panel stays unheard until the next reconnect. A Source switched off meanwhile ignores the frame and leaves it unacknowledged.
        const current = ctx.config<TuiTuiConfig>(SOURCE)
        if (!current) return
        void receiveTuiTuiEvent(ctx, socket!, event.data, current).catch(error => ctx.report('websocket', { state: 'error', detail: redactSecret(current, String(error)), at: new Date().toISOString() }))
      })
      await new Promise<void>(resolve => {
        const stop = () => { socket?.close(); resolve() }
        signal.addEventListener('abort', stop, { once: true })
        socket!.addEventListener('close', () => resolve())
        socket!.addEventListener('error', () => resolve())
      })
    } catch (error) {
      if (!signal.aborted) ctx.report('websocket', { state: 'error', detail: redactSecret(config, String(error)), at: new Date().toISOString() })
    } finally {
      socket?.close()
    }
    if (!signal.aborted) await wait(backoff, signal).catch(() => {})
    backoff = Math.min(backoff * 2, 60_000)
  }
}

export const tuituiKind: SourceKind<TuiTuiConfig> = {
  kind: SOURCE,
  defaultEnabled: false,
  title: { zh: '推推', en: 'TuiTui' },
  description: { zh: '通过机器人向推推群发送通知，并维护收消息长连接。', en: 'Sends notifications to TuiTui groups and maintains the inbound connection.' },
  schema: TuiTuiConfigSchema,
  fields: [
    { key: 'appid', type: 'text', label: { zh: '机器人 AppID', en: 'Robot AppID' } },
    { key: 'secretEnv', type: 'text', label: { zh: 'Secret 环境变量名', en: 'Secret environment variable' } },
    { key: 'groups', type: 'rows', label: { zh: '允许发送的群', en: 'Allowed groups' }, columns: [
      { key: 'groupId', type: 'text', label: { zh: '群 ID', en: 'Group ID' } },
      { key: 'name', type: 'text', label: { zh: '名称', en: 'Name' }, optional: true },
    ] },
    { key: 'sendBaseUrl', type: 'text', advanced: true, label: { zh: '发送 API 地址', en: 'Send API base URL' } },
    { key: 'websocketUrl', type: 'text', advanced: true, label: { zh: 'WebSocket 地址', en: 'WebSocket URL' } },
  ],
  health: ['websocket'],
  scope: ({ meta }, config) => {
    const groupId = typeof meta.groupId === 'string' ? meta.groupId : ''
    return config.groups.some(group => group.groupId === groupId) ? { listened: true, observed: false, row: groupId } : { listened: false, reason: 'group_not_configured' }
  },
  policy: {
    unnamed: { person: { zh: '推推用户', en: 'TuiTui user' }, bot: { zh: '推推机器人', en: 'TuiTui bot' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().trim().min(1).max(200), name: z.string().trim().max(100).optional() }).strict())
        .refine(users => new Set(users.map(user => user.id)).size === users.length, 'Duplicate user IDs').default([]),
    }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的推推用户', en: 'TuiTui users who may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '用户 ID / 域账号', en: 'User ID / account' } }, { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
    explicit: { zh: '名单内的人在群里 @ 机器人，总是明确的请求。', en: 'Someone on the list who mentions the bot in a group always makes an explicit request.' },
  },
  channel: {
    allowed: (address, config) => !!address.groupId && config.groups.some(group => group.groupId === address.groupId),
    send: ({ config: readConfig }, message) => {
      const config = readConfig<TuiTuiConfig>(SOURCE)
      if (!config) throw new Error('TuiTui configuration is unavailable')
      // A transport error may quote the request URL, whose query carries the Secret; the Outbox stores the error text.
      return sendTuiTui(config, message).catch((error: unknown) => { throw error instanceof TuiTuiSendError ? error : new TuiTuiSendError(redactSecret(config, String(error))) })
    },
    link: (address): ChannelLink => ({ url: '', label: { zh: `推推群 ${address.groupId ?? ''}`, en: `TuiTui group ${address.groupId ?? ''}` } }),
  },
}


export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(tuituiKind), 'tuitui: source kind')
  ctx.effect(() => {
    const context = sourceContext(ctx.orchestrator, tuituiKind)
    // Messages acknowledged before a crash or a failed hand-off reach the Engine once it is ready.
    void context.ready.then(() => drain(context)).catch(error => context.report('websocket', { state: 'error', detail: `Inbox drain failed: ${String(error)}`, at: new Date().toISOString() }))
    const controller = new AbortController()
    const running = runTuiTui(context, controller.signal)
    return async () => { controller.abort(); await running }
  })
}
