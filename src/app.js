import express from 'express';
import cors from 'cors';
import sessionRoutes from './routes/sessionRoutes.js';
import authRoutes from './routes/authRoutes.js';
import userRoutes from './routes/userRoutes.js'; // 1. Add this import
import mapRoutes from './routes/mapRoutes.js';
import helmet from 'helmet';
import { sessionRateLimiter } from './middleware/sessionRateLimit.js';
import {
  attachRequestId,
  createHttpLogger,
  createErrorLogger,
} from './middleware/requestLogger.js';

const app = express();

app.set('trust proxy', 1);
app.use(attachRequestId);
app.use(createHttpLogger());
app.use(cors());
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
app.use(createErrorLogger());
app.use((err, req, res, next) => {
  res.status(err.status || 500).json({
    success: false,
    message: err.message || "Internal Server Error",
    error: process.env.NODE_ENV === 'development' ? err : {}
  });
});

export default app;