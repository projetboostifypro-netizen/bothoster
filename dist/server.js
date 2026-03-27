const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '0.0.0.0';
const BOTS_DIR = path.join(__dirname, 'bots');
const API_URL = process.env.BOTHOSTER_API_URL || 'https://ynjtcdswwazceswzztkn.supabase.co';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SYNC_INTERVAL_MS = 5000;

const ENTRY_CANDIDATES = {
  nodejs: ['index.js', 'main.js', 'app.js'],
  python: ['main.py', 'bot.py', 'index.py'],
};

const activeBots = new Map();

fs.mkdirSync(BOTS_DIR, { recursive: true });

// ─── Helpers ─────────────────────────────────────────────────────────────────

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
  if (!envVars || typeof envVars !== 'object' || Array.isArray(envVars)) return env;
  for (const [key, value] of Object.entries(envVars)) {
    if (!key) continue;
    env[String(key)] = value == null ? '' : String(value);
  }
  return env;
}

function getUptimeSeconds(startedAt) {
  return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
}

// ─── Supabase helpers ─────────────────────────────────────────────────────────

function supabaseHeaders() {
  return {
    'Content-Type': 'application/json',
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
  };
}

async function supabaseGet(path) {
  const res = await fetch(`${API_URL}/rest/v1${path}`, { headers: supabaseHeaders() });
  return res.json();
}

async function supabasePatch(path, body) {
  await fetch(`${API_URL}/rest/v1${path}`, {
    method: 'PATCH',
    headers: supabaseHeaders(),
    body: JSON.stringify(body),
  });
}

async function supabasePost(path, body) {
  await fetch(`${API_URL}/rest/v1${path}`, {
    method: 'POST',
    headers: supabaseHeaders(),
    body: JSON.stringify(body),
  });
}

async function pushLog(botId, userId, level, message) {
  if (!SERVICE_KEY || !userId || !message) return;
  try {
    await supabasePost('/bot_logs', {
      bot_id: botId,
      user_id: userId,
      level,
      message: String(message).slice(0, 1000),
    });
  } catch (error) {
    console.error('Failed to push log:', error.message);
  }
}

async function updateStatus(botId, status, extra = {}) {
  if (!SERVICE_KEY || !botId) return;
  try {
    await supabasePatch(`/bots?id=eq.${encodeURIComponent(botId)}`, {
      status,
      updated_at: new Date().toISOString(),
      ...extra,
    });
  } catch (error) {
    console.error('Failed to update status:', error.message);
  }
}

// ─── File download & extract ──────────────────────────────────────────────────

async function downloadFile(url, destPath) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buffer);
}

async function downloadFromStorage(storagePath, destPath) {
  const url = `${API_URL}/storage/v1/object/bot-files/${storagePath}`;
  const res = await fetch(url, { headers: supabaseHeaders() });
  if (!res.ok) throw new Error(`Storage download failed: ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buffer);
}

function extractArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const ext = archivePath.toLowerCase();

  if (ext.endsWith('.zip')) {
    try {
      execSync(`unzip -o "${archivePath}" -d "${destDir}"`, { stdio: 'inherit' });
    } catch {
      // Try with node-based fallback if unzip not available
      throw new Error('unzip not available. Please install unzip on the server.');
    }
  } else if (ext.endsWith('.tar.gz') || ext.endsWith('.tgz')) {
    execSync(`tar -xzf "${archivePath}" -C "${destDir}"`, { stdio: 'inherit' });
  } else {
    // Single file — just copy it
    const filename = path.basename(archivePath);
    fs.copyFileSync(archivePath, path.join(destDir, filename));
  }
}

async function deployBotFiles(botRecord) {
  const botId = normalizeBotId(botRecord.id);
  const botDir = getBotDirectory(botId);

  if (!botDir) throw new Error('Invalid bot ID');

  // If files already exist, skip download
  if (fs.existsSync(botDir) && fs.readdirSync(botDir).length > 0) {
    return botDir;
  }

  fs.mkdirSync(botDir, { recursive: true });

  const tmpFile = path.join(BOTS_DIR, `_tmp_${botId}`);

  try {
    if (botRecord.source_type === 'url' && botRecord.source_url) {
      await downloadFile(botRecord.source_url, tmpFile);
      extractArchive(tmpFile, botDir);
    } else if (botRecord.source_type === 'upload' && botRecord.source_url) {
      await downloadFromStorage(botRecord.source_url, tmpFile);
      extractArchive(tmpFile, botDir);
    } else {
      throw new Error('No valid source configured for this bot.');
    }
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }

  return botDir;
}

// ─── Bot lifecycle ────────────────────────────────────────────────────────────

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

  activeBots.set(safeBotId, { process: child, startedAt, entryFile, userId: config.user_id });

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
  if (!bot) return { success: false, message: 'Bot not found' };

  bot.process.kill('SIGTERM');
  setTimeout(() => {
    if (!activeBots.has(safeBotId)) return;
    bot.process.kill('SIGKILL');
    activeBots.delete(safeBotId);
    void updateStatus(safeBotId, 'stopped', { uptime_seconds: getUptimeSeconds(bot.startedAt) });
  }, 5000).unref();

  return { success: true, message: 'Stop signal sent' };
}

// ─── DB sync loop ─────────────────────────────────────────────────────────────
// The server watches Supabase for bot status changes instead of waiting for HTTP calls.
// This avoids needing a public HTTP port.

let syncing = false;

async function syncBots() {
  if (!SERVICE_KEY || syncing) return;
  syncing = true;

  try {
    // 1. Find bots with status "deploying" that this server should start
    const deployingBots = await supabaseGet('/bots?status=eq.deploying&select=*');

    for (const bot of Array.isArray(deployingBots) ? deployingBots : []) {
      const safeBotId = normalizeBotId(bot.id);
      if (activeBots.has(safeBotId)) continue; // Already running

      console.log(`[sync] Starting bot ${safeBotId}...`);
      void pushLog(safeBotId, bot.user_id, 'info', 'Téléchargement des fichiers du bot...');

      try {
        await deployBotFiles(bot);
        const result = startBot(safeBotId, {
          language: bot.language,
          env_vars: bot.env_vars,
          user_id: bot.user_id,
        });

        if (!result.success) {
          await updateStatus(safeBotId, 'error');
          await pushLog(safeBotId, bot.user_id, 'error', result.message);
        }
      } catch (err) {
        console.error(`[sync] Failed to deploy bot ${safeBotId}:`, err.message);
        await updateStatus(safeBotId, 'error');
        await pushLog(safeBotId, bot.user_id, 'error', `Erreur de déploiement: ${err.message}`);
      }
    }

    // 2. Stop bots that are marked "stopped" or "offline" but still running locally
    for (const [safeBotId, botData] of activeBots.entries()) {
      try {
        const rows = await supabaseGet(`/bots?id=eq.${safeBotId}&select=status`);
        const row = Array.isArray(rows) ? rows[0] : null;
        if (row && (row.status === 'stopped' || row.status === 'offline')) {
          console.log(`[sync] Stopping bot ${safeBotId} (status=${row.status})`);
          stopBot(safeBotId);
        }
      } catch (err) {
        console.error(`[sync] Error checking bot ${safeBotId}:`, err.message);
      }
    }
  } catch (err) {
    console.error('[sync] Sync error:', err.message);
  } finally {
    syncing = false;
  }
}

// ─── HTTP server (status only — no longer needed for control) ─────────────────

function getStatusPayload() {
  const bots = Array.from(activeBots.entries()).map(([id, bot]) => ({
    id,
    entryFile: bot.entryFile,
    uptime: getUptimeSeconds(bot.startedAt),
  }));
  return { active_bots: bots.length, bots };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

async function parseJsonBody(req) {
  const rawBody = await readBody(req);
  if (!rawBody) return {};
  try { return JSON.parse(rawBody); } catch { throw new Error('Invalid JSON body'); }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') return sendJson(res, 204, {});

  try {
    if (req.method === 'GET' && url.pathname === '/') {
      return sendJson(res, 200, {
        status: 'ok',
        service: 'BotHoster',
        active: activeBots.size,
        uptime: Math.floor(process.uptime()),
        mode: 'db-sync',
      });
    }

    if (req.method === 'GET' && url.pathname === '/status') {
      return sendJson(res, 200, getStatusPayload());
    }

    // Keep HTTP endpoints for manual use / debugging
    if (req.method === 'POST' && url.pathname === '/start') {
      const { botId, config } = await parseJsonBody(req);
      if (!botId) return sendJson(res, 400, { success: false, message: 'botId is required' });
      const result = startBot(botId, config || {});
      return sendJson(res, result.success ? 200 : 400, result);
    }

    if (req.method === 'POST' && url.pathname === '/stop') {
      const { botId } = await parseJsonBody(req);
      if (!botId) return sendJson(res, 400, { success: false, message: 'botId is required' });
      const result = stopBot(botId);
      return sendJson(res, result.success ? 200 : 404, result);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    return sendJson(res, 400, { success: false, message: error.message || 'Request failed' });
  }
});

// ─── Shutdown ─────────────────────────────────────────────────────────────────

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down cleanly...`);
  for (const [botId, bot] of activeBots.entries()) {
    bot.process.kill('SIGTERM');
    activeBots.delete(botId);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ─── Start ────────────────────────────────────────────────────────────────────

server.listen(PORT, HOST, () => {
  console.log(`BotHoster running on http://${HOST}:${PORT}`);
  console.log(`DB-sync mode: checking Supabase every ${SYNC_INTERVAL_MS / 1000}s`);

  // Initial sync then repeat
  void syncBots();
  setInterval(syncBots, SYNC_INTERVAL_MS);
});
