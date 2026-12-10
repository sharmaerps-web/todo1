const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');

describe('SharmaERP Backend API', () => {
  let server;
  let baseUrl;
  const adminHeaders = { 'X-Admin-Token': 'test-admin-token' };

  beforeEach(async () => {
    const app = createApp({ dbPath: ':memory:', adminToken: 'test-admin-token' });
    server = app.server;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('serves the frontend HTML and health endpoint', async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.database, 'sqlite');

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /SharmaERP/);
  });

  it('pre-seeds 3 demo users and computes KPI stats', async () => {
    const res = await fetch(`${baseUrl}/api/users`, { headers: adminHeaders });
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.equal(data.users.length, 3);
    assert.equal(data.stats.totalUsers, 3);
    assert.equal(data.stats.totalCoins, 500);
  });

  it('registers without OTP and reuses the existing user record for a duplicate mobile', async () => {
    const firstRes = await fetch(`${baseUrl}/api/registrations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Aarav Patel', mobile: '9811223344' })
    });
    assert.equal(firstRes.status, 201);
    const first = await firstRes.json();
    assert.equal(first.isNewUser, true);
    assert.equal(first.welcomeCoins, 1000);
    assert.equal(first.user.coins, 1000);
    assert.equal(first.user.loginCount, 1);
    assert.equal(first.user.fullName, 'Aarav Patel');
    assert.equal(first.user.phoneVerified, false);
    assert.equal(first.user.accountStatus, 'active');
    assert.ok(first.user.registrationDate);
    assert.ok(first.user.lastLogin);
    assert.equal(first.stats.totalUsers, 4);
    assert.equal(first.stats.totalCoins, 1500);

    const repeatRes = await fetch(`${baseUrl}/api/registrations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Different Name', mobile: '+91 98112 23344' })
    });
    assert.equal(repeatRes.status, 200);
    const repeat = await repeatRes.json();
    assert.equal(repeat.isNewUser, false);
    assert.equal(repeat.user.coins, 1000);
    assert.equal(repeat.user.loginCount, 2);
    assert.equal(repeat.user.id, first.user.id);
    assert.equal(repeat.user.fullName, 'Aarav Patel');
    const listRes = await fetch(`${baseUrl}/api/users`, { headers: adminHeaders });
    const listed = await listRes.json();
    assert.equal(listed.users.filter((user) => user.mobile === '9811223344').length, 1);
  });

  it('rejects invalid Indian mobile numbers', async () => {
    const res = await fetch(`${baseUrl}/api/registrations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Invalid User', mobile: '1234567890' })
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /10-digit Indian mobile/i);
  });

  it('validates full names and JSON registration payloads on the server', async () => {
    const shortName = await fetch(`${baseUrl}/api/registrations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'A', mobile: '9870012345' })
    });
    assert.equal(shortName.status, 400);

    const nonObject = await fetch(`${baseUrl}/api/registrations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null'
    });
    assert.equal(nonObject.status, 400);
  });

  it('adjusts coins (+/-), prevents negative balance, and records ledger transactions', async () => {
    const addRes = await fetch(`${baseUrl}/api/users/usr_103/coins`, {
      method: 'PATCH',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ delta: 50, reason: 'Loyalty reward' })
    });
    assert.equal(addRes.status, 200);
    const added = await addRes.json();
    assert.equal(added.user.coins, 150);
    assert.equal(added.transaction.delta, 50);
    assert.equal(added.transaction.reason, 'Loyalty reward');

    const overDeductRes = await fetch(`${baseUrl}/api/users/usr_103/coins`, {
      method: 'PATCH',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ delta: -500 })
    });
    assert.equal(overDeductRes.status, 400);

    const txRes = await fetch(`${baseUrl}/api/users/usr_103/transactions`, { headers: adminHeaders });
    assert.equal(txRes.status, 200);
    const txData = await txRes.json();
    assert.equal(txData.transactions.length, 2);
    assert.equal(txData.transactions[0].delta, 50);
  });

  it('filters users by name or mobile and deletes users cleanly', async () => {
    const searchRes = await fetch(`${baseUrl}/api/users?q=98765`, { headers: adminHeaders });
    assert.equal(searchRes.status, 200);
    const searchData = await searchRes.json();
    assert.equal(searchData.users.length, 1);
    assert.equal(searchData.users[0].name, 'Rohan Sharma');

    const delRes = await fetch(`${baseUrl}/api/users/usr_101`, { method: 'DELETE', headers: adminHeaders });
    assert.equal(delRes.status, 200);
    const deleted = await delRes.json();
    assert.equal(deleted.deleted.id, 'usr_101');
    assert.equal(deleted.stats.totalUsers, 2);

    const resetRes = await fetch(`${baseUrl}/api/demo/reset`, { method: 'POST', headers: adminHeaders });
    assert.equal(resetRes.status, 200);
    const resetData = await resetRes.json();
    assert.equal(resetData.users.length, 3);
  });

  it('protects every admin API route and leaves health and registration public', async () => {
    const protectedRes = await fetch(`${baseUrl}/api/users`);
    assert.equal(protectedRes.status, 401);

    const wrongTokenRes = await fetch(`${baseUrl}/api/transactions`, {
      headers: { 'X-Admin-Token': 'wrong-token' }
    });
    assert.equal(wrongTokenRes.status, 401);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);

    const registrationRes = await fetch(`${baseUrl}/api/registrations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Nisha Gupta', mobile: '9870012345' })
    });
    assert.equal(registrationRes.status, 201);
  });

  it('fails closed when no admin token has been configured', async () => {
    const app = createApp({ dbPath: ':memory:', adminToken: '' });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/users`);
      assert.equal(response.status, 503);
      const body = await response.json();
      assert.match(body.error, /ADMIN_API_TOKEN/);
    } finally {
      await new Promise((resolve) => app.server.close(resolve));
    }
  });

  it('rate-limits repeated registration attempts from one client', async () => {
    const app = createApp({ dbPath: ':memory:', adminToken: 'test-admin-token', registrationLimit: 2 });
    const rateServer = app.server;
    await new Promise((resolve) => rateServer.listen(0, '127.0.0.1', resolve));
    const address = rateServer.address();
    const rateUrl = `http://127.0.0.1:${address.port}`;
    try {
      const payload = JSON.stringify({ fullName: 'Rate Limit User', mobile: '9870012345' });
      for (let i = 0; i < 2; i += 1) {
        const accepted = await fetch(`${rateUrl}/api/registrations`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload
        });
        assert.notEqual(accepted.status, 429);
      }
      const limited = await fetch(`${rateUrl}/api/registrations`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload
      });
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get('retry-after')) > 0);
    } finally {
      await new Promise((resolve) => rateServer.close(resolve));
    }
  });
});
