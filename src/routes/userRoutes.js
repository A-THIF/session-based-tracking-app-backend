import express from 'express';
import {
  getUsernameSuggestions,
  claimIdentity,
  deleteIdentity,
} from '../controllers/userController.js';

const router = express.Router();

router.get('/suggestions', getUsernameSuggestions);
router.post('/identity', claimIdentity);
router.delete('/identity', deleteIdentity);

export default router;