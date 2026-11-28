import { appFetch } from '../http/appFetch';
import type { MessageShortfall } from '../../domain/entities/MessageLimitError';
import type { IMessageBudget } from '../../domain/interfaces';

/**
 * Asks the `send-post` Edge Function whether a post fits the month's WhatsApp
 * message budget (issue #252). The function owns the plan and the count; this
 * only asks, and sends nothing.
 */
export class SendPostMessageBudget implements IMessageBudget {
  constructor(
    private readonly functionUrl: string,
    private readonly authKey: string,
  ) {}

  async shortfall(publisherId: string, followers: number, messagesEach: number): Promise<MessageShortfall | null> {
    const res = await appFetch(this.functionUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.authKey}`,
        apikey: this.authKey,
      },
      body: JSON.stringify({ publisherId, preflight: true, followers, messagesEach }),
    });
    if (res.ok) return null;

    const body = (await res.json().catch(() => null)) as {
      reason?: unknown;
      needed?: unknown;
      remaining?: unknown;
      followers?: unknown;
    } | null;
    if (
      res.status === 429 &&
      body?.reason === 'plan_limit' &&
      Number.isFinite(body.needed) &&
      Number.isFinite(body.remaining)
    ) {
      return {
        needed: Number(body.needed),
        remaining: Number(body.remaining),
        followers: Number.isFinite(body.followers) ? Number(body.followers) : followers,
      };
    }
    throw new Error(`send-post budget check failed (${res.status})`);
  }
}
