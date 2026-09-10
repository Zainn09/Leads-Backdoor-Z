import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import config from './config.js';
import logger from './utils/logger.js';
import scrapeRoutes from './routes/scrape.js';
import { closeBrowser } from './services/browserPool.js';
import { initSocket } from './services/socketService.js';
import http from 'http';

const app = express();

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection (server kept running):', reason);
});
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception (server kept running):', err);
});

app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (config.corsOrigins.includes(origin)) return callback(null, true);
      if (config.nodeEnv !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) {
        return callback(null, true);
      }
      logger.warn(`Blocked CORS request from origin: ${origin}`);
      return callback(new Error('Not allowed by CORS'));
    },
    exposedHeaders: ['Content-Disposition'],
  })
);

app.use(express.json({ limit: '1mb' }));
app.use(morgan(config.nodeEnv === 'production' ? 'combined' : 'dev'));

app.get('/ucp/agent-profile.json', (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    ucp: {
      version: config.shopifyUcpVersion,
      capabilities: {
        'dev.ucp.shopping.catalog.search': [{ version: config.shopifyUcpVersion }],
        'dev.shopify.catalog.global': [{ version: config.shopifyUcpVersion }],
      },
    },
  });
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.use('/api/scrape', scrapeRoutes);

app.use((req, res) => {
  res.status(404).json({ error: 'Route not found.' });
});

app.use((err, req, res, next) => {
  logger.error('Unhandled error:', err);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error.' });
});

// Only start a normal server when running locally.
// On Vercel, this file just exports "app" and Vercel handles requests itself.
if (!process.env.VERCEL) {
  // Wrapping the Express app in a plain http.Server (instead of just
  // app.listen()) lets socket.io attach to the SAME server/port — no
  // second port to configure, no extra CORS setup beyond what socketService
  // already does. This only happens off Vercel: WebSockets need a
  // persistent, always-on connection that a serverless function can't
  // provide (see socketService.js for the full explanation), so on Vercel
  // initSocket() is never called and the frontend's 2s polling is the only
  // (and sufficient) way updates get through.
  const server = http.createServer(app);
  initSocket(server);

  server.listen(config.port, () => {
    logger.info(`Shopify Leads Scraper backend running on http://localhost:${config.port}`);
    logger.info(`Health check: http://localhost:${config.port}/api/health`);
  });

  async function shutdown(signal) {
    logger.info(`${signal} received. Shutting down gracefully...`);
    server.close(() => logger.info('HTTP server closed.'));
    await closeBrowser();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}