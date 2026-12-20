import express from 'express';
import { 
  createSession, 
  joinSession, 
  getSessionDetails, 
  logAuditError,
  endSession,
  approveParticipant,
  startSession,
  getParticipants,
  leaveSession,
  reconnectSession,
  getParticipantHistory,
  handleAblyPresenceWebhook
} from '../controllers/sessionController.js';
import { getRoutePath } from '../controllers/routingController.js';
import { getSessionStatus } from '../controllers/sessionStatusController.js';

const router = express.Router();

router.post('/create', createSession);
router.post('/join', joinSession);
router.get('/status', getSessionStatus);
router.get('/route/path', getRoutePath);
router.post('/audit/log', logAuditError);
router.post('/end', endSession);
router.post('/leave', leaveSession);
router.post('/reconnect', reconnectSession);
router.post('/approve', approveParticipant);
router.post('/start', startSession);
router.get('/:code/participant-history', getParticipantHistory);
router.post('/presence-webhook', handleAblyPresenceWebhook);
router.get('/:code/participants', getParticipants);
router.get('/:code', getSessionDetails);  // keep /:code last — it's a wildcard

export default router;