# Notes

Notes for the review: how to run the new version, how it works, what was measured before and after, the decisions behind it, its limits and the sources used. The README is left exactly as it was handed out, as the original assignment; everything that changed is described here.

## How to run it

The README's "Run it" steps still apply, with the differences below.

Parts of the README describe the original starter and no longer match the code:
- "The application does not use RabbitMQ today", in the stack description and in the environment table.
- The send endpoint, described as sending the campaign to every subscriber, and its example that ends with `"status":"sent"` about two minutes later.
- The error codes, listed as only 400, 404 or 409. A send can now also answer 500.

The differences:

- **Migrations:** `npm run db:migrate` now also adds the `attempts` and `last_error` columns to `campaigns`.
- **A worker:** start one in a second terminal with `npm run worker`.
  - A send waits in RabbitMQ until a worker takes it.
  - Several workers can run at once.
  - Ctrl+C or SIGTERM stops a worker after its current email, and the next worker continues the send.
- **Starting a send:** `POST /api/campaigns/:id/send` answers `202 Accepted` right away, with the campaign, a `statusUrl` and a `Location` header.
  - It answers 409 when the campaign isn't a draft.
  - It answers 500 when RabbitMQ can't be reached; the campaign then stays a draft.
- **Following a send:** `GET /api/campaigns/:id` shows `status`, `sentCount`, `attempts` and `lastError`.

| Status | Meaning |
|---|---|
| `draft` | Not sent yet. Only a draft can be sent |
| `pending` | Waiting for a worker, or for a retry after a temporary error |
| `processing` | A worker is sending it |
| `completed` | Every subscriber got the email |
| `failed` | Given up: after a permanent error, when the last allowed attempt fails, or when a redelivery goes over the attempt limit. `lastError` says why |

New settings, already in `.env.example`. The code has the same defaults:

| Variable | Default | Purpose |
|---|---|---|
| `RABBITMQ_HOST` | `127.0.0.1` | RabbitMQ host for the API and the worker |
| `SEND_MAX_ATTEMPTS` | `5` | Attempts per send before it ends `failed` |
| `SEND_RETRY_BASE_MS` | `10000` | Wait before the first retry. It doubles with each attempt: 10, 20, 40, 80 s |

The existing `RABBITMQ_USER`, `RABBITMQ_PASSWORD` and `RABBITMQ_PORT` are now used by the API and the worker too.

The RabbitMQ UI shows three queues:
- `campaign.send`: sends waiting for a worker
- `campaign.send.retry`: sends waiting for a retry
- `campaign.send.dlq`: sends that were given up

## How it works

1. **Request.** `POST /send` answers 404 for an unknown campaign and 409 unless it is a draft. A conditional update then moves the campaign from `draft` to `pending`, so a double click queues it only once.
2. **Publish.** The API sends `{"campaignId": n}` to `campaign.send` as a persistent message and waits for RabbitMQ's confirm before it answers 202. If the publish fails, the campaign goes back to `draft`.
3. **Claim.** A worker takes the message; it uses manual acks and `prefetch(1)`. In a transaction that locks the row, it sets the campaign to `processing` and adds one to `attempts`. That number marks the owner of this attempt.
4. **Send.** The worker sends only to subscribers without a `deliveries` row for this campaign, and writes a row after each email, so a repeated attempt continues where the last one stopped. Before each email it checks that it still owns the send and that no shutdown is pending.
5. **Finish.**
   - **Success:** it marks the campaign `completed`, then acks.
   - **Temporary error:** it sets `pending`, publishes a retry and acks.
   - **Permanent error, or the last attempt failed:** it sets `failed`, and the message goes to the dead-letter queue.
6. **Follow.** The editor checks progress with `GET /api/campaigns/:id`.

## Before and after

**Environment:**
- Node v24.21.0. The README specifies Node 22; the app ran unchanged.
- npm 11.19.0
- Docker 29.8.2 with Compose v5.6.0
- MySQL 8.4.13, RabbitMQ 4.4.1, Mailpit v1.33.0

### Baseline: the starter as received (2026-11-26 and 27)

Two full sends to 1,000 subscribers, with the default `MAIL_DELAY_MS=100`:

- **The request was slow.** It kept the client waiting **1 min 48.318 s** (timed once). From first to last email took 107.4 s and 108.1 s.
- **The counts were exact.** Both runs gave 1,000 emails to 1,000 recipients, and 1,000 delivery rows for 1,000 subscribers. Sending again answered 409.
- **About 108 ms per email.** That is the 100 ms delay plus about 8 ms of SMTP and database work. The README reports ~104 s, so this machine is about 4% slower.
- **The proxy would always cut it.** With the production proxy's 30-second limit, the request would be cut after about 277 emails. For 1,000 subscribers, whoever clicks Send always gets an error.

### Final check: the finished version, from a clean database (2026-11-27)

First `npm run db:reset`, then an emptied Mailpit and purged queues. After that, every check ran on a new campaign sent to the same 1,000 subscribers.

| Check | Result |
|---|---|
| Starting a send | `202 Accepted` in 0.006–0.26 s, instead of 108 s. `status` is `pending`, with a `statusUrl` |
| Sending again / unknown id | 409 / 404 |
| Two sends of one campaign at once | One 202, one 409, and one queued message |
| RabbitMQ stopped, then started | 500, and the campaign stayed a draft. After the restart, the same API process answered 202 |
| Worker started with three sends queued | It took them one at a time (2 ready, 1 unacked), in 110.5, 109.9 and 109.4 s. Each: 1,000 / 1,000 |
| Following a send | `processing`, with `sentCount` rising from 86 to 995, then `completed`. Each `GET` took 3–14 ms |
| Send with no worker running | It waited as `pending` (1 ready, 0 consumers) and completed once a worker started |
| Mail server down for about 60 s | Attempt 1 stopped after 142 emails. Retries came after 10, 20 and 40 s, and attempt 4 sent the remaining 858. Result: `completed`, 1,000 / 1,000, `lastError` kept |
| Mail server down for good (`SEND_RETRY_BASE_MS=2000`) | Retries after 2, 4, 8 and 16 s, then `failed` at attempt 5, 30 s after the send. The reason is in `lastError` and the message in the dead-letter queue |
| Every recipient rejected with 550 (a temporary Mailpit with chaos enabled) | `failed` at attempt 1, with no retry |
| A worker that crashes on every attempt (`SEND_MAX_ATTEMPTS=1`) | Killed after 31 emails. The redelivered message ended `failed`: "Attempt 2 is over the limit of 1" |
| `kill -9` mid-send | The message was Ready again at once, and the next worker sent the remaining 850. 1,000 / 1,000, with no repeat |
| Ctrl+C (SIGINT) mid-send | The worker finished email 151 and its row, then exited 0. The next worker sent 849. Exactly 1,000 emails |
| RabbitMQ restarted with a send waiting | The message survived, and the send completed in 107.9 s |

**In total, 11 campaigns.**
- The 8 that should complete each have 1,000 emails to 1,000 recipients and 1,000 delivery rows.
- The 3 failure checks ended `failed`, as designed.
- Mailpit received 8,031 emails, exactly as many as there are delivery rows, so no email was sent twice.

**Also tested during development**, not part of the final rerun. Some of these ran on earlier versions of the code, but the logic they test hasn't changed since:
- **A duplicate message, two workers:** the duplicate was dropped, and the campaign got exactly 1,000 emails.
- **A takeover, two workers:** a redelivered copy arrived while the first worker was still sending. The second worker took over and the first stopped at its next email: 1,001 emails to 1,000 recipients, so one repeat.
- **A replaced attempt:** an attempt that had been taken over could not record a retry or a failure.
- **SIGTERM mid-send:** it behaved like Ctrl+C.
- **A graceful RabbitMQ restart:** a message held unacked during it came back marked `redelivered`.

**How the counts were taken.** The Mailpit count goes by subject, so it counts one campaign only when every campaign has its own subject. The first command needs `jq`.

```bash
# emails in Mailpit for one campaign
curl -s -G http://localhost:8025/api/v1/search --data-urlencode 'query=subject:"<subject>"' | jq .messages_count
# delivery rows and distinct subscribers
docker compose exec mysql mysql -unewsletter -pnewsletter newsletter -e "SELECT COUNT(*), COUNT(DISTINCT subscriber_id) FROM deliveries WHERE campaign_id = <id>"
# what RabbitMQ holds
docker compose exec rabbitmq rabbitmqctl list_queues name messages_ready messages_unacknowledged consumers
```

## Design decisions

- **Status lives on the campaign row.** RabbitMQ has no job status: a queue only knows ready and unacknowledged messages. So `status`, `attempts` and `last_error` are columns of `campaigns`, read by the existing `GET`. A campaign is sent once, so a separate jobs table wasn't needed.
- **One message per campaign.** The message is `{"campaignId": n}`, persistent, on durable queues, and published with confirms. The checks stay in the request, so an unknown id is still a 404 and a sent campaign a 409, before anything is published.
- **Ack after the work.** With manual acks and `prefetch(1)`, a worker holds one message and acks it only when the attempt has ended. A worker that dies therefore gives its message back.
- **Progress in `deliveries`.** A message can be delivered again, so each attempt sends only to subscribers without a row instead of starting over.
- **Ownership through `attempts`.**
  - Each claim takes a new number under a row lock, and only that attempt may change the campaign afterwards.
  - Only a redelivered message may take over a send in `processing`. RabbitMQ guarantees that a first delivery has never been seen before.
  - Without this, two workers could send the same campaign at the same time.
- **Retries through a TTL queue.**
  - A retry message waits in `campaign.send.retry`, which has no consumer, until its `expiration`; RabbitMQ then dead-letters it back to the work queue.
  - The wait doubles from 10 s, with at most 5 attempts, which covers about 2.5 minutes of outage. No plugin is needed.
  - The worker records the retry, publishes it, and only then acks, so a crash can't lose the job.
- **Permanent errors fail at once.** nodemailer marks every 5xx reply except 503 as `err.permanent`, following RFC 5321. Everything else is retried. Retrying a permanent rejection would only fail again.
- **`last_error` stays after a successful retry**, so a completed send still shows what it recovered from.
- **Stopping and connection loss.** SIGINT and SIGTERM let the current email and its row finish, then give the message back. When the connection drops, the API reconnects on its next publish, and the worker exits so that it can be restarted.
- **At least once, not exactly once.** SMTP can't recognise a repeated email, so a crash can repeat the one email in flight. The design keeps that to one, and a graceful stop repeats nothing.

## Limits

Each limit shows its evidence: **tested**, **not tested** (expected from the design or from RabbitMQ's documentation) or **by design** (a fact about the code, not a test result).

| Limit | Evidence |
|---|---|
| A permanent rejection fails the whole campaign: one bad address stops the send for everyone after it. Skipping it would need a schema change, outside the README's scope | **Tested** with every recipient rejected: the send failed at the first email. One bad address in the middle takes the same code path, but wasn't tested separately |
| Every claim uses an attempt, including crashes, takeovers and graceful stops. A long send that is interrupted often can reach the limit of 5 | **Tested:** the outage used 4 attempts. A crash, a Ctrl+C and a takeover each used a second attempt |
| A takeover can repeat the email in flight together with its delivery row, so `sentCount` can read 1,001 | **Tested:** one repeat in the takeover test, with 1,001 emails and 1,001 rows for 1,000 subscribers |
| A crash can repeat the email in flight, if it was sent but its row not yet written. Mailpit then shows 1,001 while the rows stay 1,000 | **Not tested** as such: none of the four `kill -9` tests hit that moment |
| A short retry wait can sit behind a longer one, because RabbitMQ only expires messages at the head of a queue. With one message per campaign this rarely matters | **Not tested** |
| One message holds a whole send. RabbitMQ's 30-minute consumer timeout is reached at about 16,700 subscribers (at 108 ms per email). The channel then closes, the worker exits and the next one continues, using another attempt | **Not tested** |
| An API crash between marking a campaign `pending` and publishing its message leaves it `pending` with no message | **Not tested** |
| A worker crash between recording a retry and publishing it makes the retry happen at once, without the delay | **Not tested** |
| An unclean RabbitMQ crash. Durable queues and persistent messages are meant to survive it | **Not tested:** only graceful restarts were |
| The API has no graceful shutdown, and a second Ctrl+C doesn't force a worker to quit: it always waits for the current email | **By design** |

## With more time

- Record and skip recipients that are rejected for good, instead of failing the whole campaign.
- Split a send into batches of subscribers, one message each. That removes the consumer-timeout limit, and several workers can share one campaign.
- An outbox table, so that marking a campaign `pending` and publishing its message can't drift apart.
- A unique key on `deliveries (campaign_id, subscriber_id)`.
- Let a failed campaign be sent again. It would continue where it stopped.
- Automated integration tests for what was checked by hand here.
- A process manager, or amqplib's opt-in recovery, so that a worker restarts by itself; and graceful shutdown for the API.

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
- Claude Code (AI assistant): helped plan the work, wrote and tested the code, and drafted these notes. Each change was reviewed and approved before it was committed.
