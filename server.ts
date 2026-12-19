import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createLiveModelCaller,
  generateNoteTools,
  generateQuiz,
  generateStudyPlan,
  normalizeGeminiError,
  resolveRequestApiKey,
} from './server/geminiService.ts';
import { attachStudyRoomServer } from './server/studyRoomServer.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;

// Lightweight in-memory rate limiter (no persistent storage of student records)
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 30;
const requestLogByIp = new Map<string, number[]>();

function checkRateLimit(clientKey: string): boolean {
  const now = Date.now();
  if (requestLogByIp.size > 1000) {
    for (const [ip, timestamps] of requestLogByIp.entries()) {
      const valid = timestamps.filter((ts) => now - ts < RATE_WINDOW_MS);
      if (valid.length === 0) {
        requestLogByIp.delete(ip);
      } else {
        requestLogByIp.set(ip, valid);
      }
    }
  }
  const recent = (requestLogByIp.get(clientKey) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_REQUESTS) {
    requestLogByIp.set(clientKey, recent);
    return false;
  }
  recent.push(now);
  requestLogByIp.set(clientKey, recent);
  return true;
}

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Strict 64KB body size limit for AI endpoints
  app.use(express.json({ limit: '64kb' }));

  // Malformed JSON error handler
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.parse.failed') {
        res.status(400).json({
          ok: false,
          code: 'MALFORMED_JSON',
          message: 'Request body must be valid JSON.',
          retryable: false,
        });
        return;
      }
      if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.too.large') {
        res.status(413).json({
          ok: false,
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Request payload exceeds the 64KB size limit.',
          retryable: false,
        });
        return;
      }
      next(err);
    },
  );

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()),
    });
  });

  app.use('/api/ai', (req, res, next) => {
    const ip = req.ip || 'unknown';
    if (!checkRateLimit(ip)) {
      res.status(429).json({
        ok: false,
        code: 'RATE_LIMITED',
        message: 'Too many AI requests in a short window. Wait a moment and click Retry.',
        retryable: true,
      });
      return;
    }
    next();
  });

  app.post('/api/ai/study-planner', async (req, res) => {
    let usedByok = false;
    try {
      const resolved = resolveRequestApiKey(
        req.header('x-gemini-api-key'),
        process.env.GEMINI_API_KEY,
      );
      usedByok = resolved.usedByok;
      const caller = createLiveModelCaller(resolved.apiKey);
      const data = await generateStudyPlan(req.body, caller);
      res.json({ ok: true, data });
    } catch (error) {
      const normalized = normalizeGeminiError(error, { usedByok });
      res.status(normalized.statusCode).json({
        ok: false,
        code: normalized.code,
        message: normalized.message,
        retryable: normalized.retryable,
      });
    }
  });

  app.post('/api/ai/quiz', async (req, res) => {
    let usedByok = false;
    try {
      const resolved = resolveRequestApiKey(
        req.header('x-gemini-api-key'),
        process.env.GEMINI_API_KEY,
      );
      usedByok = resolved.usedByok;
      const caller = createLiveModelCaller(resolved.apiKey);
      const data = await generateQuiz(req.body, caller);
      res.json({ ok: true, data });
    } catch (error) {
      const normalized = normalizeGeminiError(error, { usedByok });
      res.status(normalized.statusCode).json({
        ok: false,
        code: normalized.code,
        message: normalized.message,
        retryable: normalized.retryable,
      });
    }
  });

  app.post('/api/ai/note-tools', async (req, res) => {
    let usedByok = false;
    try {
      const resolved = resolveRequestApiKey(
        req.header('x-gemini-api-key'),
        process.env.GEMINI_API_KEY,
      );
      usedByok = resolved.usedByok;
      const caller = createLiveModelCaller(resolved.apiKey);
      const data = await generateNoteTools(req.body, caller);
      res.json({ ok: true, data });
    } catch (error) {
      const normalized = normalizeGeminiError(error, { usedByok });
      res.status(normalized.statusCode).json({
        ok: false,
        code: normalized.code,
        message: normalized.message,
        retryable: normalized.retryable,
      });
    }
  });

  return app;
}

async function startServer() {
  const app = createApp();
  const isProd = process.env.NODE_ENV === 'production';

  if (isProd) {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);

    app.use('*', async (req, res, next) => {
      if (req.originalUrl.startsWith('/api/')) {
        next();
        return;
      }
      try {
        const indexPath = path.resolve(__dirname, 'index.html');
        let html = fs.readFileSync(indexPath, 'utf-8');
        html = await vite.transformIndexHtml(req.originalUrl, html);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(html);
      } catch (e) {
        vite.ssrFixStacktrace(e as Error);
        next(e);
      }
    });
  }

  const httpServer = http.createServer(app);
  attachStudyRoomServer(httpServer);

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`TorCoachingTeacher server listening on http://0.0.0.0:${PORT}`);
  });
}

// Start HTTP server only when executed directly (allows importing createApp in tests)
const entryHref = process.argv[1] ? new URL(`file://${path.resolve(process.argv[1])}`).href : '';
if (import.meta.url === entryHref) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err instanceof Error ? err.message : 'Unknown error');
    process.exit(1);
  });
}
