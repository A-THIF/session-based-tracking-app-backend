import express from 'express';
import cors from 'cors';
import sessionRoutes from './routes/sessionRoutes.js';
import authRoutes from './routes/authRoutes.js';
import userRoutes from './routes/userRoutes.js'; // 1. Add this import
import mapRoutes from './routes/mapRoutes.js';
import helmet from 'helmet';
import { sessionRateLimiter, mapRateLimiter } from './middleware/sessionRateLimit.js';
import {
  attachRequestId,
  createHttpLogger,
  createErrorLogger,
} from './middleware/requestLogger.js';
import { formatErrorResponse } from './utils/errorResponse.js';
import { createCorsOptions } from './middleware/corsPolicy.js';

const app = express();

app.set('trust proxy', 1);
app.use(attachRequestId);
app.use(createHttpLogger());
// F-12: only configured browser origins receive CORS headers.
app.use(cors(createCorsOptions()));
// Keep the exact request bytes: Ably signs the raw webhook body, so the
// HMAC can only be verified against the unparsed buffer.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(helmet());

// Rate limiting must run BEFORE the routes it protects. Previously it was
// mounted in server.js after app.js had already registered these routes, so
// it never executed for /session or /auth.
app.use('/session', sessionRateLimiter);
app.use('/auth', sessionRateLimiter);
// F-09: bound anonymous map style/tile proxy traffic before the routes.
app.use('/map', mapRateLimiter);

// Routes
app.use('/session', sessionRoutes);
app.use('/auth', authRoutes);
app.use('/user', userRoutes); // 2. Add this line
app.use('/map', mapRoutes);

app.get('/', (req, res) => {
  res.status(200).json({ status: "active", message: "Trace API is online 🚀" });
});

// ✅ Global 404 Handler
app.use((req, res) => {
  res.status(404).json({ success: false, message: "Endpoint not found" });
});

// ✅ Global Error Standard (Internet Standard)
// F-10: log the real error server-side, return only a generic body. Exception
// messages, stack traces and error objects are never echoed to the client.
app.use(createErrorLogger());
app.use((err, req, res, next) => {
  const { status, body } = formatErrorResponse(err);
  res.status(status).json(body);
});

export default app;