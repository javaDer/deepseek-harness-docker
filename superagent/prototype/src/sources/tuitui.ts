/** TuiTui source: durable group delivery and the inbound event subscription, both through the official @qihoo/tuitui-bot-sdk. */
import type { Context } from '@deepseek-ai/cordis'
import { TuituiBotClient, type TuituiEventBody, type TuituiOutboundInteractiveMessage, type TuituiSubscribeOptions, type TuituiSubscription } from '@qihoo/tuitui-bot-sdk'
import { isoTime, key, type ChannelRef, type OutboundMessage, type Trigger } from '../core/index.ts'
import { z } from 'zod'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ChannelLink, SourceKind } from './kind.ts'
import { drain, stash } from './inbox.ts'
import { parseCommand, runCommand, type CommandContext } from './tuitui-commands.ts'

export const inject = ['orchestrator']
export const SOURCE = 'tuitui'
const MAX_TEXT = 50_000
const DEFAULT_SEND_BASE_URL = 'https://im.live.360.cn:8282/robot'
const DEFAULT_WEBSOCKET_URL = 'wss://im.live.360.cn:8282/robot'
// A group without `listen` receives mentions only (the original behavior); `listen: 'all'` also receives messages that do not mention the bot; they reach the Policy as unaddressed (at most inferred) candidates.
const GroupSchema = z.object({ groupId: z.string().trim().min(1), name: z.string().trim().max(80).optional(), listen: z.enum(['mentions', 'all']).optional() }).strict()
type TuiTuiGroup = Pick<z.infer<typeof GroupSchema>, 'groupId' | 'listen'>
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

const secretOf = (config: TuiTuiConfig): string => process.env[config.secretEnv] ?? ''
/** Removes the robot Secret, and any `secret=` or `auth=` query value, from text bound for health reports or logs. */
export const redactSecret = (config: TuiTuiConfig, text: string): string => {
  const secret = secretOf(config)
  const plain = secret ? text.split(secret).join('[redacted]') : text
  return plain.replace(/([?&](?:secret|auth)=)[^&\s"']+/gi, '$1[redacted]')
}
/** The SDK operations this Source uses; tests inject a fake. */
export type TuiTuiClient = Pick<TuituiBotClient, 'im'> & {
  event: { subscribe(options: TuituiSubscribeOptions): Pick<TuituiSubscription, 'unsubscribe'> }
  agent: { contextFromMessage(event: TuituiEventBody): unknown; readonly report: TuiTuiAgentReporter }
}
export type TuiTuiClientFactory = (config: TuiTuiConfig) => TuiTuiClient
// The part of client.agent.report the Source calls; matches the official SDK's TuituiAgentReporter shape.
export interface TuiTuiAgentReporter {
  message_received(context: unknown): void
  llm_input(context: unknown, data: { model: string; prompt: string }): void
  llm_output(context: unknown, data: { assistantTexts?: readonly string[]; thinking?: string; usage?: { input?: number; output?: number; cacheRead?: number; total?: number } }): void
  before_tool_call(context: unknown, data: { toolCallId: string; toolName: string; params?: unknown }): void
  after_tool_call(context: unknown, data: { toolCallId: string; toolName: string; result?: unknown }): void
  agent_end(context: unknown): void
}
// The SDK appends `/message/custom/send` and `/callback/ws` itself; settings saved with the full paths still work.
const defaultClient: TuiTuiClientFactory = config => new TuituiBotClient(config.appid, secretOf(config), {
  apiBaseUrl: config.sendBaseUrl.replace(/\/?(message\/custom\/send)?\/?$/, ''),
  websocketBaseUrl: config.websocketUrl.replace(/\/?(callback\/ws)?\/?$/, ''),
})

/** A send failed at HTTP, business, or partial-target level and should be retried by the Outbox. */
export class TuiTuiSendError extends Error {
  constructor(message: string, readonly code?: number) { super(message) }
}

export async function sendTuiTui(config: TuiTuiConfig, message: OutboundMessage, client: TuiTuiClientFactory = defaultClient): Promise<'sent'> {
  const { groupId, senderId, messageId } = message.channel.address
  if (!groupId) throw new Error('Missing TuiTui group ID')
  // The SDK rejects HTTP and non-zero errcode responses itself; a partial `fails` list is still a success to it.
  const response = await client(config).im.sendText({ to: { groupId }, text: message.text.slice(0, MAX_TEXT), at: senderId ? [senderId] : [], ...messageId ? { referenceMessageId: messageId } : {} })
  if (Array.isArray(response.fails) && response.fails.length > 0) throw new TuiTuiSendError('TuiTui partially failed to deliver the message')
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
const ignoredReason = (event: Record<string, unknown>, groups: readonly TuiTuiGroup[]): string => {
  const group = groupIdOf(event), message = eventMessageIdOf(event), sender = senderIdOf(event)
  if (!group) return 'missing_group_id'
  const configured = groups.find(entry => entry.groupId === group)
  if (!configured) return 'group_not_configured'
  if (configured.listen !== 'all' && !mentionedOf(event)) return 'not_mentioned'
  if (!message) return 'missing_message_id'
  if (!sender) return 'missing_sender_id'
  return 'unsupported_event'
}

/** The `interactive_action` callback from a sent card: which button, which group, and who clicked. */
const interactiveClick = (body: Record<string, unknown>): { name?: string; value?: unknown; groupId?: string; messageId?: string; senderId?: string } | undefined => {
  if (body.event !== 'interactive_action') return undefined
  const data = parseObject(body.data)
  const user = parseObject(data.user ?? data.sender ?? body.user ?? body.sender)
  return {
    name: typeof data.action_name === 'string' ? data.action_name : Array.isArray(data.actions) && data.actions.length && typeof data.actions[0] === 'object' && typeof (data.actions[0] as Record<string, unknown>).name === 'string' ? (data.actions[0] as Record<string, string>).name : undefined,
    value: data.action_value ?? data.value,
    groupId: typeof data.group_id === 'string' ? data.group_id : typeof body.group_id === 'string' ? body.group_id : undefined,
    messageId: typeof data.msgid === 'string' ? data.msgid : undefined,
    senderId: typeof user.account === 'string' ? user.account : typeof user.name === 'string' ? user.name : undefined,
  }
}
/** A text reply contains `/approve <id>` or `/reject <id>`; interactive buttons encode the same command. */
const commandFromClick = (click: { name?: string; value?: unknown }): { name: string; arg: string } | undefined => {
  if (typeof click.value === 'string' && click.value.startsWith('/')) return parseCommand(click.value)
  if (click.name && ['approve', 'reject', 'stop', 'retry'].includes(click.name)) return { name: click.name, arg: typeof click.value === 'string' ? click.value : '' }
  return undefined
}
/** The card sent when a ticket waits for a TuiTui approval: buttons that run the same commands as the text replies. */
export const approvalCard = (ticketId: string, sha: string, expiresAt: string): TuituiOutboundInteractiveMessage => ({
  head: { text: '人工审批', bgcolor: '#3873FA' },
  body: { title: `工单 ${ticketId} 等待审批`, content: `提交 ${sha.slice(0, 12)} 的变更需要人工确认，${expiresAt} 前有效。` },
  footer: [{ text: 'DSH Super Agent', color: '#999999' }],
  action: [
    { text: '批准', name: 'approve', value: `/approve ${ticketId}`, color: '#FFFFFF', bgcolor: '#3873FA' },
    { text: '拒绝', name: 'reject', value: `/reject ${ticketId}`, color: '#FFFFFF', bgcolor: '#FA5151' },
  ],
})
/** The card after a click: no buttons left, only the final state, so it cannot be clicked twice. */
export const settledCard = (title: string, content: string): TuituiOutboundInteractiveMessage =>
  ({ head: { text: title, bgcolor: '#3873FA' }, body: { content } })

/** Sends one interactive card to a group through the SDK. */
export async function sendInteractive(config: TuiTuiConfig, groupId: string, interactive: TuituiOutboundInteractiveMessage,
  client: TuiTuiClientFactory = defaultClient): Promise<string | undefined> {
  const response = await client(config).im.sendInteractive({ to: { groupId }, interactive })
  return typeof response.msgid === 'string' ? response.msgid : undefined
}

export const tuituiChannel = (groupId: string, messageId: string): ChannelRef =>
  ({ source: SOURCE, thread: `tuitui:${groupId}:${messageId}`, address: { groupId, messageId } })
export const tuituiThreadId = (groupId: string, messageId: string, rootId?: string): string =>
  `${groupId}:${rootId || messageId}`
export const tuituiTriggerId = (messageId: string): string => key(SOURCE, messageId)
export function tuituiTrigger(event: Record<string, unknown>, groups: readonly TuiTuiGroup[]): Trigger | undefined {
  const groupId = groupIdOf(event), messageId = eventMessageIdOf(event), senderId = senderIdOf(event)
  const group = groups.find(entry => entry.groupId === groupId)
  const mentioned = mentionedOf(event)
  if (!groupId || !group || !(mentioned || group.listen === 'all') || !messageId || !senderId) return undefined
  const data = dataOf(event)
  const rootId = stringOf(data.root_id, data.rootId, data.reference_msgid, data.referenceMsgid)
  return { id: tuituiTriggerId(messageId), source: SOURCE, threads: [{ source: SOURCE, id: tuituiThreadId(groupId, messageId, rootId) }],
    actor: { source: SOURCE, id: senderId }, human: senderHumanOf(event), ...mentioned ? { addressed: 'mention' as const } : {}, at: timeOf(event), text: messageTextOf(event),
    channel: { ...tuituiChannel(groupId, messageId), address: { ...tuituiChannel(groupId, messageId).address, senderId } }, meta: { groupId, messageId, mentioned, ...(rootId ? { rootId } : {}) } }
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
  const received = bodyResult.success && body.event === 'group_chat' ? tuituiTrigger(event, config.groups) : undefined
  // Only a message that mentions the bot runs a command; plain chat in an `all` group never does.
  const mentioned = received?.addressed === 'mention' ? received : undefined
  const command = mentioned && ctx.tickets && ctx.notify && ctx.config && ctx.triggers ? parseCommand(mentioned.text) : undefined
  const trigger = command ? undefined : received
  // A click on an interactive card carries the same `/approve <id>` command as a text reply.
  const click = ctx.tickets && ctx.notify && ctx.config && ctx.triggers ? interactiveClick(body) : undefined
  const clickCommand = click ? commandFromClick(click) : undefined
  const fresh = ctx.atomic(() => {
    if (ctx.state.get(receiptKey)) return false
    const status = body.event === 'keepalive' ? 'keepalive' : command || clickCommand ? 'command' : trigger ? 'received' : 'ignored'
    ctx.state.set(receiptKey, { eventId, groupId: groupIdOf(event), messageId: eventMessageIdOf(event), senderId: senderIdOf(event), status,
      ...command || clickCommand ? { command: (command ?? clickCommand)!.name } : {},
      ...body.event === 'keepalive' || trigger || command || clickCommand ? {} : { reason: bodyResult.success ? ignoredReason(event, config.groups) : 'invalid_or_unsupported_body' }, at: new Date().toISOString() })
    if (trigger) stash(ctx, trigger)
    if (command && mentioned) {
      const text = runCommand(ctx as CommandContext, mentioned.actor.id, command)
      ctx.notify!({ id: key('tuitui-command', eventId), channel: mentioned.channel!, kind: 'notice', text })
    }
    if (click && clickCommand) {
      const sender = click.senderId ?? 'unknown'
      const text = runCommand(ctx as CommandContext, sender, clickCommand)
      ctx.notify!({ id: key('tuitui-command', eventId), channel: tuituiChannel(click.groupId ?? '', click.messageId ?? eventId), kind: 'notice', text })
      // Best practice: update the clicked card in place, removing the buttons so it cannot be clicked twice.
      if (click.groupId && click.messageId) ctx.state.set(`tuitui-settle:${eventId}`, { groupId: click.groupId, messageId: click.messageId, command: clickCommand.name, sender })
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
const noAck = { send: () => {} }

/** Reports the Source's own steps through client.agent, per the official SDK sample. The Source runs no model itself: a mention fans
 * out to the ticket Engine, so one tool call per received message stands in for the work it queued. */
const reportAgentSteps = (bot: TuiTuiClient, ctx: SourceContext, body: TuituiEventBody, eventId: string): void => {
  if (body.event !== 'group_chat' && body.event !== 'single_chat') return
  try {
    const trigger = ctx.triggers.get(tuituiTriggerId(eventMessageIdOf({ ...body, data: body.data })))
    const agentContext = bot.agent.contextFromMessage(body)
    bot.agent.report.message_received(agentContext)
    const toolName = trigger ? 'tuitui:ticket' : 'tuitui:engine'
    bot.agent.report.before_tool_call(agentContext, { toolCallId: eventId, toolName, params: { text: messageTextOf({ ...body, data: body.data }) } })
    bot.agent.report.after_tool_call(agentContext, { toolCallId: eventId, toolName, result: trigger ? `Trigger ${trigger.id} queued` : 'No trigger queued' })
    bot.agent.report.agent_end(agentContext)
  } catch {
    // Reporting is best-effort; a failure never disturbs the Source.
  }
}

/** Sends an approval card to the ticket's TuiTui group when delivery is blocked on a human approval. */
export function approvalCardPush(config: TuiTuiConfig, ctx: SourceContext, client: TuiTuiClientFactory = defaultClient): void {
  for (const ticket of ctx.tickets.open()) {
    const approval = ctx.state.get<{ status: string; sha: string; expiresAt: string }>(`gitlab-approval:${ticket.id}`)
    if (!approval || approval.status !== 'pending') continue
    if (ctx.state.get(`tuitui-approval-card:${ticket.id}:${approval.sha}`)) continue
    // The group the ticket's origin Trigger came from is the group to ask for the approval.
    const trigger = ctx.triggers.get(ticket.origin.triggerId)
    const groupId = typeof trigger?.channel?.address.groupId === 'string' ? trigger.channel.address.groupId : ''
    if (!groupId || !config.groups.some(group => group.groupId === groupId)) continue
    ctx.state.set(`tuitui-approval-card:${ticket.id}:${approval.sha}`, new Date().toISOString())
    void sendInteractive(config, groupId, approvalCard(ticket.id, approval.sha, approval.expiresAt), client)
      .catch(error => ctx.report('websocket', { state: 'error', detail: redactSecret(config, String(error)), at: new Date().toISOString() }))
  }
}

/**
 * Keeps one SDK subscription open while the Source is on. The SDK acknowledges, deduplicates, heartbeats, and reconnects; a change
 * of appid, Secret, or WebSocket address re-subscribes. The SDK ACKs before onEvent, so the receipt below only deduplicates.
 */
export async function runTuiTui(ctx: SourceContext, signal: AbortSignal, client: TuiTuiClientFactory = defaultClient): Promise<void> {
  let subscription: Pick<TuituiSubscription, 'unsubscribe'> | undefined, identity = ''
  try {
    while (!signal.aborted) {
      const config = ctx.config<TuiTuiConfig>(SOURCE)
      const next = config && config.appid && secretOf(config) ? `${config.appid}\0${secretOf(config)}\0${config.websocketUrl}` : ''
      if (next !== identity) {
        subscription?.unsubscribe(); subscription = undefined; identity = next
        if (!config) ctx.report('websocket', health('paused', 'sourceOff'))
        else if (!next) ctx.report('websocket', { state: 'error', detail: `Missing appid or ${config.secretEnv}`, at: new Date().toISOString() })
        else {
          ctx.report('websocket', { state: 'starting', detail: 'Connecting to TuiTui', at: new Date().toISOString() })
          const bot = client(config)
          subscription = bot.event.subscribe({
            onConnected: () => ctx.report('websocket', { state: 'ready', detail: 'TuiTui WebSocket connected', at: new Date().toISOString() }),
            onError: error => ctx.report('websocket', { state: 'error', detail: redactSecret(config, String(error)), at: new Date().toISOString() }),
            // Judge each event by the configuration saved now, so a group added in the panel is heard without reconnecting.
            onEvent: async body => {
              const current = ctx.config<TuiTuiConfig>(SOURCE)
              if (!current) return
              const data = parseObject((body as Record<string, unknown>).data)
              const eventId = typeof data.msgid === 'string' && data.msgid ? `msg:${data.msgid}` : key('tuitui-event', JSON.stringify(body))
              // Report the Agent's own steps (the ticket's lifecycle) to the TuiTui client, per the official SDK sample.
              reportAgentSteps(bot, ctx, body, eventId)
              await receiveTuiTuiEvent(ctx, noAck, JSON.stringify({ event_id: eventId, header: {}, body }), current)
                .catch(error => ctx.report('websocket', { state: 'error', detail: redactSecret(current, String(error)), at: new Date().toISOString() }))
              // A card click settled by receiveTuiTuiEvent updates the card in place once its command ran.
              const settle = ctx.state.get<{ groupId: string; messageId: string; command: string; sender: string }>(`tuitui-settle:${eventId}`)
              if (settle) {
                ctx.state.set(`tuitui-settle:${eventId}`, undefined)
                void bot.im.modifyInteractive({ to: { groupId: settle.groupId }, messageId: settle.messageId,
                  interactive: settledCard('审批已处理', `/${settle.command} 由 ${settle.sender} 执行完成。`) })
                  .catch(() => {})
              }
            },
          })
        }
      }
      await wait(5_000, signal).catch(() => {})
    }
  } finally {
    subscription?.unsubscribe()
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
      { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [{ value: 'mentions', label: { zh: '仅 @', en: '@ only' } }, { value: 'all', label: { zh: '全部消息', en: 'All' } }] },
    ] },
    { key: 'sendBaseUrl', type: 'text', advanced: true, label: { zh: '发送 API 地址', en: 'Send API base URL' } },
    { key: 'websocketUrl', type: 'text', advanced: true, label: { zh: 'WebSocket 地址', en: 'WebSocket URL' } },
  ],
  health: ['websocket'],
  scope: ({ meta }, config) => {
    const groupId = typeof meta.groupId === 'string' ? meta.groupId : ''
    const group = config.groups.find(entry => entry.groupId === groupId)
    return group ? { listened: true, observed: group.listen === 'all', row: groupId } : { listened: false, reason: 'group_not_configured' }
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
    rows(stored) {
      const config = TuiTuiConfigSchema.parse(stored)
      return config.groups.map(group => ({ id: group.groupId, label: group.name || group.groupId,
        note: group.listen === 'all' ? { zh: '全部消息', en: 'All' } : { zh: '仅 @', en: '@ only' },
        cells: { listedUnaddressed: group.listen === 'all', unlistedAddressed: true, unlistedUnaddressed: group.listen === 'all' } }))
    },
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
