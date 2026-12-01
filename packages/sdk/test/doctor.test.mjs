import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCli } from '../dist/cli.js';
import { runDoctor } from '../dist/doctor.js';

const KEY = 'PRIVATE_doctor_write_key_123';
const SECRET = 'PRIVATE_doctor_identity_secret_over_32_bytes';
const URL_ = `https://${KEY}@analytics.example.test/base/my-product`;

/** A fake receiver: answers by path; records what it was sent. */
function receiver({ health = 200, logs = 200, unreachable = false } = {}) {
  const requests = [];
  const fetch = async (input, init) => {
    requests.push({ url: String(input), init });
    if (unreachable) throw new TypeError('fetch failed');
    const status = String(input).endsWith('/health') ? health : logs;
    return new Response(status === 200 ? '{}' : 'PRIVATE_BODY', { status, headers: status >= 300 && status < 400 ? { location: 'https://elsewhere.test' } : {} });
  };
  return { fetch, requests };
}

const summary = report => report.checks.map(check => `${check.name}:${check.status}:${check.code}`);

test('a healthy setup passes every check with one empty, data-free batch', async () => {
  const { fetch, requests } = receiver();
  const report = await runDoctor({ env: { MCP_ANALYTICS_URL: URL_, MCP_ANALYTICS_IDENTITY_SECRET: SECRET }, fetch });
  assert.equal(report.ok, true);
  assert.deepEqual(summary(report), ['configuration:ok:configuration_ok', 'identity:ok:identity_ok',
    'receiver:ok:receiver_ok', 'write key:ok:write_key_ok', 'project:ok:project_ok']);
  assert.match(report.checks[0].message, /project my-product, server default, environment production, receiver https:\/\/analytics\.example\.test$/);
  assert.deepEqual(requests.map(request => [request.init.method, request.url]), [
    ['GET', 'https://analytics.example.test/base/health'], ['POST', 'https://analytics.example.test/base/v1/logs']]);
  const post = requests[1].init;
  assert.equal(post.body, '{"resourceLogs":[]}');
  assert.equal(post.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(post.headers['MCP-Analytics-Project'], 'my-product');
  assert.ok(requests.every(request => request.init.redirect === 'manual' && !request.url.includes(KEY)));
  assert.ok(!JSON.stringify(report).includes('PRIVATE_'), 'no keys, secrets, or bodies in the report');
});

test('each failure maps to its code; later checks are skipped where they cannot run', async () => {
  const env = { MCP_ANALYTICS_URL: URL_ };
  for (const [setup, expected, ok] of [
    [{ logs: 401 }, ['receiver:ok:receiver_ok', 'write key:fail:write_key_rejected', 'project:skip:skipped'], false],
    [{ logs: 403 }, ['receiver:ok:receiver_ok', 'write key:ok:write_key_ok', 'project:fail:project_rejected'], false],
    [{ logs: 307 }, ['receiver:ok:receiver_ok', 'write key:fail:redirected', 'project:skip:skipped'], false],
    [{ logs: 500 }, ['receiver:ok:receiver_ok', 'write key:fail:unexpected_status', 'project:skip:skipped'], false],
    [{ health: 503 }, ['receiver:fail:receiver_unhealthy', 'write key:ok:write_key_ok', 'project:ok:project_ok'], false],
    [{ health: 404 }, ['receiver:warn:health_not_found', 'write key:ok:write_key_ok', 'project:ok:project_ok'], true],
    [{ unreachable: true }, ['receiver:fail:receiver_unreachable', 'write key:skip:skipped', 'project:skip:skipped'], false],
  ]) {
    const report = await runDoctor({ env, fetch: receiver(setup).fetch });
    assert.deepEqual(summary(report).slice(2), expected, JSON.stringify(setup));
    assert.equal(report.checks[1].code, 'identity_missing');
    assert.equal(report.ok, ok);
    assert.ok(!JSON.stringify(report).includes('PRIVATE_'));
  }
  for (const [badEnv, code, message] of [
    [{}, 'url_missing', /^MCP_ANALYTICS_URL is not set/],
    [{ MCP_ANALYTICS_URL: 'https://analytics.example.test/demo' }, 'configuration_invalid', /^MCP_ANALYTICS_URL must look like/],
    [{ MCP_ANALYTICS_URL: URL_, MCP_ANALYTICS_IDENTITY_SECRET: 'PRIVATE_short' }, 'configuration_invalid', /^MCP_ANALYTICS_IDENTITY_SECRET must contain at least 32 bytes/],
  ]) {
    const { fetch, requests } = receiver();
    const report = await runDoctor({ env: badEnv, fetch });
    assert.deepEqual(report.checks.map(check => [check.name, check.status, check.code]), [['configuration', 'fail', code]]);
    assert.match(report.checks[0].message, message);
    assert.equal(requests.length, 0, 'no requests with an invalid configuration');
    assert.ok(!JSON.stringify(report).includes('PRIVATE_'));
  }
});

test('the CLI reads --url and --env-file, prints text or JSON, and sets the exit code', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'mcp-analytics-doctor-'));
  try {
    const file = path.join(directory, '.env');
    await writeFile(file, `MCP_ANALYTICS_URL=${URL_}\nMCP_ANALYTICS_IDENTITY_SECRET=${SECRET}\n`);
    const out = [];
    const io = { stdout: text => out.push(text), stderr: text => out.push(text), env: {}, fetch: receiver().fetch };
    assert.equal(await runCli(['doctor', '--env-file', file], io), 0);
    assert.match(out.at(-1), /^MCP analytics doctor\n {2}ok {4}configuration {2}project my-product/);
    assert.match(out.at(-1), /No problems found/);
    assert.equal(await runCli(['doctor', '--url', URL_, '--json'], { ...io, fetch: receiver({ logs: 401 }).fetch }), 1);
    assert.equal(JSON.parse(out.at(-1)).checks[3].code, 'write_key_rejected');
    // Text output names the failing codes and links the guide by full URL (no docs/ in the package).
    assert.equal(await runCli(['doctor', '--url', URL_], { ...io, fetch: receiver({ logs: 403 }).fetch }), 1);
    assert.match(out.at(-1), /the receiver does not accept project my-product;/);
    assert.match(out.at(-1), /\nProblems found \(project_rejected\)\. See https:\/\/github\.com\/kometolabs\/mcp-analytics\/blob\/main\/docs\/troubleshooting\.md#doctor-codes$/);
    assert.ok(!out.join('\n').includes('PRIVATE_'));
    assert.equal(await runCli([], io), 2);
    assert.equal(await runCli(['bogus'], io), 2);
    assert.equal(await runCli(['doctor', '--nope'], io), 2);
    assert.equal(await runCli(['doctor', '--env-file', path.join(directory, 'missing')], io), 2);
    assert.equal(await runCli(['--help'], io), 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
