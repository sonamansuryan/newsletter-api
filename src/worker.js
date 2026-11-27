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
  const redelivered = msg.fields.redelivered ? ', redelivered' : '';
  console.log(`Campaign ${campaignId}: attempt ${attempt}${redelivered}, sending`);
  const startedAt = Date.now();
  const { sent, owned } = await campaigns.deliverCampaign(campaign);
  const completed = owned && (await campaigns.completeSend(campaign));
  channel.ack(msg);

  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (completed) {
    console.log(`Campaign ${campaignId}: completed, ${sent} emails in ${seconds} s`);
  } else {
    console.log(`Campaign ${campaignId}: attempt ${attempt} stopped after ${sent} emails, a newer attempt took over`);
  }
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
        // Stop here: RabbitMQ puts the unacked message back, and the next start continues the send.
        console.error('Send failed, exiting:', err);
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
