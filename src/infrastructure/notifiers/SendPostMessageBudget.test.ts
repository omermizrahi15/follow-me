import { SendPostMessageBudget } from './SendPostMessageBudget';

const mockFetch = jest.fn();
(global as unknown as Record<string, unknown>).fetch = mockFetch;

function response(body: unknown, status = 200): unknown {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) };
}

const sut = (): SendPostMessageBudget => new SendPostMessageBudget('https://fn.test/send-post', 'anon');

beforeEach(() => mockFetch.mockReset());

describe('SendPostMessageBudget', () => {
  it('asks send-post to check the budget, without sending anything', async () => {
    mockFetch.mockResolvedValue(response({ ok: true }));
    expect(await sut().shortfall('pub-1', 12, 1)).toBeNull();
    const [url, init] = mockFetch.mock.calls[0] as [string, { method: string; body: string; headers: Record<string, string> }];
    expect(url).toBe('https://fn.test/send-post');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer anon');
    expect(JSON.parse(init.body)).toEqual({ publisherId: 'pub-1', preflight: true, followers: 12, messagesEach: 1 });
  });

  it('turns a plan_limit refusal into the shortfall', async () => {
    mockFetch.mockResolvedValue(
      response({ reason: 'plan_limit', needed: 12, remaining: 5, followers: 12 }, 429),
    );
    expect(await sut().shortfall('pub-1', 12, 1)).toEqual({ needed: 12, remaining: 5, followers: 12 });
  });

  it('throws on any other failure, so the caller can decide not to block', async () => {
    mockFetch.mockResolvedValue(response({ error: 'boom' }, 500));
    await expect(sut().shortfall('pub-1', 12, 1)).rejects.toThrow(/500/);
  });

  it('throws on a 429 that is not a plan limit rather than inventing a shortfall', async () => {
    mockFetch.mockResolvedValue(response({ error: 'slow down' }, 429));
    await expect(sut().shortfall('pub-1', 12, 1)).rejects.toThrow();
  });
});
