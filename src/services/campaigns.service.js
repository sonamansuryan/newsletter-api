const { Campaign, Delivery } = require('../models');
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

module.exports = { getCampaign, createCampaign, startSend };
