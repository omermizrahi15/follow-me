import { limitsFor } from '../../../src/domain/services/plans.ts';
import { loadPlan, type PlanDb } from './plan.ts';

// deno-lint-ignore no-explicit-any
type SupabaseClient = any;

/** Per-plan limits ship dark: nothing is capped until this is `true` (issue #252). */
export function plansEnforced(env: { get(k: string): string | undefined } = Deno.env): boolean {
  return env.get('ENFORCE_PLAN_LIMITS') === 'true';
}

/** First instant of the current UTC month — what "per month" means for the cap. */
export function monthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/**
 * WhatsApp messages the publisher may still send this month, or null when no
 * budget applies (enforcement off).
 *
 * The plan lookup fails closed (no subscription → nothing allowed). The COUNT
 * fails open: a counter that cannot be read must not silence a paying user's
 * posts, and the same asymmetry already holds for the AI counter.
 */
export async function remainingMessages(
  supabase: SupabaseClient,
  publisherId: string,
  now: Date = new Date(),
  enforced: boolean = plansEnforced(),
): Promise<number | null> {
  if (!enforced) return null;
  const plan = await loadPlan(supabase as PlanDb, publisherId, now);
  const limit = limitsFor(plan).whatsappMessagesPerMonth;
  if (limit === 0) return 0;
  const { count, error } = await supabase
    .from('message_logs')
    .select('id', { count: 'exact', head: true })
    .eq('publisher_id', publisherId)
    .gte('created_at', monthStart(now))
    // Synthetic keys for sends Twilio rejected outright: never billed, never counted.
    .not('message_sid', 'like', 'rejected-%');
  if (error != null) {
    console.error('message budget count failed, not limiting:', error.message);
    return null;
  }
  return Math.max(0, limit - (count ?? 0));
}

export interface Shortfall {
  /** Messages the post needs to reach every follower. */
  needed: number;
  /** Messages the publisher has left this month. */
  remaining: number;
  followers: number;
}

/**
 * Null when the post fits the month's budget, otherwise what was missing.
 *
 * ALL OR NOTHING: a post that cannot reach everyone is not sent to anyone. The
 * alternative — sending to the first few followers and silently dropping the
 * rest — leaves some people with a post others never saw, and the publisher
 * with no idea it happened. `messagesEach` is 1 for a collage and one per photo
 * for the fallback; a null `remaining` means no budget applies.
 */
export function budgetShortfall(
  remaining: number | null,
  followers: number,
  messagesEach: number,
): Shortfall | null {
  if (remaining == null) return null;
  const needed = followers * Math.max(1, messagesEach);
  return needed > remaining ? { needed, remaining, followers } : null;
}

/** Thrown BEFORE anything is saved or sent, so the caller can alert and publish nothing. */
export class PlanLimitError extends Error {
  constructor(readonly shortfall: Shortfall) {
    super(`Not enough WhatsApp messages left this month (${shortfall.remaining} left, ${shortfall.needed} needed)`);
    this.name = 'PlanLimitError';
  }
}

/** The push that tells a publisher their post was held back, and why. */
export function planLimitPushContent(s: Shortfall): { title: string; body: string } {
  const people = `${s.followers} follower${s.followers === 1 ? '' : 's'}`;
  const left = s.remaining <= 0 ? 'you have no messages left this month' : `you have ${s.remaining} message${s.remaining === 1 ? '' : 's'} left this month`;
  return {
    title: "Your post wasn't sent",
    body: `Reaching your ${people} takes ${s.needed} message${s.needed === 1 ? '' : 's'}, but ${left}. Nothing was sent. Upgrade your plan or remove followers, then post again.`,
  };
}

/**
 * Best-effort EARLY check, used to warn the publisher before they are even asked
 * to approve a post that could not be sent. Assumes one message per follower (a
 * collage); `publishBatch` re-checks with the real cost and stays authoritative.
 */
export async function earlyShortfall(
  supabase: SupabaseClient,
  publisherId: string,
  now: Date = new Date(),
  enforced: boolean = plansEnforced(),
): Promise<Shortfall | null> {
  const remaining = await remainingMessages(supabase, publisherId, now, enforced);
  if (remaining == null) return null;
  const { count, error } = await supabase
    .from('subscribers')
    .select('id', { count: 'exact', head: true })
    .eq('publisher_id', publisherId)
    .eq('status', 'active');
  if (error != null) return null;
  return budgetShortfall(remaining, count ?? 0, 1);
}
