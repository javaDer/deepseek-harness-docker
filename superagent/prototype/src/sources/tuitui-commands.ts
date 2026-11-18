/** TuiTui robot commands: read-only status for listed users, and ticket operations only for a GitLab project's approvers. */
import { latestReport, liveTicket } from '../core/index.ts'
import type { SourceContext } from './host.ts'
import { approversOf, projectOf, type GitlabConfig } from './gitlab.ts'
import { GITLAB_KV, audit, decideApproval, gitlabTicket, type Approval } from './gitlab-records.ts'

export type CommandContext = Pick<SourceContext, 'config' | 'state' | 'tickets' | 'triggers'>
const HELP = ['可用命令：', '/help 查看命令', '/projects 查看可操作的项目', '/task <ticket-id> 查看工单',
  '/retry <ticket-id> 重试失败或阻塞的工单', '/stop <ticket-id> 停止工单', '/approve <ticket-id> 批准交付 Draft MR', '/reject <ticket-id> 拒绝交付'].join('\n')
const OPERATIONS = new Set(['retry', 'stop', 'approve', 'reject'])

/** Parses `/name args` after any leading @mentions; undefined when the text is not a command. */
export function parseCommand(text: string): { name: string; arg: string } | undefined {
  const match = /^(?:@\S+\s+)*\/([a-z]+)(?:\s+(\S+))?/i.exec(text.trim())
  return match ? { name: match[1]!.toLowerCase(), arg: match[2] ?? '' } : undefined
}

const describe = (ctx: CommandContext, id: string): string => {
  const ticket = ctx.tickets.get(id)!
  const record = gitlabTicket(ctx.state, ticket, ctx.triggers.get(ticket.origin.triggerId))
  const approval = ctx.state.get<Approval>(GITLAB_KV.approval(id))
  const report = latestReport(ticket)
  return [`工单 ${id}：${ticket.title}`, `状态：${ticket.ended ? `已结束（${ticket.ended.outcome}）` : report ? report.state : '进行中'}`,
    record ? `项目：${record.projectId}  Pipeline：${record.pipelineId}  SHA：${record.sha.slice(0, 12)}` : '',
    record?.mrUrl ? `Draft MR：${record.mrUrl}` : '', approval ? `审批：${approval.status}（${approval.sha.slice(0, 12)}）` : ''].filter(Boolean).join('\n')
}

/**
 * Runs one command from `sender` and returns the reply text. Operations require the sender to be an approver of the GitLab
 * project the ticket started on; anything else, including tickets that did not start on GitLab, is refused by default.
 */
export function runCommand(ctx: CommandContext, sender: string, command: { name: string; arg: string }): string {
  const config = ctx.config<GitlabConfig>('gitlab')
  const projects = (config?.projects ?? []).filter(project => approversOf(project).includes(sender))
  if (command.name === 'help') return HELP
  if (command.name === 'projects') return projects.length ? `你可操作的项目：${projects.map(project => project.projectId).join(', ')}` : '你没有可操作的 GitLab 项目。'
  if (command.name !== 'task' && !OPERATIONS.has(command.name)) return `未知命令 /${command.name}\n${HELP}`
  const ticket = command.arg ? ctx.tickets.get(command.arg) : undefined
  if (!ticket) return `未找到工单 ${command.arg || '（缺少 ticket-id）'}`
  const record = gitlabTicket(ctx.state, ticket, ctx.triggers.get(ticket.origin.triggerId))
  const project = record && config ? projectOf(config, record.projectId) : undefined
  if (!project || !approversOf(project).includes(sender)) {
    audit(ctx.state, { actor: sender, action: command.name, ticketId: ticket.id, outcome: 'denied' })
    return `无权对工单 ${ticket.id} 执行 /${command.name}。`
  }
  if (command.name === 'task') return describe(ctx, ticket.id)
  try {
    if (command.name === 'stop') ctx.tickets.stop(ticket.id, `TuiTui /stop by ${sender}`)
    else if (command.name === 'retry') ctx.tickets.retry(ticket.id)
    else {
      decideApproval(ctx.state, ticket.id, sender, command.name === 'approve' ? 'approved' : 'rejected')
      // The worker reported blocked while it waited; an approval lets it continue from its worktree.
      if (command.name === 'approve' && liveTicket(ticket) && latestReport(ticket)?.state === 'blocked') ctx.tickets.retry(ticket.id)
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    audit(ctx.state, { actor: sender, action: command.name, ticketId: ticket.id, projectId: record!.projectId, outcome: 'refused', detail: reason })
    return `/${command.name} ${ticket.id} 未执行：${reason}`
  }
  audit(ctx.state, { actor: sender, action: command.name, ticketId: ticket.id, projectId: record!.projectId, outcome: 'done' })
  return `/${command.name} ${ticket.id} 已执行。\n${describe(ctx, ticket.id)}`
}
