/**
 * The body POSTed to core carries `eventId` (Telegram's decimal
 * `update_id`), which core's ingress dedupes on in preference to its derived
 * content hash. This file points the forwarder at a stubbed fetch; the
 * drop-mode pins in forwarder.test.ts keep CORE_EVENTS_URL unset.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../config.js';
import { forwardEventToCore } from './forwarder.js';
import type { TelegramEvent } from './forwarder.js';

const originalUrl = config.coreEventsUrl;

afterEach(() => {
  config.coreEventsUrl = originalUrl;
  vi.unstubAllGlobals();
});

describe('forwardEventToCore POST body', () => {
  it('POST body carries eventId for both event types', async () => {
    config.coreEventsUrl = 'http://core.test/internal/telegram-events';
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(null, { status: 200 });
    });
    const from = { telegramUserId: '555', username: null, displayName: 'R', isBot: false };
    const start: TelegramEvent = { event: 'telegram.start', eventId: '700', connectionId: 'c', chatId: '555', from, payload: '' };
    const msg: TelegramEvent = {
      event: 'telegram.message.received',
      eventId: '701',
      connectionId: 'c',
      chatId: '555',
      messageThreadId: null,
      kind: 'dm',
      from,
      messageId: 1,
      replyToMessageId: null,
      text: 'hi',
      receivedAt: new Date(0).toISOString(),
    };
    await expect(forwardEventToCore(start)).resolves.toBe(true);
    await expect(forwardEventToCore(msg)).resolves.toBe(true);
    expect(bodies).toMatchObject([
      { event: 'telegram.start', eventId: '700' },
      { event: 'telegram.message.received', eventId: '701' },
    ]);
  });
});
