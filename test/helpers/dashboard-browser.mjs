import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { FROM, TO } from '../fixtures/dashboard.mjs';

/** Optional real-browser check; requires agent-browser and its Chrome runtime. */
export async function verifyDashboardBrowser({ url, session, username, password }) {
  const directory = fileURLToPath(new URL(`../../artifacts/dashboard-reconciliation/${session}/`, import.meta.url));
  await mkdir(directory, { recursive: true });
  const run = (...args) => execFileSync('agent-browser', ['--session', session, ...args], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const region = title => `section[data-testid="data-testid Panel header ${title}"]`;
  let values;
  const readPanels = () => {
    const result = JSON.parse(run('--json', 'eval',
      'Object.fromEntries(Array.from(document.querySelectorAll("section[data-testid]")).filter(e => e.querySelector("h2")).map(e => [e.querySelector("h2").textContent, e.innerText.replace(/\\s+/g, "")]))'));
    assert.equal(result.success, true);
    values = result.data.result;
  };
  const text = title => values[title] ?? '';
  const stat = (title, expected) => assert.ok(text(title).endsWith(expected), `${title}: expected rendered ${expected}, got ${text(title)}`);
  const page = (from, to) => {
    const target = new URL('/d/mcp-analytics-overview/mcp-analytics', url);
    for (const [name, value] of Object.entries({ from: String(new Date(from).getTime()), to: String(new Date(to).getTime()),
      'var-project': 'reconciliation', 'var-server': 'fixture-mcp', 'var-environment': 'test', 'var-client': '$__all', kiosk: '1', refresh: '' })) {
      target.searchParams.set(name, value);
    }
    return target.href;
  };
  const waitState = (expected, tableValues) => {
    const checks = Object.entries(expected).map(([title, value]) =>
      `document.querySelector(${JSON.stringify(region(title))})?.innerText.replace(/\\s+/g, '').endsWith(${JSON.stringify(value)})`);
    for (const [title, value] of tableValues) checks.push(
      `document.querySelector(${JSON.stringify(region(title))})?.innerText.replace(/\\s+/g, '').includes(${JSON.stringify(value)})`);
    run('wait', '--fn', checks.join(' && '));
    readPanels();
  };
  try {
    run('batch', '--bail', 'set viewport 1600 1600', `open ${url}/login`,
      'wait --text "Welcome to Grafana"',
      `find role textbox fill ${JSON.stringify(username)} --name "Email or username"`,
      `find role textbox fill ${JSON.stringify(password)} --name "Password"`,
      'find role button click --name "Log in"', 'wait --text "MCP Analytics"', `open ${page(FROM, TO)}`);
    waitState({ 'Tool calls': '22', 'Active users': '7', 'Success rate': '70.0%',
      'p95 server duration': '211ms', 'Week-two return': '75.0%', 'Activation window still open': '1' },
    [['Tools', '195ms'], ['Coverage & cohort denominators', '90.9%86.4%07141create_report(tool)'],
      ['7-day activation', 'Eligibleusers7Firsttoolattempt6Successfulvalueaction4']]);
    // The demo header interpolates the selected project and server.
    run('wait', '--text', 'MCP Analytics · reconciliation · fixture-mcp · Synthetic demo');
    stat('Active users', '7'); stat('Tool calls', '22'); stat('Success rate', '70.0%');
    stat('p95 server duration', '211ms'); stat('Week-two return', '75.0%');
    stat('Activation window still open', '1');
    assert.ok(text('7-day activation').endsWith('Eligibleusers7Firsttoolattempt6Successfulvalueaction4'));
    assert.ok(text('Coverage & cohort denominators').endsWith('90.9%86.4%07141create_report(tool)'));
    for (const expected of ['90.9%', '86.4%']) assert.ok(text('Coverage & cohort denominators').includes(expected));
    for (const expected of ['71.4%', '66.7%', '207ms', '195ms']) assert.ok(text('Tools').includes(expected), `Tools: ${expected}`);
    run('screenshot', '--full', path.join(directory, 'full.png'));

    run('open', page(FROM, '2020-01-15T00:00:00.000Z'));
    waitState({ 'Tool calls': '10', 'Active users': '3', 'Success rate': '80.0%',
      'p95 server duration': '216ms', 'Week-two return': '—' }, [['Tools', '208ms'],
      ['Coverage & cohort denominators', '80.0%80.0%03103create_report(tool)'],
      ['7-day activation', 'Eligibleusers3Firsttoolattempt3Successfulvalueaction3']]);
    stat('Active users', '3'); stat('Success rate', '80.0%');
    stat('p95 server duration', '216ms'); stat('Week-two return', '—');
    assert.ok(text('7-day activation').endsWith('Eligibleusers3Firsttoolattempt3Successfulvalueaction3'));
    assert.ok(text('Coverage & cohort denominators').endsWith('80.0%80.0%03103create_report(tool)'));
    run('screenshot', '--full', path.join(directory, 'historical.png'));

    run('open', page('2019-12-01T00:00:00.000Z', FROM));
    waitState({ 'Tool calls': '0', 'Active users': '0', 'Success rate': '—', 'p95 server duration': '—',
      'Week-two return': '—', 'Activation window still open': '0' }, [['Tools', '—'], ['Clients', '—'],
      ['Coverage & cohort denominators', '——00000create_report(tool)'], ['7-day activation', 'Eligibleusers0Firsttoolattempt0Successfulvalueaction0']]);
    stat('Active users', '0'); stat('Success rate', '—'); stat('p95 server duration', '—');
    stat('Week-two return', '—'); stat('Activation window still open', '0');
    assert.ok(text('Tools').endsWith('—'));
    assert.ok(text('Clients').endsWith('—'));
    assert.ok(text('7-day activation').endsWith('Eligibleusers0Firsttoolattempt0Successfulvalueaction0'));
    assert.ok(text('Coverage & cohort denominators').endsWith('——00000create_report(tool)'));
    run('screenshot', '--full', path.join(directory, 'empty.png'));
    console.log(`Grafana browser reconciliation: rendered values, units, rounding, and empty states passed; screenshots: ${directory}`);
  } catch (error) {
    try {
      run('screenshot', '--full', path.join(directory, 'failure.png'));
      process.stderr.write(run('snapshot'));
    } catch { /* Preserve the original verification failure. */ }
    throw error;
  } finally { run('close'); }
}
