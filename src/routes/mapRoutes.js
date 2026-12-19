import express from 'express';
import { getMapStyle, proxyMapAsset } from '../controllers/mapController.js';

const router = express.Router();

router.get('/style', getMapStyle);
router.get('/proxy', proxyMapAsset);

export default router;
