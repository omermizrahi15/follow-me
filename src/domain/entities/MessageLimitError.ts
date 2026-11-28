/** What a post needs against what the month's plan has left (issue #252). */
export interface MessageShortfall {
  /** Messages needed to reach every follower. */
  readonly needed: number;
  /** Messages the publisher has left this month. */
  readonly remaining: number;
  readonly followers: number;
}

/**
 * Thrown BEFORE a post is uploaded, saved or sent when the plan has too few
 * WhatsApp messages left to reach every follower. All or nothing: a post that
 * reaches some followers and not others is worse than one held back whole.
 */
export class MessageLimitError extends Error {
  constructor(readonly shortfall: MessageShortfall) {
    const people = `${shortfall.followers} follower${shortfall.followers === 1 ? '' : 's'}`;
    const left =
      shortfall.remaining <= 0
        ? 'you have no messages left this month'
        : `you have ${shortfall.remaining} left this month`;
    super(
      `Reaching your ${people} takes ${shortfall.needed} message${shortfall.needed === 1 ? '' : 's'}, but ${left}. ` +
        'Nothing was posted. Upgrade your plan or remove followers, then try again.',
    );
    this.name = 'MessageLimitError';
  }
}
