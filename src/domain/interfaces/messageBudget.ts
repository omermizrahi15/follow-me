import type { MessageShortfall } from '../entities/MessageLimitError';

/**
 * Whether a post fits the publisher's WhatsApp message budget for the month.
 * The server decides; this only asks it, so the publisher hears BEFORE anything
 * is uploaded or sent.
 */
export interface IMessageBudget {
  /** Null when the post fits (or no budget applies); otherwise what is missing. */
  shortfall(publisherId: string, followers: number, messagesEach: number): Promise<MessageShortfall | null>;
}
