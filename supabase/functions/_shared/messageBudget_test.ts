import { assertEquals } from '@std/assert';
import { budgetShortfall, monthStart, planLimitPushContent, plansEnforced, remainingMessages } from './messageBudget.ts';

const NOW = new Date('2026-11-16T12:00:00Z');

/** Fake supabase: `subscriptions` returns `sub`, `message_logs` count returns `sent`. */
// deno-lint-ignore no-explicit-any
function fake(sub: any, sent: number | null): any {
  return {
    from(table: string) {
      if (table === 'subscriptions') {
        return { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: sub, error: null }) }) }) };
      }
      const chain = {
        eq: () => chain,
        gte: () => chain,
        not: () => Promise.resolve(sent == null ? { count: null, error: { message: 'boom' } } : { count: sent, error: null }),
      };
      return { select: () => chain };
    },
  };
}
const PLUS = { entitlement: 'plus', expires_at: '2026-12-01T00:00:00Z', grace_expires_at: null };

Deno.test('monthStart is the first of the UTC month', () => {
  assertEquals(monthStart(NOW), '2026-11-01T00:00:00.000Z');
});

Deno.test('plansEnforced only on the literal string true', () => {
  assertEquals(plansEnforced({ get: () => 'true' }), true);
  assertEquals(plansEnforced({ get: () => '1' }), false);
  assertEquals(plansEnforced({ get: () => undefined }), false);
});

Deno.test('remainingMessages: null (no budget) when enforcement is off', async () => {
  assertEquals(await remainingMessages(fake(null, 0), 'u', NOW, false), null);
});

Deno.test('remainingMessages: no subscription allows nothing', async () => {
  assertEquals(await remainingMessages(fake(null, 0), 'u', NOW, true), 0);
});

Deno.test('remainingMessages: plus gets the limit minus this month\'s sends', async () => {
  assertEquals(await remainingMessages(fake(PLUS, 400), 'u', NOW, true), 600);
  assertEquals(await remainingMessages(fake(PLUS, 5000), 'u', NOW, true), 0);
});

Deno.test('remainingMessages: an unreadable counter does not silence a subscriber', async () => {
  assertEquals(await remainingMessages(fake(PLUS, null), 'u', NOW, true), null);
});

Deno.test('budgetShortfall: null when no budget applies or everyone fits', () => {
  assertEquals(budgetShortfall(null, 30, 1), null);
  assertEquals(budgetShortfall(30, 30, 1), null);
  assertEquals(budgetShortfall(100, 30, 1), null);
});

Deno.test('budgetShortfall: all-or-nothing — one message short blocks the whole post', () => {
  assertEquals(budgetShortfall(29, 30, 1), { needed: 30, remaining: 29, followers: 30 });
  assertEquals(budgetShortfall(0, 5, 1), { needed: 5, remaining: 0, followers: 5 });
});

Deno.test('budgetShortfall: the per-photo fallback costs a message per photo per follower', () => {
  assertEquals(budgetShortfall(20, 5, 4), null);
  assertEquals(budgetShortfall(19, 5, 4), { needed: 20, remaining: 19, followers: 5 });
});

Deno.test('budgetShortfall: a post with no followers always fits', () => {
  assertEquals(budgetShortfall(0, 0, 1), null);
});

Deno.test('planLimitPushContent: says what was blocked and what to do, with numbers', () => {
  const { title, body } = planLimitPushContent({ needed: 40, remaining: 12, followers: 40 });
  assertEquals(title, "Your post wasn't sent");
  assertEquals(body.includes('40'), true);
  assertEquals(body.includes('12'), true);
});

Deno.test('planLimitPushContent: pluralises and handles nothing left', () => {
  assertEquals(planLimitPushContent({ needed: 1, remaining: 0, followers: 1 }).body.includes('1 follower '), true);
  assertEquals(planLimitPushContent({ needed: 3, remaining: 0, followers: 3 }).body.includes('no messages left'), true);
});
