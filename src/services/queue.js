require('dotenv').config({ quiet: true });
const amqp = require('amqplib');

const SEND_QUEUE = 'campaign.send';
const RETRY_QUEUE = 'campaign.send.retry';
const DEAD_LETTER_QUEUE = 'campaign.send.dlq';

const connectionOptions = {
  protocol: 'amqp',
  hostname: process.env.RABBITMQ_HOST || '127.0.0.1',
  port: Number(process.env.RABBITMQ_PORT) || 5672,
  username: process.env.RABBITMQ_USER || 'newsletter',
  password: process.env.RABBITMQ_PASSWORD || 'newsletter',
};

// How many times the worker tries a send, and how long it waits before the first retry.
const retryPolicy = {
  maxAttempts: Number(process.env.SEND_MAX_ATTEMPTS) || 5,
  baseDelayMs: Number(process.env.SEND_RETRY_BASE_MS) || 10000,
};

let channelPromise = null;

// One connection and one confirm channel per process, opened on first use and then shared.
// When either one closes, the cached channel is dropped, so the next call opens a new one.
function getChannel() {
  if (!channelPromise) {
    const opening = openChannel(() => {
      if (channelPromise === opening) channelPromise = null;
    }).catch((err) => {
      if (channelPromise === opening) channelPromise = null;
      throw err;
    });
    channelPromise = opening;
  }
  return channelPromise;
}

async function openChannel(onClose) {
  const connection = await amqp.connect(connectionOptions);
  connection.on('error', (err) => console.error('RabbitMQ connection error:', err.message));
  connection.on('close', (err) => {
    if (err) console.error('RabbitMQ connection closed:', err.message);
    onClose();
  });

  try {
    const channel = await connection.createConfirmChannel();
    channel.on('error', (err) => console.error('RabbitMQ channel error:', err.message));
    channel.on('close', () => {
      onClose();
      closeQuietly(connection);
    });
    await assertQueues(channel);
    return channel;
  } catch (err) {
    closeQuietly(connection);
    throw err;
  }
}

// assertQueue creates a queue, or checks that the existing one has the same settings.
async function assertQueues(channel) {
  await channel.assertQueue(SEND_QUEUE, {
    durable: true,
    deadLetterExchange: '',
    deadLetterRoutingKey: DEAD_LETTER_QUEUE,
  });
  await channel.assertQueue(RETRY_QUEUE, {
    durable: true,
    deadLetterExchange: '',
    deadLetterRoutingKey: SEND_QUEUE,
  });
  await channel.assertQueue(DEAD_LETTER_QUEUE, { durable: true });
}

async function closeQuietly(connection) {
  try {
    await connection.close();
  } catch {
    // already closed
  }
}

// Publishes a persistent send job and resolves once RabbitMQ confirms that it has the message.
async function publishJob(queueName, campaignId, extraOptions = {}) {
  const channel = await getChannel();
  const content = Buffer.from(JSON.stringify({ campaignId }));
  const options = { persistent: true, contentType: 'application/json', ...extraOptions };
  await new Promise((resolve, reject) => {
    channel.sendToQueue(queueName, content, options, (err) => (err ? reject(err) : resolve()));
  });
}

function publishSend(campaignId) {
  return publishJob(SEND_QUEUE, campaignId);
}

// The retry queue has no consumer: RabbitMQ keeps the message for delayMs, then dead-letters it back to SEND_QUEUE.
function publishRetry(campaignId, delayMs) {
  return publishJob(RETRY_QUEUE, campaignId, { expiration: String(delayMs) });
}

module.exports = { SEND_QUEUE, RETRY_QUEUE, DEAD_LETTER_QUEUE, retryPolicy, getChannel, publishSend, publishRetry };
