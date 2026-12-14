import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import type {
  AgentType,
  CreateSessionRequest,
  ExecRequest,
  ExecResponse,
  HealthResponse,
  SendMessageRequest,
} from '@shellgui/shared';
import type { DaemonConfig } from './config.js';
import { verifyBearerToken } from './auth.js';
import { InvalidCwdError, createProject, listProjects, validateProjectCwd } from './projects.js';
import {
  isValidConversationId,
  listAllConversations,
  readAgyConversation,
  readClaudeConversation,
} from './history/index.js';
import { SessionManager, SessionNotFoundError } from './sessions/sessionManager.js';
import { QuotaService } from './quota.js';

export interface ServerDeps {
  config: DaemonConfig;
  sessionManager: SessionManager;
  brainDir?: string;
  claudeProjectsDir?: string;
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const { config, sessionManager, brainDir, claudeProjectsDir } = deps;
  const quotaService = new QuotaService();
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });

  app.register(cors, { origin: true });
  app.register(websocket);

  app.addHook('onRequest', async (request, reply) => {
    const isQueryTokenAllowed =
      (request.url.startsWith('/api/sessions/') && request.url.includes('/stream')) ||
      request.url.startsWith('/api/apk');
    const query = request.query as Record<string, unknown>;
    const headerOrToken = isQueryTokenAllowed
      ? (request.headers.authorization ?? query?.token)
      : request.headers.authorization;
    if (!verifyBearerToken(config.authToken, headerOrToken)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
  });

  app.get('/api/health', async (): Promise<HealthResponse> => ({
    ok: true,
    version: '0.1.0',
    projectsRoot: config.projectsRoot,
  }));

  app.get('/api/projects', async () => {
    return listProjects(config.projectsRoot);
  });

  app.post('/api/projects', async (request, reply) => {
    const body = request.body as { name?: unknown } | undefined;
    if (!body || typeof body.name !== 'string') {
      return reply.code(400).send({ error: 'Project name is required' });
    }
    try {
      const created = await createProject(config.projectsRoot, body.name);
      return reply.code(201).send(created);
    } catch (err) {
      if (err instanceof InvalidCwdError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.get('/api/quota', async (request) => {
    const query = request.query as { refresh?: string };
    return quotaService.getQuota(query.refresh === '1' || query.refresh === 'true');
  });

  app.get('/api/apk', async (_request, reply) => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const apkPath = path.resolve(
      here,
      '../../mobile/android/app/build/outputs/apk/debug/app-debug.apk',
    );
    try {
      const data = await fs.readFile(apkPath);
      return reply
        .header('Content-Type', 'application/vnd.android.package-archive')
        .header('Content-Disposition', 'attachment; filename="helm.apk"')
        .send(data);
    } catch {
      return reply.code(404).send({ error: 'APK not built yet on PC' });
    }
  });

  app.post('/api/exec', async (request, reply) => {
    const body = request.body as Partial<ExecRequest> | undefined;
    if (!body || typeof body.cwd !== 'string' || !body.cwd.trim()) {
      return reply.code(400).send({ error: 'cwd must be a non-empty string' });
    }
    if (typeof body.command !== 'string' || !body.command.trim()) {
      return reply.code(400).send({ error: 'command is required' });
    }

    let validCwd: string;
    try {
      validCwd = await validateProjectCwd(body.cwd);
    } catch (err) {
      if (err instanceof InvalidCwdError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }

    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
    const start = Date.now();
    return new Promise<ExecResponse>((resolve) => {
      execFile(
        'bash',
        ['-lc', body.command!],
        {
          cwd: validCwd,
          timeout: 30_000,
          maxBuffer: 512 * 1024,
          env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', PYTHON_COLORS: '0' },
        },
        (err, stdout, stderr) => {
          const durationMs = Date.now() - start;
          const exitCode =
            err && typeof (err as { code?: unknown }).code === 'number'
              ? ((err as { code: number }).code)
              : err
                ? 1
                : 0;
          resolve({
            stdout: stripAnsi(stdout ?? ''),
            stderr: stripAnsi(stderr || (err && !stderr ? err.message : '')),
            exitCode,
            durationMs,
          });
        },
      );
    });
  });

  app.get('/api/conversations', async (request) => {
    const query = request.query as { agent?: AgentType; project?: string };
    return listAllConversations({
      agent: query.agent,
      project: query.project,
      projectsRoot: config.projectsRoot,
      brainDir,
      claudeProjectsDir,
      activeIds: sessionManager.getActiveConversationIds(),
    });
  });

  app.get('/api/conversations/:agent/:id', async (request, reply) => {
    const params = request.params as { agent: string; id: string };
    if (!isValidConversationId(params.id)) {
      return reply.code(400).send({ error: 'Invalid conversation ID' });
    }
    if (params.agent === 'agy') {
      return readAgyConversation(params.id, brainDir);
    }
    if (params.agent === 'claude') {
      return readClaudeConversation(params.id, claudeProjectsDir);
    }
    return reply.code(400).send({ error: 'Invalid agent' });
  });

  app.post('/api/sessions', async (request, reply) => {
    const body = request.body as Partial<CreateSessionRequest> | undefined;
    if (!body || (body.agent !== 'agy' && body.agent !== 'claude')) {
      return reply.code(400).send({ error: 'Invalid agent' });
    }
    if (typeof body.cwd !== 'string' || !body.cwd.trim()) {
      return reply.code(400).send({ error: 'cwd must be a non-empty string' });
    }
    if (
      body.permissionMode !== undefined &&
      body.permissionMode !== 'auto' &&
      body.permissionMode !== 'bypassPermissions' &&
      body.permissionMode !== 'plan'
    ) {
      return reply.code(400).send({ error: 'Invalid permissionMode' });
    }
    if (
      body.conversationId !== undefined &&
      (typeof body.conversationId !== 'string' || !isValidConversationId(body.conversationId))
    ) {
      return reply.code(400).send({ error: 'Invalid conversationId' });
    }
    if (
      body.model !== undefined &&
      (typeof body.model !== 'string' || body.model.startsWith('-') || !body.model.trim())
    ) {
      return reply.code(400).send({ error: 'Invalid model' });
    }
    try {
      const session = await sessionManager.createSession(body as CreateSessionRequest);
      return reply.code(201).send(session);
    } catch (err) {
      if (err instanceof InvalidCwdError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post('/api/sessions/:id/messages', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as SendMessageRequest;
    const hasText = typeof body?.text === 'string' && body.text.trim().length > 0;
    const hasImages = Array.isArray(body?.images) && body.images.length > 0;
    if (!body || (!hasText && !hasImages)) {
      return reply.code(400).send({ error: 'Message text or image is required' });
    }
    try {
      sessionManager.sendMessage(id, body.text ?? '', body.images);
      return reply.code(202).send({ ok: true });
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return reply.code(404).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post('/api/sessions/:id/cancel', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const cancelled = sessionManager.cancelTurn(id);
      return reply.code(200).send({ cancelled });
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return reply.code(404).send({ error: err.message });
      }
      throw err;
    }
  });

  app.register(async (wsApp) => {
    wsApp.get('/api/sessions/:id/stream', { websocket: true }, (socket, request) => {
      const { id } = request.params as { id: string };
      const query = request.query as { sinceSeq?: string };
      const sinceSeq = Number(query.sinceSeq ?? '0') || 0;

      let unsubscribe: (() => void) | null = null;
      try {
        unsubscribe = sessionManager.subscribe(id, sinceSeq, (ev) => {
          if (socket.readyState === 1) {
            socket.send(JSON.stringify(ev));
          }
        });
      } catch {
        socket.close(1008, 'Session not found');
        return;
      }

      socket.on('close', () => {
        unsubscribe?.();
      });
    });
  });

  app.addHook('onClose', async () => {
    sessionManager.shutdownAll();
  });

  return app;
}
