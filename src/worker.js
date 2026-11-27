require('dotenv').config({ quiet: true });
const { sequelize } = require('./models');
const queue = require('./services/queue');
const campaigns = require('./services/campaigns.service');

function parseCampaignId(content) {
  try {
    const { campaignId } = JSON.parse(content.toString());
    return Number.isInteger(campaignId) && campaignId > 0 ? campaignId : null;
  } catch {
    return null;
  }
}

function describeError(err) {
  return err.code ? `${err.code}: ${err.message}` : err.message;
}

async function handleMessage(channel, msg) {
  const campaignId = parseCampaignId(msg.content);
  if (!campaignId) {
    console.error(`Unreadable message, moving it to ${queue.DEAD_LETTER_QUEUE}:`, msg.content.toString());
    channel.nack(msg, false, false);
    return;
  }

  // RabbitMQ marks a message it hands out again as redelivered. Only such a message may take over a send that
  // another attempt started; a first delivery for a campaign that is being sent is a duplicate.
  const { claimed, campaign } = await campaigns.claimSend(campaignId, { takeOver: msg.fields.redelivered });
  if (!claimed) {
    console.log(`Campaign ${campaignId}: not claimed (${notClaimedReason(campaign)}), message dropped`);
    channel.ack(msg);
    return;
  }

  const attempt = campaign.attempts;
  const { maxAttempts } = queue.retryPolicy;
  if (attempt > maxAttempts) {
    // Earlier attempts stopped without recording a result, for example because the worker crashed each time.
    const lastError = campaign.lastError ? `. Last error: ${campaign.lastError}` : '';
    await giveUp(channel, msg, campaign, `Attempt ${attempt} is over the limit of ${maxAttempts}${lastError}`);
    return;
  }

  const redelivered = msg.fields.redelivered ? ', redelivered' : '';
  console.log(`Campaign ${campaignId}: attempt ${attempt}${redelivered}, sending`);
  const startedAt = Date.now();
  let result;
  try {
    result = await campaigns.deliverCampaign(campaign);
  } catch (err) {
    await handleSendError(channel, msg, campaign, err);
    return;
  }
  const completed = result.owned && (await campaigns.completeSend(campaign));
  channel.ack(msg);

  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (completed) {
    console.log(`Campaign ${campaignId}: completed, ${result.sent} emails in ${seconds} s`);
  } else {
    console.log(`Campaign ${campaignId}: attempt ${attempt} stopped after ${result.sent} emails, taken over`);
  }
}

// A temporary error is retried after a delay that doubles with each attempt, while attempts are left. A permanent
// one (an SMTP reply that nodemailer marks as permanent, such as 550) or a failed last attempt ends the send.
async function handleSendError(channel, msg, campaign, err) {
  const reason = describeError(err);
  const { maxAttempts, baseDelayMs } = queue.retryPolicy;
  if (err.permanent || campaign.attempts >= maxAttempts) {
    await giveUp(channel, msg, campaign, reason);
    return;
  }

  if (!(await campaigns.scheduleRetry(campaign, reason))) {
    ackTakenOver(channel, msg, campaign);
    return;
  }
  const delayMs = baseDelayMs * 2 ** (campaign.attempts - 1);
  await queue.publishRetry(campaign.id, delayMs);
  channel.ack(msg);
  console.log(`Campaign ${campaign.id}: attempt ${campaign.attempts} failed (${reason}), retry in ${delayMs / 1000} s`);
}

// Marks the send failed, then rejects the message without requeueing, so RabbitMQ moves it to the dead-letter queue.
async function giveUp(channel, msg, campaign, reason) {
  if (!(await campaigns.failSend(campaign, reason))) {
    ackTakenOver(channel, msg, campaign);
    return;
  }
  channel.nack(msg, false, false);
  console.log(`Campaign ${campaign.id}: failed at attempt ${campaign.attempts} (${reason})`);
}

function ackTakenOver(channel, msg, campaign) {
  channel.ack(msg);
  console.log(`Campaign ${campaign.id}: attempt ${campaign.attempts} was taken over by a newer attempt, message acked`);
}

function notClaimedReason(campaign) {
  if (!campaign) return 'unknown campaign';
  if (campaign.status === 'processing') return 'another worker is sending it';
  return `status is ${campaign.status}`;
}

async function main() {
  await sequelize.authenticate();
  const channel = await queue.getChannel();
  channel.on('close', () => {
    console.error('Lost the RabbitMQ channel, exiting. Unacked messages go back to the queue.');
    process.exit(1);
  });

  await channel.prefetch(1);
  await channel.consume(
    queue.SEND_QUEUE,
    (msg) => {
      if (msg === null) {
        console.error('RabbitMQ cancelled the consumer, exiting.');
        process.exit(1);
      }
      handleMessage(channel, msg).catch((err) => {
        // Anything not handled above, such as MySQL being down: stop, and RabbitMQ puts the unacked message back.
        console.error('Unexpected error, exiting:', err);
        process.exit(1);
      });
    },
    { noAck: false }
  );
  console.log(`newsletter-worker waiting for messages on ${queue.SEND_QUEUE}`);
}

main().catch((err) => {
  console.error('Worker could not start:', err.message);
  process.exit(1);
});
