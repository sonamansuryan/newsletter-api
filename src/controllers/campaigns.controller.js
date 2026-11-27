const service = require('../services/campaigns.service');
const validate = require('../validators/campaigns.validator');

async function create(req, res) {
  res.status(201).json(await service.createCampaign(validate.createBody(req.body)));
}

async function get(req, res) {
  res.json(await service.getCampaign(validate.id(req.params.id)));
}

async function send(req, res) {
  const id = validate.id(req.params.id);
  const campaign = await service.startSend(id);
  const statusUrl = `/api/campaigns/${id}`;
  res.status(202).location(statusUrl).json({ ...campaign, statusUrl });
}

module.exports = { create, get, send };
