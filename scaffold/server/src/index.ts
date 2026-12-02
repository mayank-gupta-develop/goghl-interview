import express from 'express';
import { createServer } from 'node:http';
import { config } from './config.js';
import { ensureIndexes } from './db.js';
import { apiRouter } from './routes/api.js';
import { authRouter } from './routes/auth.js';
import { graderRouter } from './routes/grader.js';
import { webhooksRouter } from './routes/webhooks.js';
import { startOutboundWorker } from './services/outbound.js';
import { attachWebSocketServer } from './ws.js';

const app = express();

// Mount webhooks before any global JSON body parser so signature verification sees exact raw bytes.
app.use('/webhooks', webhooksRouter);

app.use(express.json());

app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

app.use('/auth', authRouter);
app.use('/api', apiRouter);
app.use('/__grader', graderRouter);

// A plain http server, so you can attach WebSockets to it.
const server = createServer(app);
attachWebSocketServer(server);

async function start(): Promise<void> {
  await ensureIndexes();
  server.listen(config.port, () => {
    console.log(`server on http://localhost:${config.port}`);
    startOutboundWorker();
  });
}

start().catch((err) => {
  console.error('failed to start server', err);
  process.exit(1);
});
