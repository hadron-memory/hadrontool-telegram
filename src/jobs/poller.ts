/**
 * The getUpdates poll worker — one long-poll loop per active connection.
 *
 * DELIVERY SEMANTICS (spec 042, hardened by the PR #591 reviews): calling
 * getUpdates with offset N confirms every update below N to Telegram, which
 * deletes them server-side — the tool is the LAST STOP. So the cursor
 * (Connection.lastUpdateId) advances only after the update's event is
 * durably with core (forwarder returned true) or needed no delivery (skips).
 * A failed forward leaves the cursor put and the batch is re-fetched next
 * cycle — Telegram's 24h server-side queue is the durable retry buffer.
 * Bounded retries per head-of-line update (DEAD_LETTER_AFTER) keep one
 * poison event from wedging the whole stream: after N failed cycles it is
 * logged loudly and skipped.
 *
 * The worker is Hadron-blind like everything here: it normalizes updates and
 * hands them to the forwarder; core owns bindings, users, and chat nodes.
 */
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { withConnection } from '../connectionCall.js';
import type { Db } from '../db.js';
import { ConnectionNotFoundError, ConnectionUnauthorizedError } from '../errors.js';
import type { EventForwarder, EventSender, TelegramEvent } from '../events/forwarder.js';
import { logError, logInfo } from '../logger.js';
import type { TelegramProvider, TgMessage, TgUpdate } from '../providers/botapi/types.js';

/** Failed forward attempts for a head-of-line update before it is dead-lettered. */
const DEAD_LETTER_AFTER = 5;

/** Pause between drain cycles after an error (provider or forwarder). */
const ERROR_BACKOFF_MS = 5_000;

/** How often the reconciler diffs running loops against the connections table. */
const RECONCILE_INTERVAL_MS = 15_000;

/** How long a poll lease holds before another instance may claim it (#1 F3). */
export const LEASE_MS = 60_000;

/** Lease renewal cadence — comfortably inside LEASE_MS (pinned by relation in the lease tests). */
export const LEASE_RENEW_MS = 20_000;

/** Lease timing, injectable so the tests can exercise renewal without waiting 20 s. */
export interface LeaseTiming {
  leaseMs: number;
  renewMs: number;
}

/**
 * Claim the connection's poll lease for this instance (#1 F3): a guarded
 * updateMany that succeeds only when the lease is unowned, already ours, or
 * expired — so two instances reconciling concurrently converge on one owner
 * (the row lock serializes them; the loser's WHERE no longer matches).
 * A NULL expiry counts as claimable defense (both columns are only ever
 * written together, so such a row is corruption or hand-edited — never a
 * live lease worth protecting).
 */
export async function claimPollLease(
  db: Db,
  connectionId: string,
  owner: string,
  leaseMs: number = LEASE_MS,
): Promise<boolean> {
  const now = new Date();
  const res = await db.connection.updateMany({
    where: {
      id: connectionId,
      OR: [
        { pollLeaseOwner: null },
        { pollLeaseOwner: owner },
        { pollLeaseExpiresAt: { lt: now } },
        { pollLeaseExpiresAt: null },
      ],
    },
    data: { pollLeaseOwner: owner, pollLeaseExpiresAt: new Date(now.getTime() + leaseMs) },
  });
  return res.count === 1;
}

/**
 * Renew our own lease (never steals a live lease held by another instance —
 * the WHERE pins the owner, pinned by its own test).
 */
export async function renewPollLease(
  db: Db,
  connectionId: string,
  owner: string,
  leaseMs: number = LEASE_MS,
): Promise<boolean> {
  const res = await db.connection.updateMany({
    where: { id: connectionId, pollLeaseOwner: owner },
    data: { pollLeaseExpiresAt: new Date(Date.now() + leaseMs) },
  });
  return res.count === 1;
}

/**
 * Release the lease when our loop stops — guarded on still owning it, so it
 * is a no-op after a takeover or a previous release, and a failed release
 * only logs (the expiry is the backstop).
 */
export async function releasePollLease(db: Db, connectionId: string, owner: string): Promise<void> {
  await db.connection
    .updateMany({
      where: { id: connectionId, pollLeaseOwner: owner },
      data: { pollLeaseOwner: null, pollLeaseExpiresAt: null },
    })
    .catch((err) => logError(`failed to release poll lease for connection ${connectionId}`, err));
}

/** Head-of-line failure tracking, per connection. */
const failures = new Map<string, { updateId: number; count: number }>();

/** Reset module state (tests). */
export function clearPollerState(): void {
  failures.clear();
}

/** Build the normalized sender. */
function sender(from: NonNullable<TgMessage['from']>): EventSender {
  return {
    telegramUserId: String(from.id),
    username: from.username ?? null,
    displayName: [from.first_name, from.last_name].filter(Boolean).join(' '),
    isBot: from.is_bot,
  };
}

/**
 * Normalize one update to its event, or null when it needs no delivery:
 * non-message updates, channel posts (v1), and bot-authored messages (which
 * the Bot API mostly withholds anyway — belt and suspenders for loop safety).
 */
export function eventForUpdate(connectionId: string, update: TgUpdate): TelegramEvent | null {
  const msg = update.message;
  if (!msg || !msg.from) return null;
  if (msg.from.is_bot) return null;
  if (msg.chat.type === 'channel') return null;

  const text = msg.text ?? '';
  if (msg.chat.type === 'private' && /^\/start(\s|$)/.test(text)) {
    return {
      event: 'telegram.start',
      eventId: String(update.update_id),
      connectionId,
      chatId: String(msg.chat.id),
      from: sender(msg.from),
      payload: text.split(/\s+/)[1] ?? '',
    };
  }
  return {
    event: 'telegram.message.received',
    eventId: String(update.update_id),
    connectionId,
    chatId: String(msg.chat.id),
    messageThreadId: msg.message_thread_id ?? null,
    kind: msg.chat.type === 'private' ? 'dm' : 'group',
    from: sender(msg.from),
    messageId: msg.message_id,
    replyToMessageId: msg.reply_to_message?.message_id ?? null,
    text,
    receivedAt: new Date(msg.date * 1000).toISOString(),
  };
}

/**
 * One drain cycle for one connection: fetch a batch from the current cursor
 * and process it in order. Returns 'stopped' when the loop should end (the
 * connection is gone, disabled, or its token died — or, when leaseOwner is
 * passed, the fenced cursor write found the lease lost or the cursor already
 * past the update), 'error' for a transient failure (back off, retry), 'ok'
 * otherwise. The unfenced else-branch exists for non-leased callers only
 * (direct use and the tests); the poll worker always passes its lease owner.
 */
export async function drainOnce(
  db: Db,
  provider: TelegramProvider,
  forward: EventForwarder,
  connectionId: string,
  leaseOwner?: string,
): Promise<'ok' | 'error' | 'stopped'> {
  const connection = await db.connection.findUnique({ where: { id: connectionId } });
  if (!connection || connection.deletedAt || connection.status !== 'ACTIVE' || !connection.pollingEnabled) {
    return 'stopped';
  }

  let updates: TgUpdate[];
  try {
    updates = await withConnection(db, connectionId, undefined, (token) =>
      provider.getUpdates(token, Number(connection.lastUpdateId) + 1, config.pollTimeoutS),
    );
  } catch (err) {
    if (err instanceof ConnectionNotFoundError || err instanceof ConnectionUnauthorizedError) {
      // withConnection already marked the dead token; a 409 (competing
      // poller / webhook set) maps to provider_unavailable → 'error'.
      logError(`poll loop for connection ${connectionId} stopping: ${(err as Error).message}`);
      return 'stopped';
    }
    logError(`getUpdates failed for connection ${connectionId} (will retry)`, err);
    return 'error';
  }

  for (const update of [...updates].sort((a, b) => a.update_id - b.update_id)) {
    const event = eventForUpdate(connectionId, update);
    let handled = true;
    if (event) handled = await forward(event);

    if (!handled) {
      const f = failures.get(connectionId);
      const count = f?.updateId === update.update_id ? f.count + 1 : 1;
      failures.set(connectionId, { updateId: update.update_id, count });
      if (count < DEAD_LETTER_AFTER) {
        // Leave the cursor put — this batch re-fetches next cycle.
        return 'error';
      }
      logError(
        `DEAD-LETTER: dropping update ${update.update_id} for connection ${connectionId} after ${count} failed deliveries: ${JSON.stringify(event)}`,
      );
    }
    failures.delete(connectionId);
    // Advancing the cursor is what confirms the update to Telegram — only
    // after durable handling (or a deliberate skip / dead-letter). When the
    // caller holds the poll lease, the write is FENCED on still owning it
    // and on the cursor not having moved past this update: a stale loop that
    // lost its lease (or a survivor that already advanced the cursor)
    // confirms nothing, and stops instead.
    if (leaseOwner) {
      const fenced = await db.connection.updateMany({
        where: {
          id: connectionId,
          pollLeaseOwner: leaseOwner,
          lastUpdateId: { lt: BigInt(update.update_id) },
        },
        data: { lastUpdateId: BigInt(update.update_id) },
      });
      if (fenced.count === 0) {
        // Which guard refused matters to the operator reading the log: a
        // lost lease is a takeover, a cursor already past is a successor
        // that got there first. One read on this rare path buys the answer.
        const row = await db.connection.findUnique({
          where: { id: connectionId },
          select: { pollLeaseOwner: true, lastUpdateId: true },
        });
        const cause = row?.pollLeaseOwner !== leaseOwner ? 'lease no longer ours' : 'cursor already past this update';
        logInfo(
          `fenced cursor write refused for connection ${connectionId} update ${update.update_id} ` +
            `(cursor ${row?.lastUpdateId ?? 'gone'}): ${cause}`,
        );
        return 'stopped';
      }
    } else {
      await db.connection.update({
        where: { id: connectionId },
        data: { lastUpdateId: BigInt(update.update_id) },
      });
    }
  }
  return 'ok';
}

/** Sleep helper. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Start the worker: a reconciler tick keeps one drain loop per active
 * connection (new connections picked up within RECONCILE_INTERVAL_MS;
 * deleted/disabled ones stop themselves on their next cycle).
 *
 * #1 F3: one loop per connection is enforced at the DATABASE, not the
 * process — the reconciler starts a loop only after claiming the
 * connection's poll lease, the loop renews it on its own timer, and a dead
 * instance's lease expires (LEASE_MS) for a survivor to claim. Without this,
 * scale-out or an overlapping rolling deploy ran competing getUpdates loops
 * and Telegram answered the second long poll with a 409. In-process,
 * reconciles are serialized (the claim sequence straddles an await) and the
 * cursor write is fenced on lease ownership, so a loop that lost its lease
 * confirms nothing to Telegram.
 */
export function startPollWorker(
  db: Db,
  provider: TelegramProvider,
  forward: EventForwarder,
  timing: LeaseTiming = { leaseMs: LEASE_MS, renewMs: LEASE_RENEW_MS },
): { stop: () => void; reconcileNow: () => Promise<void> } {
  const running = new Set<string>();
  let stopped = false;
  /** Identifies this worker instance as the lease owner in the connections table. */
  const instanceId = randomUUID();

  async function loop(connectionId: string): Promise<void> {
    let leaseHeld = true;
    // Renew independently of cycle time: a slow batch (or a long poll) must
    // not let the lease lapse and hand the loop to another instance. A
    // renewal we cannot confirm — answered "not ours" OR failed — withdraws
    // the loop: better a 15 s reconcile gap than two pollers on one bot.
    const renewTimer = setInterval(() => {
      void renewPollLease(db, connectionId, instanceId, timing.leaseMs)
        .then((renewed) => {
          if (!renewed) {
            leaseHeld = false;
            logInfo(`poll lease for connection ${connectionId} no longer ours — stopping the loop`);
          }
        })
        .catch((err) => {
          leaseHeld = false;
          logError(`poll lease renewal failed for connection ${connectionId} — stopping the loop`, err);
        });
    }, timing.renewMs);
    renewTimer.unref();
    try {
      while (!stopped && leaseHeld) {
        let outcome: 'ok' | 'error' | 'stopped';
        try {
          outcome = await drainOnce(db, provider, forward, connectionId, instanceId);
        } catch (err) {
          logError(`drain cycle crashed for connection ${connectionId}`, err);
          outcome = 'error';
        }
        if (outcome === 'stopped') break;
        // 'ok' cycles back immediately — getUpdates itself long-polls.
        if (outcome === 'error') await sleep(ERROR_BACKOFF_MS);
      }
    } finally {
      clearInterval(renewTimer);
      // Release BEFORE clearing `running`: the release is awaited, so a
      // reconcile landing in that window would otherwise see the connection
      // as not-running, re-claim the still-held lease (already-ours) and
      // start a new loop — whose lease this release then clears underneath
      // it, leaving an unowned poller (or two, cross-instance). Ordering the
      // delete last keeps the whole release window covered by `running`.
      // Crash semantics are unchanged — a killed process runs no finally,
      // and the expiry stays the backstop. The release is guarded on still
      // owning it, so after a takeover this is a no-op.
      await releasePollLease(db, connectionId, instanceId);
      running.delete(connectionId);
    }
  }

  async function doReconcile(): Promise<void> {
    const connections = await db.connection.findMany({
      where: { deletedAt: null, status: 'ACTIVE', pollingEnabled: true },
      select: { id: true },
    });
    for (const { id } of connections) {
      if (running.has(id)) continue;
      let claimed = false;
      try {
        claimed = await claimPollLease(db, id, instanceId, timing.leaseMs);
      } catch (err) {
        logError(`poll lease claim failed for connection ${id}`, err);
        continue;
      }
      if (!claimed) continue; // another live instance owns this loop
      running.add(id);
      void loop(id);
    }
  }

  // Serialize reconciles in-process: the running.has → claim → running.add
  // sequence straddles an await, so two overlapping reconciles would both
  // claim (already-ours) and both start loops for one connection. A tick
  // that lands while a reconcile is in flight joins it instead of racing it.
  let reconcileInFlight: Promise<void> | null = null;
  function reconcile(): Promise<void> {
    if (reconcileInFlight) return reconcileInFlight;
    reconcileInFlight = doReconcile()
      .catch((err) => logError('poll reconciler failed', err))
      .finally(() => {
        reconcileInFlight = null;
      });
    return reconcileInFlight;
  }

  const timer = setInterval(() => {
    void reconcile();
  }, RECONCILE_INTERVAL_MS);
  void reconcile();
  logInfo('poll worker started');

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    /** Run one reconcile immediately (also the test handle for lease tests). */
    reconcileNow: () => reconcile(),
  };
}
