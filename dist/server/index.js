const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '0.0.0.0';
const BOTS_DIR = path.join(__dirname, 'bots');
const API_URL = process.env.BOTHOSTER_API_URL || 'https://ynjtcdswwazceswzztkn.supabase.co';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const MAX_BODY_SIZE = 1024 * 1024;

const ENTRY_CANDIDATES = {
  nodejs: ['index.js', 'main.js', 'app.js'],
  python: ['main.py', 'bot.py', 'index.py'],
};

const activeBots = new Map();

fs.mkdirSync(BOTS_DIR, { recursive: true });

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.end(JSON.stringify(payload));
}

function normalizeBotId(botId) {
  return String(botId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
}

function getBotDirectory(botId) {
  const safeBotId = normalizeBotId(botId);
  if (!safeBotId) return null;
  return path.join(BOTS_DIR, safeBotId);
}

function resolveRuntime(language) {
  return language === 'python'
    ? { command: 'python3', key: 'python' }
    : { command: 'node', key: 'nodejs' };
}

function resolveEntryFile(botDir, config = {}) {
  const runtime = resolveRuntime(config.language);
  const customEntries = [config.entry, config.entrypoint, config.start_file]
    .filter(Boolean)
    .map((entry) => path.basename(String(entry)));

  const candidates = [...customEntries, ...ENTRY_CANDIDATES[runtime.key]];

  for (const candidate of candidates) {
    const fullPath = path.join(botDir, candidate);
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      return candidate;
    }
  }

  return null;
}

function buildProcessEnv(envVars) {
  const env = { ...process.env };

  if (!envVars || typeof envVars !== 'object' || Array.isArray(envVars)) {
    return env;
  }

  for (const [key, value] of Object.entries(envVars)) {
    if (!key) continue;
    env[String(key)] = value == null ? '' : String(value);
  }

  return env;
}

async function pushLog(botId, userId, level, message) {
  if (!SERVICE_KEY || !userId || !message) return;

  try {
    await fetch(`${API_URL}/rest/v1/bot_logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`,
      },
      body: JSON.stringify({
        bot_id: botId,
        user_id: userId,
        level,
        message: String(message).slice(0, 1000),
      }),
    });
  } catch (error) {
    console.error('Failed to push log:', error.message);
  }
}

async function updateStatus(botId, status, extra = {}) {
  if (!SERVICE_KEY || !botId) return;

  try {
    await fetch(`${API_URL}/rest/v1/bots?id=eq.${encodeURIComponent(botId)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`,
      },
      body: JSON.stringify({
        status,
        updated_at: new Date().toISOString(),
        ...extra,
      }),
    });
  } catch (error) {
    console.error('Failed to update status:', error.message);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';

    req.on('data', (chunk) => {
      body += chunk;

      if (body.length > MAX_BODY_SIZE) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });

    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

async function parseJsonBody(req) {
  const rawBody = await readBody(req);
  if (!rawBody) return {};

  try {
    return JSON.parse(rawBody);
  } catch {
    throw new Error('Invalid JSON body');
  }
}

function getUptimeSeconds(startedAt) {
  return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
}

function startBot(botId, config = {}) {
  const safeBotId = normalizeBotId(botId);
  if (!safeBotId) return { success: false, message: 'Invalid bot id' };
  if (activeBots.has(safeBotId)) return { success: false, message: 'Bot already running' };

  const botDir = getBotDirectory(safeBotId);
  if (!botDir || !fs.existsSync(botDir)) {
    return { success: false, message: 'Bot files not found' };
  }

  const runtime = resolveRuntime(config.language);
  const entryFile = resolveEntryFile(botDir, config);

  if (!entryFile) {
    return {
      success: false,
      message: runtime.key === 'python'
        ? 'No Python entry file found (main.py, bot.py, index.py)'
        : 'No Node entry file found (index.js, main.js, app.js)',
    };
  }

  const child = spawn(runtime.command, [entryFile], {
    cwd: botDir,
    env: buildProcessEnv(config.env_vars),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const startedAt = Date.now();

  child.stdout.on('data', (data) => {
    const message = data.toString().trim();
    if (message) void pushLog(safeBotId, config.user_id, 'info', message);
  });

  child.stderr.on('data', (data) => {
    const message = data.toString().trim();
    if (message) void pushLog(safeBotId, config.user_id, 'error', message);
  });

  child.on('error', (error) => {
    void pushLog(safeBotId, config.user_id, 'error', `Process error: ${error.message}`);
  });

  child.on('exit', (code, signal) => {
    activeBots.delete(safeBotId);
    const uptime_seconds = getUptimeSeconds(startedAt);
    const nextStatus = code === 0 || signal === 'SIGTERM' ? 'stopped' : 'error';
    void updateStatus(safeBotId, nextStatus, { uptime_seconds });
  });

  activeBots.set(safeBotId, {
    process: child,
    startedAt,
    entryFile,
  });

  void pushLog(safeBotId, config.user_id, 'info', `Bot started with ${entryFile}`);
  void updateStatus(safeBotId, 'online', {
    last_started_at: new Date(startedAt).toISOString(),
    uptime_seconds: 0,
  });

  return { success: true, message: `Bot started with ${entryFile}` };
}

function stopBot(botId) {
  const safeBotId = normalizeBotId(botId);
  const bot = activeBots.get(safeBotId);

  if (!bot) {
    return { success: false, message: 'Bot not found' };
  }

  bot.process.kill('SIGTERM');

  setTimeout(() => {
    if (!activeBots.has(safeBotId)) return;

    bot.process.kill('SIGKILL');
    activeBots.delete(safeBotId);
    void updateStatus(safeBotId, 'stopped', {
      uptime_seconds: getUptimeSeconds(bot.startedAt),
    });
  }, 5000).unref();

  return { success: true, message: 'Stop signal sent' };
}

function getStatusPayload() {
  const bots = Array.from(activeBots.entries()).map(([id, bot]) => ({
    id,
    entryFile: bot.entryFile,
    uptime: getUptimeSeconds(bot.startedAt),
  }));

  return {
    active_bots: bots.length,
    bots,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    return sendJson(res, 204, {});
  }

  try {
    if (req.method === 'GET' && url.pathname === '/') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'BotHoster',
        active: activeBots.size,
        uptime: Math.floor(process.uptime()),
      });
    }

    if (req.method === 'GET' && url.pathname === '/status') {
      return sendJson(res, 200, getStatusPayload());
    }

    if (req.method === 'POST' && url.pathname === '/start') {
      const { botId, config } = await parseJsonBody(req);
      if (!botId) {
        return sendJson(res, 400, { success: false, message: 'botId is required' });
      }

      const result = startBot(botId, config || {});
      return sendJson(res, result.success ? 200 : 400, result);
    }

    if (req.method === 'POST' && url.pathname === '/stop') {
      const { botId } = await parseJsonBody(req);
      if (!botId) {
        return sendJson(res, 400, { success: false, message: 'botId is required' });
      }

      const result = stopBot(botId);
      return sendJson(res, result.success ? 200 : 404, result);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    return sendJson(res, 400, { success: false, message: error.message || 'Request failed' });
  }
});

function shutdown(signal) {
  for (const [botId, bot] of activeBots.entries()) {
    bot.process.kill('SIGTERM');
    activeBots.delete(botId);
  }

  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
  console.log(`Received ${signal}, shutting down cleanly...`);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, HOST, () => {
  console.log(`BotHoster running on http://${HOST}:${PORT}`);
});
