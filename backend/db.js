const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_WELCOME_COINS = 1000;
const DEFAULT_DB_PATH = path.join(__dirname, 'data', 'sharmaerp.db');

class ValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = statusCode;
  }
}

class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotFoundError';
    this.statusCode = 404;
  }
}

/**
 * Normalizes an Indian mobile input to 10 digits or returns null if invalid.
 * Accepts 10 digits (6-9xxxxxxxxx) or +91 / 91 prefix followed by 10 digits.
 */
function normalizeIndianMobile(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  }
  if (!/^[6-9]\d{9}$/.test(digits)) {
    return null;
  }
  return digits;
}

function getSampleSeedRows() {
  const now = new Date();
  const earlierToday = new Date(now.getTime() - 2 * 60 * 60 * 1000);
  const yesterday = new Date(now.getTime() - 26 * 60 * 60 * 1000);

  return [
    {
      id: 'usr_101',
      name: 'Rohan Sharma',
      mobile: '9876543210',
      coins: 250,
      firstLoginISO: earlierToday.toISOString(),
      lastLoginISO: earlierToday.toISOString(),
      loginCount: 2,
      transactions: [
        {
          delta: 100,
          balanceAfter: 100,
          reason: 'Welcome Bonus (First Login)',
          createdAt: earlierToday.toISOString()
        },
        {
          delta: 150,
          balanceAfter: 250,
          reason: 'Admin Reward Credit',
          createdAt: new Date(earlierToday.getTime() + 15 * 60 * 1000).toISOString()
        }
      ]
    },
    {
      id: 'usr_102',
      name: 'Priya Verma',
      mobile: '9123456789',
      coins: 150,
      firstLoginISO: now.toISOString(),
      lastLoginISO: now.toISOString(),
      loginCount: 1,
      transactions: [
        {
          delta: 100,
          balanceAfter: 100,
          reason: 'Welcome Bonus (First Login)',
          createdAt: now.toISOString()
        },
        {
          delta: 50,
          balanceAfter: 150,
          reason: 'Onboarding Bonus',
          createdAt: now.toISOString()
        }
      ]
    },
    {
      id: 'usr_103',
      name: 'Vikram Singhania',
      mobile: '9988776655',
      coins: 100,
      firstLoginISO: yesterday.toISOString(),
      lastLoginISO: yesterday.toISOString(),
      loginCount: 1,
      transactions: [
        {
          delta: 100,
          balanceAfter: 100,
          reason: 'Welcome Bonus (First Login)',
          createdAt: yesterday.toISOString()
        }
      ]
    }
  ];
}

function mapUserRow(row) {
  if (!row) return null;
  const businessName = row.business_name || row.name;
  const fullName = row.full_name || row.name;
  return {
    id: row.id,
    name: fullName,
    fullName,
    businessName,
    mobile: row.mobile,
    coins: Number(row.coins),
    firstLoginISO: row.first_login_iso,
    lastLoginISO: row.last_login_iso,
    registrationDate: row.first_login_iso,
    lastLogin: row.last_login_iso,
    loginCount: Number(row.login_count),
    accountStatus: row.account_status || 'active',
    phoneVerified: Boolean(row.phone_verified)
  };
}

function mapTransactionRow(row) {
  return {
    id: Number(row.id),
    userId: row.user_id,
    userName: row.user_name,
    userMobile: row.user_mobile,
    delta: Number(row.delta),
    balanceAfter: Number(row.balance_after),
    reason: row.reason,
    createdAt: row.created_at
  };
}

function createDatabase(dbPath = DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      business_name TEXT NOT NULL DEFAULT '',
      full_name TEXT NOT NULL DEFAULT '',
      mobile TEXT NOT NULL UNIQUE,
      coins INTEGER NOT NULL DEFAULT 100 CHECK(coins >= 0),
      first_login_iso TEXT NOT NULL,
      last_login_iso TEXT NOT NULL,
      login_count INTEGER NOT NULL DEFAULT 1,
      account_status TEXT NOT NULL DEFAULT 'active',
      phone_verified INTEGER NOT NULL DEFAULT 0 CHECK(phone_verified IN (0, 1))
    );

    CREATE TABLE IF NOT EXISTS coin_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      user_mobile TEXT NOT NULL,
      delta INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_users_first_login ON users(first_login_iso DESC);
    CREATE INDEX IF NOT EXISTS idx_tx_user_id ON coin_transactions(user_id, id DESC);
  `);

  // Add business names to existing databases without losing current users.
  const userColumns = db.prepare(`PRAGMA table_info(users)`).all();
  const ensureColumn = (name, definition) => {
    if (!userColumns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE users ADD COLUMN ${name} ${definition}`);
    }
  };
  ensureColumn('business_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('full_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('account_status', "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn('phone_verified', 'INTEGER NOT NULL DEFAULT 0');
  db.exec(`UPDATE users SET business_name = name WHERE business_name = ''`);
  db.exec(`UPDATE users SET full_name = name WHERE full_name = ''`);

  function runInTransaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch (_) {
        // Ignore rollback failure if transaction already closed
      }
      throw err;
    }
  }

  function insertSampleData() {
    const insertUser = db.prepare(`
      INSERT INTO users (id, name, business_name, full_name, mobile, coins, first_login_iso, last_login_iso, login_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertTx = db.prepare(`
      INSERT INTO coin_transactions (user_id, user_name, user_mobile, delta, balance_after, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    for (const sample of getSampleSeedRows()) {
      insertUser.run(
        sample.id,
        sample.name,
        sample.name,
        sample.name,
        sample.mobile,
        sample.coins,
        sample.firstLoginISO,
        sample.lastLoginISO,
        sample.loginCount
      );
      for (const tx of sample.transactions) {
        insertTx.run(
          sample.id,
          sample.name,
          sample.mobile,
          tx.delta,
          tx.balanceAfter,
          tx.reason,
          tx.createdAt
        );
      }
    }

    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded', '1')`).run();
  }

  // Seed initial demo users only once on a brand-new database
  const seededRow = db.prepare(`SELECT value FROM meta WHERE key = 'seeded'`).get();
  if (!seededRow) {
    runInTransaction(() => {
      const countRow = db.prepare(`SELECT COUNT(*) AS count FROM users`).get();
      if (Number(countRow.count) === 0) {
        insertSampleData();
      } else {
        db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded', '1')`).run();
      }
    });
  }

  function getStats() {
    const row = db.prepare(`
      SELECT
        COUNT(*) AS total_users,
        COALESCE(SUM(coins), 0) AS total_coins
      FROM users
    `).get();

    const allRows = db.prepare(`SELECT first_login_iso FROM users`).all();
    const today = new Date();
    const todayNewUsers = allRows.filter((r) => {
      const d = new Date(r.first_login_iso);
      return (
        d.getDate() === today.getDate() &&
        d.getMonth() === today.getMonth() &&
        d.getFullYear() === today.getFullYear()
      );
    }).length;

    return {
      totalUsers: Number(row.total_users),
      totalCoins: Number(row.total_coins),
      todayNewUsers
    };
  }

  function listUsers(query = '') {
    const rows = db.prepare(`
      SELECT id, name, business_name, full_name, mobile, coins, first_login_iso, last_login_iso, login_count, account_status, phone_verified
      FROM users
      ORDER BY first_login_iso DESC, rowid DESC
    `).all();

    const allUsers = rows.map(mapUserRow);
    const trimmed = String(query || '').trim().toLowerCase();

    let filtered = allUsers;
    if (trimmed) {
      let digitsOnly = trimmed.replace(/\D/g, '');
      if (digitsOnly.length > 10 && digitsOnly.startsWith('91')) {
        digitsOnly = digitsOnly.slice(2);
      }

      filtered = allUsers.filter((user) => {
        const nameMatch = user.fullName.toLowerCase().includes(trimmed);
        const formattedMobile = `+91 ${user.mobile.slice(0, 5)} ${user.mobile.slice(5)}`.toLowerCase();
        const mobileMatch =
          (digitsOnly.length > 0 && user.mobile.includes(digitsOnly)) ||
          formattedMobile.includes(trimmed);
        return nameMatch || mobileMatch;
      });
    }

    return {
      users: filtered,
      stats: getStats()
    };
  }

  function registerUser({ fullName, name, businessName, mobile }) {
    const cleanFullName = String(fullName || name || businessName || '').trim().replace(/\s+/g, ' ');
    if (cleanFullName.length < 2 || cleanFullName.length > 80) {
      throw new ValidationError('Please enter a valid full name (2 to 80 characters).');
    }

    const mobileDigits = normalizeIndianMobile(mobile);
    if (!mobileDigits) {
      throw new ValidationError('Please enter a valid 10-digit Indian mobile number (starting with 6–9).');
    }

    return runInTransaction(() => {
      const existing = db.prepare(`SELECT * FROM users WHERE mobile = ?`).get(mobileDigits);
      const nowISO = new Date().toISOString();

      if (existing) {
        db.prepare(`
          UPDATE users
          SET last_login_iso = ?, login_count = login_count + 1
          WHERE id = ?
        `).run(nowISO, existing.id);

        const updated = db.prepare(`SELECT * FROM users WHERE id = ?`).get(existing.id);
        return {
          isNewUser: false,
          user: mapUserRow(updated),
          stats: getStats()
        };
      }

      const id = 'usr_' + crypto.randomBytes(3).toString('hex');
      db.prepare(`
        INSERT INTO users (id, name, business_name, full_name, mobile, coins, first_login_iso, last_login_iso, login_count, account_status, phone_verified)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', 0)
      `).run(id, cleanFullName, cleanFullName, cleanFullName, mobileDigits, DEFAULT_WELCOME_COINS, nowISO, nowISO);

      db.prepare(`
        INSERT INTO coin_transactions (user_id, user_name, user_mobile, delta, balance_after, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        cleanFullName,
        mobileDigits,
        DEFAULT_WELCOME_COINS,
        DEFAULT_WELCOME_COINS,
        'Welcome Bonus (First Login)',
        nowISO
      );

      const created = db.prepare(`SELECT * FROM users WHERE id = ?`).get(id);
      return {
        isNewUser: true,
        welcomeCoins: DEFAULT_WELCOME_COINS,
        user: mapUserRow(created),
        stats: getStats()
      };
    });
  }

  function adjustCoins(userId, delta, reason) {
    const numericDelta = Number(delta);
    if (!Number.isInteger(numericDelta) || numericDelta === 0) {
      throw new ValidationError('Coin adjustment delta must be a non-zero integer.');
    }

    if (Math.abs(numericDelta) > 1000000) {
      throw new ValidationError('Coin adjustment amount cannot exceed 1,000,000 in a single action.');
    }

    const cleanReason =
      String(reason || '').trim().slice(0, 120) ||
      (numericDelta > 0 ? 'Admin Coin Credit' : 'Admin Coin Deduction');

    return runInTransaction(() => {
      const existing = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
      if (!existing) {
        throw new NotFoundError('User not found.');
      }

      const currentCoins = Number(existing.coins);
      const nextCoins = currentCoins + numericDelta;

      if (nextCoins < 0) {
        throw new ValidationError(
          `Cannot deduct ${Math.abs(numericDelta)} coins — ${existing.name} only has ${currentCoins} coins.`
        );
      }

      const nowISO = new Date().toISOString();
      db.prepare(`UPDATE users SET coins = ? WHERE id = ?`).run(nextCoins, userId);

      const txInfo = db.prepare(`
        INSERT INTO coin_transactions (user_id, user_name, user_mobile, delta, balance_after, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(userId, existing.name, existing.mobile, numericDelta, nextCoins, cleanReason, nowISO);

      const updatedUser = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
      const txRow = db
        .prepare(`SELECT * FROM coin_transactions WHERE id = ?`)
        .get(Number(txInfo.lastInsertRowid));

      return {
        user: mapUserRow(updatedUser),
        transaction: mapTransactionRow(txRow),
        stats: getStats()
      };
    });
  }

  function getCoinsByMobile(rawMobile) {
    const mobile = normalizeIndianMobile(rawMobile);
    if (!mobile) {
      throw new ValidationError('Valid 10-digit Indian mobile number is required.');
    }
    const existing = db.prepare(`SELECT id, name, mobile, coins FROM users WHERE mobile = ?`).get(mobile);
    if (!existing) {
      throw new NotFoundError('User not found.');
    }
    return {
      userId: existing.id,
      name: existing.name,
      mobile: existing.mobile,
      coins: Number(existing.coins)
    };
  }

  function adjustCoinsByMobile(rawMobile, delta, reason) {
    const { userId } = getCoinsByMobile(rawMobile);
    return adjustCoins(userId, delta, reason);
  }

  function deleteUser(userId) {
    return runInTransaction(() => {
      const existing = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
      if (!existing) {
        throw new NotFoundError('User not found.');
      }

      db.prepare(`DELETE FROM coin_transactions WHERE user_id = ?`).run(userId);
      db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);

      return {
        deleted: mapUserRow(existing),
        stats: getStats()
      };
    });
  }

  function listTransactions({ userId = null, limit = 50 } = {}) {
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    if (userId) {
      const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId);
      if (!user) {
        throw new NotFoundError('User not found.');
      }
      const rows = db.prepare(`
        SELECT * FROM coin_transactions
        WHERE user_id = ?
        ORDER BY id DESC
        LIMIT ?
      `).all(userId, safeLimit);

      return {
        user: mapUserRow(user),
        transactions: rows.map(mapTransactionRow)
      };
    }

    const rows = db.prepare(`
      SELECT * FROM coin_transactions
      ORDER BY id DESC
      LIMIT ?
    `).all(safeLimit);

    return {
      transactions: rows.map(mapTransactionRow)
    };
  }

  function resetDemoData() {
    return runInTransaction(() => {
      db.prepare(`DELETE FROM coin_transactions`).run();
      db.prepare(`DELETE FROM users`).run();
      insertSampleData();
      return listUsers();
    });
  }

  function close() {
    db.close();
  }

  return {
    DEFAULT_WELCOME_COINS,
    listUsers,
    loginUser: registerUser,
    registerUser,
    adjustCoins,
    getCoinsByMobile,
    adjustCoinsByMobile,
    deleteUser,
    listTransactions,
    resetDemoData,
    close
  };
}

module.exports = {
  createDatabase,
  normalizeIndianMobile,
  ValidationError,
  NotFoundError,
  DEFAULT_WELCOME_COINS
};
