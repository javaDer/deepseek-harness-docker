/** Durable inbox shared by push Sources: a Trigger is stored with its event receipt before the event is acknowledged, and leaves only once the Engine took it. */
import type { Trigger } from '../core/index.ts'
import { family } from '../kv.ts'
import type { SourceContext } from './host.ts'

export const inboxKey = family<Trigger>('integration-inbox:')

/** Stores `trigger` in the caller's transaction, next to the receipt that deduplicates its event. */
export function stash(ctx: Pick<SourceContext, 'state'>, trigger: Trigger): void { ctx.state.set(inboxKey(trigger.id), trigger) }

/**
 * Hands every stashed Trigger (or those of `ids`) to the Engine and removes each once received; the Engine deduplicates by
 * Trigger ID, so a Trigger received before a crash removed its entry is not stored twice. A failed hand-off stays for the next
 * drain without holding back the others, and the first failure is rethrown once all were tried.
 * @returns how many Triggers left the inbox.
 */
export async function drain(ctx: Pick<SourceContext, 'state' | 'receive'>, ids?: readonly string[]): Promise<number> {
  let done = 0, failure: { error: unknown } | undefined
  for (const name of ids ? ids.map(id => inboxKey(id)) : ctx.state.keys(inboxKey)) {
    const trigger = ctx.state.get<Trigger>(name)
    if (!trigger) continue
    try { await ctx.receive(trigger) } catch (error) { failure ??= { error }; continue }
    ctx.state.set(name, undefined)
    done++
  }
  if (failure) throw failure.error
  return done
}
