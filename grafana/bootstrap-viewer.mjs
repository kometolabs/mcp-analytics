import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const dashboardUID = 'mcp-analytics-overview';
const organizationId = 1;

// Only our own messages leave this script. Grafana responses and transport errors
// can contain credentials or request data and must never become log messages.
export class ViewerSetupError extends Error {}

function fail(message) { throw new ViewerSetupError(message); }

function baseURL(value, name) {
  let url;
  try { url = new URL(value); } catch { fail(`${name} must be an HTTP or HTTPS URL.`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    fail(`${name} must be an HTTP or HTTPS URL without credentials, query, or fragment.`);
  }
  return url.href.replace(/\/+$/, '');
}

function login(value, name) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[:\x00-\x1f\x7f]/.test(value)) {
    fail(`${name} must be a nonempty login without surrounding whitespace, colons, or control characters.`);
  }
  return value;
}

function password(value, name) {
  if (typeof value !== 'string' || !value.length) fail(`${name} is required.`);
  return value;
}

function duration(value, fallback, name) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) fail(`${name} must be a positive integer.`);
  return result;
}

function validateConfig(input) {
  const config = {
    url: baseURL(input.url ?? 'http://grafana:3000', 'GRAFANA_URL'),
    publicUrl: baseURL(input.publicUrl ?? 'http://localhost:3100', 'GRAFANA_PUBLIC_URL'),
    adminUser: login(input.adminUser ?? 'admin', 'GRAFANA_ADMIN_USER'),
    adminPassword: password(input.adminPassword, 'GRAFANA_ADMIN_PASSWORD'),
    viewerUser: login(input.viewerUser ?? 'viewer', 'GRAFANA_VIEWER_USER'),
    viewerPassword: password(input.viewerPassword ?? 'local-demo-viewer', 'GRAFANA_VIEWER_PASSWORD'),
    readinessTimeoutMs: duration(input.readinessTimeoutMs, 120_000, 'readinessTimeoutMs'),
    requestTimeoutMs: duration(input.requestTimeoutMs, 5_000, 'requestTimeoutMs'),
    pollIntervalMs: duration(input.pollIntervalMs, 1_000, 'pollIntervalMs'),
  };
  if (config.adminUser.toLowerCase() === config.viewerUser.toLowerCase()) {
    fail('GRAFANA_VIEWER_USER must be different from GRAFANA_ADMIN_USER.');
  }
  return config;
}

export function viewerURLs(publicUrl = 'http://localhost:3100') {
  const base = baseURL(publicUrl, 'GRAFANA_PUBLIC_URL');
  const dashboard = new URL(`${base}/d/${dashboardUID}/mcp-analytics?kiosk=1`);
  const login = new URL(`${base}/login`);
  login.searchParams.set('redirectTo', `${dashboard.pathname}${dashboard.search}`);
  return { dashboardUrl: dashboard.href, loginUrl: login.href };
}

export function configFromEnv(env = process.env) {
  return {
    url: env.GRAFANA_URL,
    publicUrl: env.GRAFANA_PUBLIC_URL,
    adminUser: env.GRAFANA_ADMIN_USER,
    adminPassword: env.GRAFANA_ADMIN_PASSWORD,
    viewerUser: env.GRAFANA_VIEWER_USER,
    viewerPassword: env.GRAFANA_VIEWER_PASSWORD,
  };
}

function userId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) fail('Grafana returned an invalid user identity.');
  return id;
}

function assertManagedViewer(user, viewerUser, expectedId) {
  const id = userId(user?.id);
  if (user.isGrafanaAdmin !== false || user.isAdmin === true) {
    fail('Refusing to manage a Grafana server administrator as the Viewer.');
  }
  if (typeof user.login !== 'string' || user.login.toLowerCase() !== viewerUser.toLowerCase() ||
      (expectedId !== undefined && id !== expectedId)) {
    fail('Grafana returned a different user than the configured Viewer.');
  }
  if (user.isDisabled === true || user.isExternal === true) {
    fail('The configured Viewer must be an enabled, locally managed Grafana user.');
  }
  return id;
}

export async function setupViewer(input = {}, { fetchImpl = fetch, sleep = delay, now = Date.now } = {}) {
  // Complete validation before the first request or any account mutation.
  const config = validateConfig(input);
  const basic = (user, secret) => `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}`;
  const adminAuth = basic(config.adminUser, config.adminPassword);
  const viewerAuth = basic(config.viewerUser, config.viewerPassword);

  async function request(method, path, { auth = adminAuth, body, statuses = [200], json = false,
    operation = 'Grafana request', timeoutMs = config.requestTimeoutMs } = {}) {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        (async () => {
          const response = await fetchImpl(`${config.url}${path}`, {
            method, redirect: 'error', signal: controller.signal,
            headers: { Accept: 'application/json', ...(auth ? { Authorization: auth } : {}),
              ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          if (!statuses.includes(response.status)) fail(`${operation} failed (HTTP ${response.status}).`);
          let data;
          if (json && response.status >= 200 && response.status < 300) {
            try { data = await response.json(); } catch { fail(`${operation} returned invalid JSON.`); }
          }
          return { status: response.status, data };
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new ViewerSetupError(`${operation} timed out.`));
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      if (error instanceof ViewerSetupError) throw error;
      fail(`${operation} could not connect to Grafana.`);
    } finally { clearTimeout(timer); }
  }

  const deadline = now() + config.readinessTimeoutMs;
  let ready = false;
  while (now() < deadline) {
    try {
      const health = await request('GET', '/api/health', { auth: null, json: true,
        operation: 'Grafana health check', timeoutMs: Math.min(config.requestTimeoutMs, deadline - now()),
        statuses: [200, 500, 502, 503, 504] });
      if (health.status === 200 && health.data?.database === 'ok' && now() < deadline) {
        const dashboard = await request('GET', `/api/dashboards/uid/${dashboardUID}`, { json: true,
          operation: 'Analytics dashboard readiness check',
          timeoutMs: Math.min(config.requestTimeoutMs, deadline - now()), statuses: [200, 404, 502, 503, 504] });
        if (dashboard.status === 200 && dashboard.data?.dashboard?.uid === dashboardUID) { ready = true; break; }
      }
    } catch (error) {
      // Startup and provisioning may briefly refuse connections or time out.
      // Authentication and other HTTP failures need an immediate, actionable exit.
      if (!(error instanceof ViewerSetupError) || !/could not connect|timed out/.test(error.message)) throw error;
    }
    const remaining = deadline - now();
    if (remaining > 0) await sleep(Math.min(config.pollIntervalMs, remaining));
  }
  if (!ready) fail('Grafana and the analytics dashboard did not become ready before the timeout.');

  const lookupPath = `/api/users/lookup?loginOrEmail=${encodeURIComponent(config.viewerUser)}`;
  let lookup = await request('GET', lookupPath, { json: true, statuses: [200, 404], operation: 'Viewer lookup' });
  let createdId;
  if (lookup.status === 404) {
    const created = await request('POST', '/api/admin/users', { json: true,
      operation: 'Viewer creation', body: { login: config.viewerUser, password: config.viewerPassword,
        name: 'Analytics viewer', OrgId: organizationId } });
    createdId = userId(created.data?.id);
    lookup = await request('GET', lookupPath, { json: true, operation: 'Created Viewer lookup' });
  }
  const id = assertManagedViewer(lookup.data, config.viewerUser, createdId);

  const members = await request('GET', `/api/orgs/${organizationId}/users`, {
    json: true, operation: 'Viewer organization lookup' });
  if (!Array.isArray(members.data)) fail('Grafana returned an invalid organization membership list.');
  const membership = members.data.find(member => Number(member.userId) === id);
  if (!membership) {
    await request('POST', `/api/orgs/${organizationId}/users`, { operation: 'Viewer organization assignment',
      body: { loginOrEmail: config.viewerUser, role: 'Viewer' } });
  } else if (membership.role !== 'Viewer') {
    await request('PATCH', `/api/orgs/${organizationId}/users/${id}`, {
      operation: 'Viewer role assignment', body: { role: 'Viewer' } });
  }

  let current = await request('GET', '/api/user', { auth: viewerAuth, json: true,
    statuses: [200, 401], operation: 'Viewer authentication' });
  if (current.status === 401) {
    // This named account is managed by this setup. Apply the configured password
    // on an existing volume, so the documented credentials remain authoritative.
    await request('PUT', `/api/admin/users/${id}/password`, {
      operation: 'Viewer password update', body: { password: config.viewerPassword } });
    current = await request('GET', '/api/user', { auth: viewerAuth, json: true,
      operation: 'Viewer authentication after password update' });
  }
  assertManagedViewer(current.data, config.viewerUser, id);
  if (Number(current.data.orgId) !== organizationId) {
    await request('POST', `/api/user/using/${organizationId}`, { auth: viewerAuth,
      operation: 'Viewer active organization update' });
  }
  await request('PUT', '/api/user/preferences', { auth: viewerAuth, operation: 'Viewer preferences update',
    body: { theme: 'dark', homeDashboardUID: dashboardUID, timezone: 'utc' } });

  return { viewerUser: config.viewerUser, userId: id, ...viewerURLs(config.publicUrl) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await setupViewer(configFromEnv());
    console.log(`Grafana Viewer ready: ${result.viewerUser}`);
    console.log(`Dashboard: ${result.dashboardUrl}`);
    console.log(`Login: ${result.loginUrl}`);
  } catch (error) {
    console.error(error instanceof ViewerSetupError ? error.message : 'Grafana Viewer setup failed.');
    process.exitCode = 1;
  }
}
