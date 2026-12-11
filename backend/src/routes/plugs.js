/**
 * Plugs routes: the Shelly smart plugs (LED trees) by id.
 *
 * Plug addresses come from the private `plugs` section of config/config.json;
 * the API only ever shows plug ids and names. See services/PlugService.js.
 *
 *   GET  /api/plugs            every configured plug: on/off, watts, reachable
 *   POST /api/plugs/:id/on     turn one plug on
 *   POST /api/plugs/:id/off    turn one plug off
 */

const express = require('express');
const router = express.Router();
const plugService = require('../services/PlugService');
const logger = require('../utils/logger').getModuleLogger('plugs-routes');

router.get('/', async (req, res) => {
  try {
    const plugs = await plugService.statusAll();
    res.json({ success: true, plugs });
  } catch (error) {
    logger.error(`Error reading plugs: ${error.message}`);
    res.status(500).json({ success: false, message: 'Reading the plugs', error: error.message });
  }
});

async function switchPlug(id, on, res) {
  const plug = plugService.find(id);
  if (!plug) {
    return res.status(404).json({ success: false, error: `No plug with id "${id}"` });
  }
  try {
    await plugService.set(plug, on, 'manual');
    const state = await plugService.status(plug);
    res.json({ success: true, plug: state });
  } catch (error) {
    res.status(502).json({ success: false, message: `Turning ${plug.name || plug.id} ${on ? 'on' : 'off'}`, error: error.message });
  }
}

router.post('/:id/on', (req, res) => switchPlug(req.params.id, true, res));
router.post('/:id/off', (req, res) => switchPlug(req.params.id, false, res));

module.exports = router;
