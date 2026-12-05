const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createDatabase, ValidationError, NotFoundError } = require('./db');

const DEFAULT_PORT = Number(process.env.PORT) || 3000;
const FRONTEND_DIR = path.resolve(__dirname, '..', 'frontend');
const MAX_BODY_BYTES = 64 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

// CORS configuration for cross-origin frontend (e.g., GitHub Pages -> Render API)
function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Token');
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new ValidationError('Request body too large.', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(new ValidationError('Invalid JSON payload.'));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function serveStaticFile(reqPath, res) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(FRONTEND_DIR, '.' + safePath);

  if (!resolved.startsWith(FRONTEND_DIR + path.sep) && resolved !== path.join(FRONTEND_DIR, 'index.html')) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
      sendJson(res, 500, { error: 'Failed to read static asset' });
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': content.length
    });
    res.end(content);
  });
}

function createApp({
  dbPath,
  adminToken = process.env.ADMIN_API_TOKEN || '',
  registrationLimit = 10,
  registrationWindowMs = 15 * 60 * 1000
} = {}) {
  const store = createDatabase(dbPath);
  const registrationAttempts = new Map();

  function authorizeAdmin(req, res) {
    if (!adminToken) {
      sendJson(res, 503, { error: 'Admin API is not configured. Set ADMIN_API_TOKEN on the server.' });
      return false;
    }
    const suppliedToken = Buffer.from(String(req.headers['x-admin-token'] || ''));
    const expectedToken = Buffer.from(adminToken);
    if (suppliedToken.length !== expectedToken.length || !crypto.timingSafeEqual(suppliedToken, expectedToken)) {
      sendJson(res, 401, { error: 'Admin authentication required.' });
      return false;
    }
    return true;
  }

  function allowRegistration(req, res) {
    const now = Date.now();
    const key = req.socket.remoteAddress || 'unknown';
    const current = registrationAttempts.get(key);
    const entry = !current || now >= current.resetAt
      ? { count: 0, resetAt: now + registrationWindowMs }
      : current;

    if (entry.count >= registrationLimit) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
      sendJson(res, 429, { error: 'Too many registration attempts. Please try again later.' });
      return false;
    }

    entry.count += 1;
    registrationAttempts.set(key, entry);
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    setCorsHeaders(res);

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'sharmaerp-api',
          database: 'sqlite',
          timestamp: new Date().toISOString()
        });
        return;
      }

      // Public app registration endpoint; phone ownership remains unverified.
      if (method === 'POST' && pathname === '/api/registrations') {
        if (!allowRegistration(req, res)) return;
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ValidationError('Registration payload must be a JSON object.');
        }
        const result = store.registerUser({
          fullName: body.fullName || body.full_name || body.name,
          businessName: body.businessName || body.business_name,
          mobile: body.mobile
        });
        sendJson(res, result.isNewUser ? 201 : 200, result);
        return;
      }

      // All remaining API endpoints are admin-only.
      if (pathname.startsWith('/api/') && !authorizeAdmin(req, res)) return;

      // List users + KPI stats
      if (method === 'GET' && pathname === '/api/users') {
        const query = url.searchParams.get('q') || '';
        sendJson(res, 200, store.listUsers(query));
        return;
      }

      // List global recent coin transactions
      if (method === 'GET' && pathname === '/api/transactions') {
        const limit = url.searchParams.get('limit') || 50;
        sendJson(res, 200, store.listTransactions({ limit }));
        return;
      }

      // Restore sample demo data
      if (method === 'POST' && pathname === '/api/demo/reset') {
        sendJson(res, 200, store.resetDemoData());
        return;
      }

      // Per-user coin adjustments: PATCH /api/users/:id/coins
      const coinsMatch = pathname.match(/^\/api\/users\/([^/]+)\/coins$/);
      if (method === 'PATCH' && coinsMatch) {
        const userId = decodeURIComponent(coinsMatch[1]);
        const body = await readJsonBody(req);
        const result = store.adjustCoins(userId, body.delta, body.reason);
        sendJson(res, 200, result);
        return;
      }

      // Per-user transaction history: GET /api/users/:id/transactions
      const userTxMatch = pathname.match(/^\/api\/users\/([^/]+)\/transactions$/);
      if (method === 'GET' && userTxMatch) {
        const userId = decodeURIComponent(userTxMatch[1]);
        const limit = url.searchParams.get('limit') || 50;
        sendJson(res, 200, store.listTransactions({ userId, limit }));
        return;
      }

      // Delete user: DELETE /api/users/:id
      const userMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
      if (method === 'DELETE' && userMatch) {
        const userId = decodeURIComponent(userMatch[1]);
        const result = store.deleteUser(userId);
        sendJson(res, 200, result);
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'API endpoint not found' });
        return;
      }

      if (method === 'GET' || method === 'HEAD') {
        serveStaticFile(pathname, res);
        return;
      }

      sendJson(res, 405, { error: 'Method not allowed' });
    } catch (err) {
      if (err instanceof ValidationError || err instanceof NotFoundError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      console.error('Unhandled server error:', err);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  });

  server.on('close', () => {
    store.close();
  });

  return { server, store };
}

function loadAdminTokenFromEnvFile() {
  if (process.env.ADMIN_API_TOKEN) return;
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;

  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    if (key !== 'ADMIN_API_TOKEN') continue;
    const value = trimmed.slice(eqIndex + 1).trim().replace(/^['"]|['"]$/g, '');
    if (value) {
      process.env.ADMIN_API_TOKEN = value;
    }
    break;
  }
}

if (require.main === module) {
  loadAdminTokenFromEnvFile();
  const { server } = createApp();
  server.listen(DEFAULT_PORT, () => {
    console.log(`SharmaERP server running at http://localhost:${DEFAULT_PORT}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp };