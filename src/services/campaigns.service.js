const { Op, literal } = require('sequelize');
const { Campaign, Subscriber, Delivery, sequelize } = require('../models');
const mailer = require('./mailer');
const queue = require('./queue');
const { NotFoundError, ConflictError } = require('../utils/errors');

async function findCampaign(id) {
  const campaign = await Campaign.findByPk(id);
  if (!campaign) throw new NotFoundError(`Campaign ${id} not found`);
  return campaign;
}

async function getCampaign(id) {
  const campaign = await findCampaign(id);
  const sentCount = await Delivery.count({ where: { campaignId: id } });
  return { ...campaign.toJSON(), sentCount };
}

async function createCampaign(fields) {
  const campaign = await Campaign.create(fields);
  return getCampaign(campaign.id);
}

async function startSend(id) {
  const campaign = await findCampaign(id);

  // Only one request can move a draft to pending, so a campaign is queued at most once.
  const [changed] = await Campaign.update({ status: 'pending' }, { where: { id, status: 'draft' } });
  if (changed === 0) {
    await campaign.reload();
    throw new ConflictError(`Campaign ${id} is already ${campaign.status}`);
  }

  try {
    await queue.publishSend(id);
  } catch (err) {
    // RabbitMQ did not take the job, so put the campaign back and let the editor try again.
    await Campaign.update({ status: 'draft' }, { where: { id, status: 'pending' } });
    throw err;
  }
  return getCampaign(id);
}

// Starts one attempt of a send. A first delivery may only claim a pending campaign. A redelivered message may also
// take over a processing one, because the worker that had it before lost its connection: it crashed, was stopped
// or was cut off. The row stays locked until the claim is written, so two claims cannot interleave, and the
// new `attempts` value identifies the owner of the send from now on.
async function claimSend(id, { takeOver = false } = {}) {
  const claimable = takeOver ? ['pending', 'processing'] : ['pending'];
  return sequelize.transaction(async (transaction) => {
    const campaign = await Campaign.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!campaign || !claimable.includes(campaign.status)) return { claimed: false, campaign };
    await campaign.update({ status: 'processing', attempts: campaign.attempts + 1 }, { transaction });
    return { claimed: true, campaign };
  });
}

// True as long as no newer attempt has claimed the send.
async function ownsSend(campaign) {
  const owned = await Campaign.count({ where: { id: campaign.id, status: 'processing', attempts: campaign.attempts } });
  return owned === 1;
}

// Sends to every subscriber who has no delivery row for this campaign yet, so a repeated attempt continues where
// the last one stopped. Before each email it checks that this attempt still owns the send, and stops if not.
// It also stops between two emails once shouldStop() returns true, which the worker uses to shut down.
async function deliverCampaign(campaign, { shouldStop = () => false } = {}) {
  const alreadyDelivered = `SELECT subscriber_id FROM deliveries WHERE campaign_id = ${sequelize.escape(campaign.id)}`;
  const subscribers = await Subscriber.findAll({
    where: { id: { [Op.notIn]: literal(`(${alreadyDelivered})`) } },
    order: [['id', 'ASC']],
  });

  let sent = 0;
  for (const subscriber of subscribers) {
    if (shouldStop()) return { sent, owned: true, stopped: true };
    if (!(await ownsSend(campaign))) return { sent, owned: false };
    await mailer.send({
      to: subscriber.email,
      subject: campaign.subject,
      text: `Hi ${subscriber.name},\n\n${campaign.body}`,
    });
    await Delivery.create({ campaignId: campaign.id, subscriberId: subscriber.id });
    sent += 1;
  }
  return { sent, owned: true };
}

// Ends an attempt with a new status. Only the attempt that still owns the send can do this, so an attempt that
// was taken over cannot overwrite what the newer one is doing. Returns false when this attempt no longer owns it.
async function finishAttempt(campaign, values) {
  const [changed] = await Campaign.update(values, {
    where: { id: campaign.id, status: 'processing', attempts: campaign.attempts },
  });
  return changed === 1;
}

function completeSend(campaign) {
  return finishAttempt(campaign, { status: 'completed', sentAt: new Date() });
}

// A temporary failure: the campaign waits as pending until its retry message comes back from the retry queue.
function scheduleRetry(campaign, reason) {
  return finishAttempt(campaign, { status: 'pending', lastError: reason });
}

function failSend(campaign, reason) {
  return finishAttempt(campaign, { status: 'failed', lastError: reason });
}

module.exports = {
  getCampaign,
  createCampaign,
  startSend,
  claimSend,
  deliverCampaign,
  completeSend,
  scheduleRetry,
  failSend,
};
