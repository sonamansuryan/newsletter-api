# Notes

Working notes for moving campaign sends into a RabbitMQ worker: the baseline, the results after the change, the decisions and their limits, and the sources relied on.

## Phase 0: baseline before any code change

The starter as received, with the default `.env`: 1,000 subscribers and `MAIL_DELAY_MS=100`.

**Environment:**
- Node v24.21.0. The README specifies Node 22; the app ran unchanged.
- npm 11.19.0
- Docker 29.8.2 with Compose v5.6.0
- MySQL 8.4.13, RabbitMQ 4.4.1, Mailpit v1.33.0

| | Run 1 | Run 2 (the reported baseline) |
|---|---|---|
| Campaign | 1, "Baseline 1", 2026-11-26 | 3, "Baseline 2", 2026-11-27 |
| `POST /api/campaigns/:id/send`, timed with `time curl` | not recorded | **1 min 48.318 s** |
| First to last email in Mailpit | 107.4 s | 108.1 s |
| Emails in Mailpit / distinct recipients | 1,000 / 1,000 | 1,000 / 1,000 |
| Delivery rows / distinct subscribers | 1,000 / 1,000 | 1,000 / 1,000 |
| Final status | `sent` | `sent` |
| Sending again | not recorded | HTTP 409 |

Campaign 2 was created but never sent. The counts come from Mailpit's search API and the `deliveries` table, read on 2026-11-27.

## Findings

- **The whole send runs inside the HTTP request.**
  - Run 2 kept the client waiting 108.3 s, about 108 ms per email.
  - That is the 100 ms `MAIL_DELAY_MS` plus about 8 ms of SMTP and database work.
  - The README reports ~104 s, so this machine is about 4% slower.
- **Behind the production proxy, whoever clicks Send always gets an error.**
  - At 108 ms per email, the 30-second limit is reached after about 277 emails.
  - The current list of 1,000 takes 3.6 times that limit.
- **A send that is not interrupted creates no duplicates.** In both runs every subscriber got exactly one email and one delivery row.

## Results after the change

Every check used a new test campaign sent to the same 1,000 subscribers. The counts come from Mailpit and the `deliveries` table.

| Check | Result |
|---|---|
| Starting a send | `POST /api/campaigns/:id/send` answers `202 Accepted` in 0.076 s instead of 108.3 s, with `status: "pending"` and a `statusUrl` |
| Following a send | While it runs, `GET /api/campaigns/:id` shows `processing` with a growing `sentCount`, and answers in 3–14 ms |
| Sending time | The worker still needs 108–110 s per 1,000 emails. The slow work left the request; it did not get faster |
| Mail server down for 60 s | Retries after 10, 20 and 40 s. The send ended `completed` on attempt 4, with 1,000 emails to 1,000 recipients |
| Mail server down for good | `failed` after 5 attempts, the reason in `lastError`, the message in `campaign.send.dlq` |
| Permanent SMTP error (550) | `failed` after 1 attempt, with no retry |
| A worker that crashes on every attempt | With `SEND_MAX_ATTEMPTS=1`, the redelivered message ended `failed` instead of looping |
| Worker killed with `kill -9` | The message was Ready again at once. The next worker continued, and the send ended with 1,000 emails |
| Ctrl+C or SIGTERM during a send | The worker finished its email and exited 0. After two such stops the send ended with exactly 1,000 emails |
| Broker restart with a send waiting | The message survived the restart, and the send completed |
| Two workers, duplicate message | The duplicate was dropped. Exactly 1,000 emails |
| Two workers, takeover after a lost connection | The old worker stopped at its next email. 1,001 emails to 1,000 recipients: one repeat |

## Decisions and trade-offs

- **The campaign row is the job.** RabbitMQ has no job status: a queue only knows ready and unacknowledged messages. So `status`, `attempts` and `last_error` live in MySQL, where `GET /api/campaigns/:id` already reads. A campaign is sent once, so a separate jobs table wasn't needed.
- **One message per campaign.** The message is `{"campaignId": n}`. It is persistent, sits on durable queues and is sent with publisher confirms, so the API answers 202 only once RabbitMQ has it.
- **The checks stay in the request.** An unknown id is still a 404, and a campaign that isn't a draft a 409. Moving a draft to `pending` is a conditional update, so two clicks queue one send.
- **Progress lives in `deliveries`.** Each attempt sends only to subscribers without a delivery row, so a retry or a redelivery continues instead of starting over.
- **Manual acks and `prefetch(1)`.** The worker acks only once a send is finished, so a worker that dies gives its message back. It holds one message at a time.
- **Ownership through `attempts`.**
  - Every claim takes a new number, and only that attempt may change the campaign afterwards. It checks before each email and when it finishes.
  - Only a redelivered message may take over a send in `processing`, because RabbitMQ guarantees that a first delivery has never been seen before.
  - The claim locks the row, so two claims can't interleave.
- **Retries go through a TTL retry queue.**
  - The retry queue has no consumer. Each message carries its own `expiration` and is dead-lettered back to the work queue.
  - The wait doubles: 10, 20, 40 and 80 s, with at most 5 attempts. That covers about 2.5 minutes of outage, and needs no plugin.
  - The worker records the retry, publishes it and only then acks the original, so a crash can't lose the job.
- **The error classes come from nodemailer.** A reply that nodemailer marks `err.permanent` (every 5xx except 503, per RFC 5321) fails the send at once. Everything else is retried.
- **`last_error` stays after a successful retry.** A completed send can still show that it recovered from an error.
- **Shutdown and connection loss.**
  - SIGINT or SIGTERM let the current email and its row finish, leave the campaign `processing` and give the message back.
  - When the connection drops, the API reconnects on its next publish. The worker exits with a non-zero code so it can be restarted.
- **Delivery is at least once.** A crash or a takeover can repeat the one email in flight, while a graceful stop repeats nothing. SMTP has no way to recognise a repeated email, so exactly once isn't possible.

## Limits

- **One invalid recipient stops the whole send.**
  - A permanent SMTP rejection for a single address, such as `550 mailbox unavailable`, ends the campaign as `failed` at that subscriber. The subscribers after it don't get the email.
  - Skipping and recording failed recipients would need a schema change, which is outside the README's scope.
  - Mailpit accepts every address, so this can't happen locally.
- **Every claim counts as an attempt.**
  - `attempts` goes up each time a worker claims the send: a retry after a temporary error, a redelivery after a crash, a takeover by another worker, and a redelivery after a graceful stop during a deploy.
  - A long send that is interrupted several times can therefore reach `SEND_MAX_ATTEMPTS` (default 5) and end `failed`, even without five real errors.
- **Per-message TTL expires only at the head of the retry queue.** A short wait can sit behind a longer one. With one message per campaign, this rarely matters.
- **One message holds the whole send.**
  - RabbitMQ's default consumer timeout is 30 minutes. At about 108 ms per email, a send reaches it at about 16,700 subscribers.
  - The send isn't lost: the channel closes, the worker exits and the next worker continues. But every 30-minute stretch uses an attempt.
- **A crash of the API between marking a campaign `pending` and publishing its message** leaves it `pending` with no message. An outbox table would close this gap.
- **A repeated email also repeats its delivery row**, so `sentCount` can read 1,001.
- **The API has no graceful shutdown**, and a second Ctrl+C doesn't force the worker to quit: it always waits for the current email.

## With more time

- Record and skip recipients that are rejected for good, instead of failing the whole campaign.
- Split a send into batches of subscribers, one message each. That removes the consumer-timeout limit, and several workers can share one campaign.
- An outbox table, so the status change and the publish can't drift apart.
- A unique key on `deliveries (campaign_id, subscriber_id)`.
- Let a failed campaign be sent again. It would continue where it stopped.
- Automated tests for the worker paths that were checked by hand here.
- Run the worker under a process manager, or use amqplib's opt-in recovery, so that it comes back by itself after a lost connection.

## Sources

- [RabbitMQ tutorial 1, "Hello World" (JavaScript)](https://www.rabbitmq.com/tutorials/tutorial-one-javascript)
- [RabbitMQ tutorial 2, "Work Queues" (JavaScript)](https://www.rabbitmq.com/tutorials/tutorial-two-javascript)
- [RabbitMQ: Consumer Acknowledgements and Publisher Confirms](https://www.rabbitmq.com/docs/confirms)
- [RabbitMQ: Dead Letter Exchanges](https://www.rabbitmq.com/docs/dlx)
- [RabbitMQ: Time-To-Live and Expiration](https://www.rabbitmq.com/docs/ttl)
- [RabbitMQ: Consumers, "Delivery Acknowledgement Timeout"](https://www.rabbitmq.com/docs/consumers)
- [RabbitMQ: Reliability Guide, "Data Safety on the Consumer Side"](https://www.rabbitmq.com/docs/reliability#consumer-side): the guarantee behind the redelivered rule
- [amqplib Channel API](https://amqp-node.github.io/amqplib/channel_api.html)
- [amqplib README and changelog](https://github.com/amqp-node/amqplib): `error` listeners on every connection and channel, opt-in recovery, `heartbeat` in version 2
- [nodemailer source](https://github.com/nodemailer/nodemailer), version 10: `err.permanent` and `isPermanentResponseCode`
- [Mailpit chaos](https://mailpit.axllent.org/docs/integration/chaos/) and the [Mailpit API](https://mailpit.axllent.org/docs/api-v1/): simulated SMTP errors and the counting commands
- Claude Code (AI assistant): drafted `IMPLEMENTATION_PLAN.md`, the Phase 0 run-through and this file, and wrote and tested the code of Phases 1–5. Each step was reviewed and approved before it was committed.
