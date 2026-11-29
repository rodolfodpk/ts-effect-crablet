# ADR-0057: A message from another product runs a command, once

## Status

**Proposed** (2026-11-29). Nothing built. The consuming side of "products integrate only by message" (the monorepo guide, rule 3), which the
`@crablet/app` plan named as a gap ("Crablet has no inbox").

## Context

Product A publishes through its outbox; product B receives the message from a broker (or over HTTP) and runs one of its commands. The publishing side
is the framework's: topics, publishers, at-least-once delivery, and an `eventId` (a uuidv7) that is the same on every republish (ADR-0036). The
receiving side is the application's own code today. Read from the code, what that code has to get right, and what the framework already does for it:

1. **Not doing the work twice.** Delivery is at least once, so B sees a message again after a crash, a timeout, or a broker redelivery. **Already
   solved by the command**, not by anything new: every command a client can repeat declares `idempotentBy` (ADR-0034), a query on its own events or
   `byModel()`, checked again atomically in the append. A redelivered message whose command input carries the same key answers `idempotent` with the
   earlier write's marker; another message under the same key is refused with `IdempotencyMismatch` (`repeat-postgres.test.ts`). Automations rely
   on exactly this for their own redeliveries (ADR-0023: `idempotentBy` required, `automationScenario(...).redeliver()`).
   - The key is the **business** id the message carries (a `walletId`, a `depositId`), not the transport's message id. An integration event that has
     no business id of its own is rare. Keying on A's `eventId` would make B's domain events carry a tag about A's transport.
2. **Reading the message.** Its payload is A's integration schema, which B decodes; a message B cannot read is not a transient failure.
3. **When to acknowledge.** Only after the command's transaction has committed, and only for an outcome that will not change by retrying.
   ADR-0056 already names the outcomes: `created`, `idempotent` and `rejected` (a business answer: B's rules refuse it) will be the same next time;
   `conflict` and `error` (a fault) may not.
4. **A message that never passes.** One that cannot be decoded, or keeps failing, must not block the ones after it for ever, nor be dropped silently.
5. **Following it across products.** A's correlation id, and which message caused B's events. ADR-0051 gives both a place without new machinery:
   `withCorrelationId` (a uuid) and `withMetadata({ source, messageId })` on B's events. Causation (`causedBy`) is only from a stored event of the same
   log, so it does not apply.
6. **Order.** The outbox delivers in log order, and a broker partition keeps it; a consumer that runs messages concurrently does not. B's command
   decides on B's state, so order matters only where B's rules depend on A's sequence; then the consumer keeps one partition per key.

Points 1 and 5 need nothing new. Points 2, 3 and 4 are the same small loop in every consumer, and each is easy to get wrong in the same way (acknowledge
before the commit; retry a decode failure for ever; treat a business refusal as a fault).

## Options

**(a) No framework code: a guide.** A page "consume another product's messages" with the loop written once in an example (decode, run the command
under the message's correlation and metadata, acknowledge by outcome, dead-letter a message that cannot be read), and the rule that the command's
`idempotentBy` keys on the message's business id. Nothing to maintain; every application copies it.

**(b) A transport-free handler** (a new `@crablet/inbox`, or a module of `@crablet/commands`), modelled on `defineAutomation`: a message schema,
a function from the decoded message to a command input, and the command, which must declare `idempotentBy` (refused when built, as ADR-0023 does for
automations).

```ts
// a sketch: the names are illustrative, the course has no RegisterStudent today
const OnWalletOpened = defineInbox("wallet.WalletOpened", WalletOpenedMessage, RegisterStudent, (m) => ({ studentId: m.walletId, name: m.owner }));
// in the application's broker loop:
const verdict = yield* OnWalletOpened.handle({ payload, messageId, correlationId }); // "ack" | "retry" | "dead-letter", and the command's outcome
```

`handle` decodes (a failure is `dead-letter`), runs the command through the `CommandExecutor` with `withCorrelationId` and
`withMetadata({ source, messageId })`, and maps the ADR-0056 outcome: `created`, `idempotent`, `rejected` → `ack`; `mismatch` → `dead-letter` (the
same business key with other content: A changed a message it had already sent, or the key is too broad); `conflict`, `error` → `retry`. The
application keeps its broker client, its acknowledgement and its retry policy; the framework owns the decision. A scenario helper
(`inboxScenario(...).given(...).when(message).redeliver()`) tests it with no database, as `automationScenario` does.

**(c) An inbox table or event keyed by the message id**, appended in the command's transaction (`crablet.MessageReceived`, tagged `message_id`), so a
command with no `idempotentBy` is deduplicated too. It duplicates what `idempotentBy` already guarantees, adds a migration and a framework event to
every consumed message, and dedupes by the transport's id, which does not catch the same business request sent twice under two ids.

**(d) A broker-specific consumer** (Kafka, SQS) in the framework. It would own polling, partitions and acknowledgement, and tie a package to a client
library; the outbox deliberately stops at the `OutboxPublisher` interface for the same reason.

## Recommendation

**(b)**, with the guide of (a) written around it. It is the automation's shape with a trigger from outside the log, reuses the two decisions already
made (ADR-0034 for repeats, ADR-0056 for outcomes) and adds one concept for the application, whose broker code stays its own. (c) only if a real
integration has messages without a business key; (d) not, for the outbox's reason.

## Before accepting

- A real pair of products to try it on: the wallet publishing an event, and the course consuming it into a command (the course has none that a wallet
  event would drive today, so the test pair needs one, or a better-suited pair), through a broker
  stand-in in a test (two databases, one process), redelivery included.
- Whether `mismatch` is `dead-letter` or `ack`-and-log: it depends on whether A can ever resend a message with other content under one key (an
  outbox republish cannot: the event is immutable; a hand-built message can).
- Where the message schema lives (the `contracts/` folder of the monorepo guide is optional today), and whether B's decoding uses the event
  evolution rules of ADR-0017 for A's schema.
