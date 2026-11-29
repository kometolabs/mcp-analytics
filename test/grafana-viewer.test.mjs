import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configFromEnv, setupViewer, viewerURLs, ViewerSetupError } from '../grafana/bootstrap-viewer.mjs';

const config = {
  url: 'http://grafana:3000', publicUrl: 'http://localhost:3100',
  adminUser: 'admin', adminPassword: 'PRIVATE_ADMIN_PASSWORD',
  viewerUser: 'viewer', viewerPassword: 'PRIVATE_VIEWER_PASSWORD',
};
const account = (overrides = {}) => ({ id: 7, login: 'viewer', isGrafanaAdmin: false,
  isDisabled: false, isExternal: false, orgId: 1, ...overrides });
const response = (data, status = 200) => new Response(JSON.stringify(data), { status });

// A small stateful Grafana fake exercises repeated setup against persisted users,
// independent organization roles, authentication, and mutable preferences.
function grafana({ user = null, role = 'Viewer', member = true, activeOrg = 1,
  storedPassword = config.viewerPassword, health = [], dashboardMissing = 0, currentUser } = {}) {
  const calls = [];
  let preferences;
  let elapsed = 0;
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const body = options.body === undefined ? undefined : JSON.parse(options.body);
    const auth = options.headers.Authorization && Buffer.from(options.headers.Authorization.slice(6), 'base64').toString();
    const asViewer = auth === `${config.viewerUser}:${storedPassword}`;
    const asAdmin = auth === `${config.adminUser}:${config.adminPassword}`;
    calls.push({ path, method: options.method, body, auth, timeoutSignal: options.signal });
    if (path === '/api/health') return response({ database: health.shift() ?? 'ok' });
    if (!asAdmin && !asViewer) return response({ message: 'Unauthorized' }, 401);
    if (path === '/api/dashboards/uid/mcp-analytics-overview') {
      return dashboardMissing-- > 0 ? response({}, 404) : response({ dashboard: { uid: 'mcp-analytics-overview' } });
    }
    if (path === '/api/users/lookup') {
      assert.equal(parsed.searchParams.get('loginOrEmail'), config.viewerUser);
      return user ? response(user) : response({}, 404);
    }
    if (path === '/api/admin/users' && options.method === 'POST') {
      assert.ok(asAdmin);
      assert.deepEqual(body, { login: 'viewer', password: config.viewerPassword, name: 'Analytics viewer', OrgId: 1 });
      user = account();
      storedPassword = body.password;
      return response({ id: user.id });
    }
    if (path === '/api/orgs/1/users' && options.method === 'GET') {
      assert.ok(asAdmin);
      return response(member ? [{ userId: user.id, role }] : []);
    }
    if (path === '/api/orgs/1/users' && options.method === 'POST') {
      assert.ok(asAdmin);
      assert.deepEqual(body, { loginOrEmail: 'viewer', role: 'Viewer' });
      member = true;
      role = body.role;
      return response({});
    }
    if (path === '/api/orgs/1/users/7' && options.method === 'PATCH') {
      assert.ok(asAdmin);
      assert.deepEqual(body, { role: 'Viewer' });
      role = body.role;
      return response({});
    }
    if (path === '/api/admin/users/7/password' && options.method === 'PUT') {
      assert.ok(asAdmin);
      storedPassword = body.password;
      return response({});
    }
    if (path === '/api/user') {
      assert.ok(asViewer);
      return response(currentUser ?? { ...user, orgId: activeOrg });
    }
    if (path === '/api/user/using/1') {
      assert.ok(asViewer);
      activeOrg = 1;
      return response({});
    }
    if (path === '/api/user/preferences') {
      assert.ok(asViewer);
      assert.equal(activeOrg, 1);
      assert.equal(role, 'Viewer');
      preferences = body;
      return response({});
    }
    assert.fail(`Unexpected endpoint: ${options.method} ${path}`);
  };
  return { calls, fetchImpl, now: () => elapsed, sleep: async ms => { elapsed += ms; },
    get state() { return { user, role, member, activeOrg, storedPassword, preferences, elapsed }; } };
}

const mutations = calls => calls.filter(call => call.method !== 'GET');

test('creates a dedicated Viewer after database and dashboard provisioning are ready', async () => {
  const server = grafana({ health: ['starting', 'ok'], dashboardMissing: 1, role: 'Editor' });
  const result = await setupViewer(config, server);
  assert.equal(server.state.elapsed, 2_000);
  assert.equal(server.state.role, 'Viewer');
  assert.deepEqual(server.state.preferences, {
    theme: 'dark', homeDashboardUID: 'mcp-analytics-overview', timezone: 'utc',
  });
  assert.equal(result.viewerUser, 'viewer');
  assert.equal(result.userId, 7);
  assert.equal(new URL(result.dashboardUrl).searchParams.get('kiosk'), '1');
  assert.equal(new URL(result.loginUrl).searchParams.get('redirectTo'),
    '/d/mcp-analytics-overview/mcp-analytics?kiosk=1');
  assert.ok(!JSON.stringify(result).includes('PRIVATE_'));
  assert.ok(server.calls.every(call => call.timeoutSignal instanceof AbortSignal));
});

test('repeated setup preserves an existing Viewer without creating users or resetting passwords', async () => {
  const server = grafana({ user: account() });
  await setupViewer(config, server);
  await setupViewer(config, server);
  assert.deepEqual(mutations(server.calls).map(call => call.path), ['/api/user/preferences', '/api/user/preferences']);
});

test('assigns missing membership to explicit organization 1 and switches Viewer context', async () => {
  const server = grafana({ user: account(), member: false, activeOrg: 2 });
  await setupViewer(config, server);
  assert.deepEqual(mutations(server.calls).map(call => [call.method, call.path]), [
    ['POST', '/api/orgs/1/users'], ['POST', '/api/user/using/1'], ['PUT', '/api/user/preferences'],
  ]);
  assert.equal(server.state.member, true);
  assert.equal(server.state.activeOrg, 1);
  assert.ok(!server.calls.some(call => call.path.startsWith('/api/org/')));
});

test('downgrades an existing organization Admin or Editor to Viewer', async () => {
  for (const role of ['Admin', 'Editor']) {
    const server = grafana({ user: account(), role });
    await setupViewer(config, server);
    assert.equal(server.state.role, 'Viewer');
    assert.equal(server.calls.filter(call => call.method === 'PATCH').length, 1);
  }
});

test('recovers a persisted managed account whose password differs from configuration', async () => {
  const server = grafana({ user: account(), storedPassword: 'OLD_PASSWORD' });
  await setupViewer(config, server);
  assert.equal(server.state.storedPassword, config.viewerPassword);
  assert.equal(server.calls.filter(call => call.path === '/api/user').length, 2);
  assert.equal(server.calls.filter(call => call.path.endsWith('/password')).length, 1);
});

test('refuses unsafe or ambiguous existing accounts before mutating them', async () => {
  for (const overrides of [
    { isGrafanaAdmin: true }, { isAdmin: true }, { isGrafanaAdmin: undefined },
    { login: 'someone-else' }, { isDisabled: true }, { isExternal: true }, { id: -1 },
  ]) {
    const server = grafana({ user: account(overrides) });
    await assert.rejects(setupViewer(config, server), ViewerSetupError);
    assert.equal(mutations(server.calls).length, 0);
  }
});

test('checks the authenticated Viewer identity before updating its preferences', async () => {
  for (const overrides of [{ id: 12 }, { isGrafanaAdmin: true }, { login: 'other' }]) {
    const server = grafana({ user: account(), currentUser: account(overrides) });
    await assert.rejects(setupViewer(config, server), ViewerSetupError);
    assert.equal(mutations(server.calls).length, 0);
  }
});

test('validates every configuration value before requests or mutations', async () => {
  for (const invalid of [
    { adminPassword: '' }, { viewerPassword: '' }, { viewerUser: 'ADMIN' },
    { viewerUser: 'viewer\nsecret' }, { adminUser: 'a:b' },
    { url: 'http://admin:secret@grafana:3000' }, { publicUrl: 'https://example.com/?secret=1' },
    { url: 'file:///tmp/grafana' }, { requestTimeoutMs: 0 }, { readinessTimeoutMs: Infinity },
  ]) {
    const server = grafana();
    await assert.rejects(setupViewer({ ...config, ...invalid }, server), ViewerSetupError);
    assert.equal(server.calls.length, 0);
  }
});

test('readiness has a total deadline and creates no account on timeout', async () => {
  const server = grafana({ dashboardMissing: 100 });
  await assert.rejects(setupViewer({ ...config, readinessTimeoutMs: 2_500 }, server), /did not become ready/);
  assert.equal(server.state.elapsed, 2_500);
  assert.equal(mutations(server.calls).length, 0);
});

test('request timeout also bounds a transport that never resolves', async () => {
  let aborted = false;
  const started = Date.now();
  await assert.rejects(setupViewer({ ...config, readinessTimeoutMs: 30, requestTimeoutMs: 5, pollIntervalMs: 1 }, {
    fetchImpl: async (_url, { signal }) => {
      signal.addEventListener('abort', () => { aborted = true; });
      return await new Promise(() => {});
    },
  }), /did not become ready/);
  assert.ok(aborted);
  assert.ok(Date.now() - started < 1_000);
});

test('errors never disclose API response bodies, credentials, or raw transport failures', async () => {
  const secret = 'PRIVATE_RESPONSE_OR_TRANSPORT_DATA';
  for (const failure of ['transport', 'http', 'json']) {
    const server = grafana({ user: account() });
    const fetchImpl = async (url, options) => {
      if (new URL(url).pathname === '/api/users/lookup') {
        if (failure === 'transport') throw new Error(`${secret} ${options.headers.Authorization}`);
        if (failure === 'http') return response({ message: `${secret} ${config.adminPassword}` }, 403);
        return new Response(secret);
      }
      return server.fetchImpl(url, options);
    };
    await assert.rejects(setupViewer(config, { ...server, fetchImpl }), error => {
      assert.ok(error instanceof ViewerSetupError);
      assert.ok(!error.message.includes('PRIVATE_'));
      assert.ok(!error.message.includes('Basic'));
      return true;
    });
    assert.equal(mutations(server.calls).length, 0);
  }
});

test('authentication failures during provisioning fail immediately', async () => {
  const server = grafana();
  await assert.rejects(setupViewer({ ...config, adminPassword: 'wrong' }, server), /HTTP 401/);
  assert.equal(server.state.elapsed, 0);
  assert.equal(mutations(server.calls).length, 0);
});

test('environment defaults and kiosk login redirects support a Grafana subpath', () => {
  assert.deepEqual(configFromEnv({ GRAFANA_ADMIN_PASSWORD: 'required' }), {
    url: undefined, publicUrl: undefined, adminUser: undefined, adminPassword: 'required',
    viewerUser: undefined, viewerPassword: undefined,
  });
  const urls = viewerURLs('https://example.com/grafana/');
  assert.equal(urls.dashboardUrl, 'https://example.com/grafana/d/mcp-analytics-overview/mcp-analytics?kiosk=1');
  assert.equal(new URL(urls.loginUrl).pathname, '/grafana/login');
  assert.equal(new URL(urls.loginUrl).searchParams.get('redirectTo'),
    '/grafana/d/mcp-analytics-overview/mcp-analytics?kiosk=1');
});
