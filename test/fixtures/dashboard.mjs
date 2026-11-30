// Expected results are hand-calculated in docs/dashboard-reconciliation.md.
// Do not derive them from the dashboard SQL or the cohort view.
const DAY = 86_400_000;
export const FROM = '2020-01-01T00:00:00.000Z';
export const TO = '2020-02-01T00:00:00.000Z';
export const SELECTION = { project: ['reconciliation'], server: ['fixture-mcp'], environment: ['test'] };
// The ledger predates the existing-user window, so the baseline dataset sets it
// to zero days. Cases that exercise the window configure it explicitly.
export const DATASET = { project: 'reconciliation', server: 'fixture-mcp', environment: 'test',
  tool: 'create_report', mode: 'tool', days: 0 };
const literal = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${value.replaceAll("'", "''")}'`;
export function settingsSql(rows) {
  return `INSERT INTO mcp_analytics.project_settings
  (project_id,server_id,environment,value_tool,value_mode,existing_user_days)
  VALUES ${rows.map(row => `(${[row.project, row.server, row.environment, row.tool, row.mode, row.days].map(literal).join(',')})`).join(', ')}`;
}
export const SETTINGS = settingsSql([DATASET]);

export function fixture() {
  let sequence = 0;
  const event = (subject, day, fields = {}) => ({
    schemaVersion: 1, projectId: 'reconciliation', serverId: 'fixture-mcp', environment: 'test',
    eventId: `10000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
    occurredAt: `2020-01-${day}T00:00:00.000Z`,
    ...(subject ? { subjectHash: String(parseInt(subject, 36) - 9).padStart(64, '0'),
      identityKeyVersion: 'v1', subjectType: 'user' } : {}), ...fields,
  });
  const auth = (subject, day, client) => event(subject, day, { kind: 'authorization', clientApplication: client });
  const call = (subject, day, tool, duration, outcome = 'ok', client = 'claude', overrides = {}) => event(subject, day, {
    kind: 'tool_call', toolName: tool, durationMs: duration, outcome, clientApplication: client, ...overrides,
  });
  const search = (subject, day, duration, outcome, client, overrides) => call(subject, day, 'search_documents', duration, outcome, client, overrides);
  const value = (subject, day, duration, outcome, client, overrides) => call(subject, day, 'create_report', duration, outcome, client, overrides);
  const base = [
    auth('A', '01', 'claude'), search('A', '01', 10), value('A', '02', 20), value('A', '09', 30),
    auth('B', '03', 'chatgpt'), search('B', '03', 40, 'tool_error', 'chatgpt'),
    value('B', '05', 50, 'ok', 'chatgpt'), value('B', '19', 60, 'ok', 'chatgpt'),
    auth('C', '10', 'claude'),
    search('D', '20', 70, 'input_required', 'unknown'), value('D', '21', 80, 'tool_error', 'cursor'),
    value('D', '27', 90, 'ok', 'cursor'),
    auth('E', '27', 'claude'), search('E', '27', 100), value('E', '28', 110),
    auth('F', '15', 'chatgpt'), search('F', '15', 120, 'exception', 'chatgpt'),
    value('F', '17', 130, 'ok', 'chatgpt'), value('F', '24', 140, 'ok', 'cursor'),
    search('G', '01', 150, 'ok', undefined, { clientApplication: undefined }),
    value('G', '02', 160), value('G', '09', 170, 'ok', 'chatgpt'),
    auth('H', '18', 'cursor'), value('H', '19', 180, 'input_required', 'cursor'),
    value('H', '22', 190, 'tool_error', 'cursor'), value('H', '24', 200, 'exception', 'cursor'),
    search(null, '04', 210), value(null, '04', 220, 'exception', 'unknown'),
  ];
  return { base, auth, search, value, event };
}

const table = (columns, rows) => rows.map(values => Object.fromEntries(columns.map((key, index) => [key, values[index]])));
// coverage lists identified %, known-client %, and the four adoption
// denominators; existing users and the value-action label are separate.
export function report({ users = 0, calls = 0, success = null, p95 = null, activity = [], tools = [], clients = [],
  activation = [0, 0, 0], retention = null, pending = 0, coverage = [null, null, 0, 0, 0, 0],
  existing = 0, value = 'create_report (tool)' } = {}) {
  return {
    'Active users': [{ 'Active users': users }], 'Tool calls': [{ 'Tool calls': calls }],
    'Success rate': [{ 'Success rate': success }], 'p95 server duration': [{ 'p95 server duration': p95 }],
    Activity: table(['time', 'Tool calls', 'Active users'], activity.map(([day, count, active]) => [`2020-01-${day}T00:00:00.000Z`, count, active])),
    Tools: table(['Tool', 'Calls', 'Success', 'p95'], tools),
    Clients: table(['Client', 'Calls', 'Active users', 'Success'], clients),
    '7-day activation': table(['Eligible users', 'First tool attempt', 'Successful value action'], [activation]),
    'Week-two return': [{ 'Week-two return': retention }],
    'Activation window still open': [{ 'Pending users': pending }],
    'Coverage & cohort denominators': table(['Identified calls', 'Known-client calls', 'Existing users',
      'Activation eligible', 'Activation pending', 'Retention eligible', 'Retention pending', 'Value action'],
    [[coverage[0], coverage[1], existing, ...coverage.slice(2), value]]),
  };
}

export const FULL = {
  users: 7, calls: 22, success: 70, p95: 210.5,
  activity: [['01', 2, 2], ['02', 2, 2], ['03', 1, 1], ['04', 2, 0], ['05', 1, 1], ['09', 2, 2],
    ['15', 1, 1], ['17', 1, 1], ['19', 2, 2], ['20', 1, 1], ['21', 1, 1], ['22', 1, 1], ['24', 2, 2], ['27', 2, 2], ['28', 1, 1]],
  tools: [['create_report', 15, 100 * 10 / 14, 207], ['search_documents', 7, 100 * 4 / 6, 195]],
  clients: [['claude', 7, 3, 100], ['chatgpt', 6, 3, 100 * 4 / 6], ['cursor', 6, 3, 40], ['unknown', 3, 2, 50]],
  activation: [7, 6, 4], retention: 75, pending: 1, coverage: [100 * 20 / 22, 100 * 19 / 22, 7, 1, 4, 1],
};
export const CLAUDE = {
  users: 3, calls: 7, success: 100, p95: 195,
  activity: [['01', 1, 1], ['02', 2, 2], ['04', 1, 0], ['09', 1, 1], ['27', 1, 1], ['28', 1, 1]],
  tools: [['create_report', 4, 100, 152.5], ['search_documents', 3, 100, 199]],
  clients: [['claude', 7, 3, 100]], activation: [2, 1, 1], retention: 100, pending: 1,
  coverage: [100 * 6 / 7, 100, 2, 1, 1, 1],
};

// Each case checks every data panel, including all rows in both breakdowns and
// the activity series. Fixture dates are historical so expected values do not
// drift with the wall clock or synthetic live-demo traffic.
export const CASES = [
  { name: 'all panels, all clients, duplicate deliveries, and isolated dimensions', expected: report(FULL),
    events: f => [...f.base,
      { ...f.base[1], projectId: 'other-project' },
      f.value('A', '02', 999, 'ok', 'claude', { serverId: 'other-server' }),
      f.value('A', '02', 999, 'ok', 'claude', { environment: 'other-environment' })], duplicate: true },
  { name: 'Claude activity and cohort-entry attribution', client: 'claude', expected: report(CLAUDE) },
  { name: 'multiple client selections count a cross-client user once', selection: { client: ['claude', 'chatgpt'] }, expected: report({
    users: 5, calls: 13, success: 100 * 11 / 13, p95: 186,
    activity: [['01', 1, 1], ['02', 2, 2], ['03', 1, 1], ['04', 1, 0], ['05', 1, 1], ['09', 2, 2],
      ['15', 1, 1], ['17', 1, 1], ['19', 1, 1], ['27', 1, 1], ['28', 1, 1]],
    tools: [['create_report', 8, 100, 166.5], ['search_documents', 5, 60, 192]],
    clients: [['claude', 7, 3, 100], ['chatgpt', 6, 3, 100 * 4 / 6]],
    activation: [4, 3, 3], retention: 100 * 2 / 3, pending: 1, coverage: [100 * 12 / 13, 100, 4, 1, 3, 1],
  }) },
  { name: 'ChatGPT activity and cohort-entry attribution', client: 'chatgpt', expected: report({
    users: 3, calls: 6, success: 100 * 4 / 6, p95: 160,
    activity: [['03', 1, 1], ['05', 1, 1], ['09', 1, 1], ['15', 1, 1], ['17', 1, 1], ['19', 1, 1]],
    tools: [['create_report', 4, 100, 164], ['search_documents', 2, 0, 116]],
    clients: [['chatgpt', 6, 3, 100 * 4 / 6]], activation: [2, 2, 2], retention: 50, coverage: [100, 100, 2, 0, 2, 0],
  }) },
  { name: 'Cursor participation does not move cohort ownership', client: 'cursor', expected: report({
    users: 3, calls: 6, success: 40, p95: 198,
    activity: [['19', 1, 1], ['21', 1, 1], ['22', 1, 1], ['24', 2, 2], ['27', 1, 1]],
    tools: [['create_report', 6, 40, 198]], clients: [['cursor', 6, 3, 40]], activation: [1, 1, 0], coverage: [100, 100, 1, 0, 0, 0],
  }) },
  { name: 'unknown client and missing client stay visible', client: 'unknown', expected: report({
    users: 2, calls: 3, success: 50, p95: 216.5, activity: [['01', 1, 1], ['04', 1, 0], ['20', 1, 1]],
    tools: [['search_documents', 2, 100, 150], ['create_report', 1, 0, 220]],
    clients: [['unknown', 3, 2, 50]], activation: [2, 2, 1], retention: 100, coverage: [100 * 2 / 3, 0, 2, 0, 1, 0],
  }) },
  { name: 'historical cutoff excludes later activity and incomplete follow-up', to: '2020-01-15T00:00:00.000Z', expected: report({
    users: 3, calls: 10, success: 80, p95: 215.5,
    activity: [['01', 2, 2], ['02', 2, 2], ['03', 1, 1], ['04', 2, 0], ['05', 1, 1], ['09', 2, 2]],
    tools: [['create_report', 6, 100 * 5 / 6, 207.5], ['search_documents', 4, 75, 201]],
    clients: [['claude', 5, 2, 100], ['chatgpt', 3, 2, 100 * 2 / 3], ['unknown', 2, 1, 50]],
    activation: [3, 3, 3], pending: 1, coverage: [80, 80, 3, 1, 0, 3],
  }) },
  { name: 'anonymous activity has usage and no user denominators', from: '2020-01-04T00:00:00.000Z', to: '2020-01-05T00:00:00.000Z', expected: report({
    calls: 2, success: 50, p95: 219.5, activity: [['04', 2, 0]],
    tools: [['create_report', 1, 0, 220], ['search_documents', 1, 100, 210]],
    clients: [['claude', 1, 0, 100], ['unknown', 1, 0, 0]], coverage: [0, 50, 0, 0, 0, 0],
  }) },
  { name: 'empty client returns zero counts and unavailable rates', client: "unmatched'client", expected: report() },
  { name: 'empty project selection cannot leak another project', selection: { project: ['empty-project'] },
    expected: report({ activation: [0, 0, null], value: 'Not configured' }) },
  { name: 'a range before any event is empty', from: '2019-12-01T00:00:00.000Z', to: FROM, expected: report() },
  { name: 'retention becomes eligible exactly after fourteen complete days', to: '2020-01-31T00:00:00.000Z', expected: report(FULL) },
  { name: 'one millisecond before retention maturity remains pending', to: '2020-01-30T23:59:59.999Z', expected: report({
    ...FULL, retention: 100 * 2 / 3, coverage: [100 * 20 / 22, 100 * 19 / 22, 7, 1, 3, 2],
  }) },
  { name: 'activation becomes eligible exactly after seven complete days', to: '2020-02-03T00:00:00.000Z', expected: report({
    ...FULL, activation: [8, 7, 5], pending: 0, coverage: [100 * 20 / 22, 100 * 19 / 22, 8, 0, 4, 1],
  }) },
  { name: 'intermediate-only attempts have no success or duration sample', events: f => [f.search('A', '01', 9999, 'input_required')], expected: report({
    users: 1, calls: 1, activity: [['01', 1, 1]], tools: [['search_documents', 1, null, null]],
    clients: [['claude', 1, 1, null]], activation: [1, 1, 0], coverage: [100, 100, 1, 0, 0, 0],
  }) },
  { name: 'authorization-only users remain in activation denominator', events: f => [f.auth('A', '01', 'claude')], expected: report({
    activation: [1, 0, 0], coverage: [null, null, 1, 0, 0, 0],
  }) },
  { name: 'key versions and multi-server/environment selections preserve identity scopes',
    selection: { server: ['fixture-mcp', 'second-mcp'], environment: ['test', 'second'] },
    settings: [DATASET, { ...DATASET, server: 'second-mcp' }, { ...DATASET, environment: 'second' }],
    events: f => [f.value('A', '01', 10), f.value('A', '01', 20, 'ok', 'claude', { identityKeyVersion: 'v2' }),
      f.value('A', '01', 30, 'ok', 'claude', { serverId: 'second-mcp' }),
      f.value('A', '01', 40, 'ok', 'claude', { environment: 'second' })],
    expected: report({ users: 2, calls: 4, success: 100, p95: 38.5, activity: [['01', 4, 2]],
      tools: [['create_report', 4, 100, 38.5]], clients: [['claude', 4, 2, 100]],
      activation: [4, 4, 4], retention: 0, coverage: [100, 100, 4, 0, 4, 0] }),
  },
  { name: 'activity uses a half-open range with millisecond boundaries', from: '2020-01-02T00:00:00.000Z', to: '2020-01-03T00:00:00.000Z',
    events: f => [f.search('A', '01', 900, 'ok', 'claude', { occurredAt: '2020-01-01T23:59:59.999Z' }),
      f.search('B', '02', 10), f.search('C', '02', 20, 'ok', 'claude', { occurredAt: '2020-01-02T23:59:59.999Z' }),
      f.search('D', '03', 900)],
    expected: report({ users: 2, calls: 2, success: 100, p95: 19.5, activity: [['02', 2, 2]],
      tools: [['search_documents', 2, 100, 19.5]], clients: [['claude', 2, 2, 100]], pending: 2, coverage: [100, 100, 0, 2, 0, 0] }),
  },
  { name: 'multi-project selection isolates the same subject and event IDs', selection: { project: ['reconciliation', 'second-project'] },
    settings: [DATASET, { ...DATASET, project: 'second-project' }],
    events: f => { const first = f.value('A', '01', 10); return [first, { ...first, projectId: 'second-project', durationMs: 20 }]; },
    expected: report({ users: 2, calls: 2, success: 100, p95: 19.5, activity: [['01', 2, 2]],
      tools: [['create_report', 2, 100, 19.5]], clients: [['claude', 2, 2, 100]],
      activation: [2, 2, 2], retention: 0, coverage: [100, 100, 2, 0, 2, 0] }),
  },
  { name: 'application completion drives adoption without inflating tool counts',
    settings: [{ ...DATASET, tool: null, mode: 'application' }],
    events: f => [f.auth('A', '01', 'claude'), f.value('A', '02', 10),
      f.event('A', '03', { kind: 'value_completed', clientApplication: 'claude' }),
      f.event('A', '10', { kind: 'value_completed', clientApplication: 'cursor' })],
    expected: report({ users: 1, calls: 1, success: 100, p95: 10, activity: [['02', 1, 1]],
      tools: [['create_report', 1, 100, 10]], clients: [['claude', 1, 1, 100]],
      activation: [1, 1, 1], retention: 100, coverage: [100, 100, 1, 0, 1, 0], value: 'Application completion' }),
  },
  { name: 'an activation exactly at the historical cutoff is still unobserved', to: '2020-01-05T00:00:00.000Z',
    events: f => [f.auth('A', '01', 'claude'), f.value('A', '05', 10)],
    expected: report({ pending: 1, coverage: [null, null, 0, 1, 0, 0] }),
  },
  { name: 'later authorization cannot rewrite an earlier historical cohort', to: '2020-01-15T00:00:00.000Z',
    events: f => [f.search('A', '01', 10, 'ok', 'unknown'), f.auth('A', '20', 'claude'), f.value('A', '21', 20)],
    expected: report({ users: 1, calls: 1, success: 100, p95: 10, activity: [['01', 1, 1]],
      tools: [['search_documents', 1, 100, 10]], clients: [['unknown', 1, 1, 100]],
      activation: [1, 1, 0], coverage: [100, 0, 1, 0, 0, 0] }),
  },
  { name: 'later authorization does not re-date an existing first-observed cohort',
    events: f => [f.search('A', '01', 10, 'ok', 'unknown'), f.auth('A', '20', 'claude'), f.value('A', '21', 20)],
    expected: report({ users: 1, calls: 2, success: 100, p95: 19.5, activity: [['01', 1, 1], ['21', 1, 1]],
      tools: [['create_report', 1, 100, 20], ['search_documents', 1, 100, 10]],
      clients: [['claude', 1, 1, 100], ['unknown', 1, 1, 100]],
      activation: [1, 1, 0], coverage: [100, 50, 1, 0, 0, 0] }),
  },
  { name: 'Cohort filter: authorization cohorts only', selection: { cohort: ['authorization'] }, expected: report({
    ...FULL, activation: [5, 4, 3], retention: 100 * 2 / 3, coverage: [100 * 20 / 22, 100 * 19 / 22, 5, 1, 3, 1],
  }) },
  { name: 'Cohort filter: first-observed cohorts only', selection: { cohort: ['first_observed'] }, expected: report({
    ...FULL, activation: [2, 2, 1], retention: 100, pending: 0, coverage: [100 * 20 / 22, 100 * 19 / 22, 2, 0, 1, 0],
  }) },
  { name: 'existing users inside the installation window leave adoption', settings: [{ ...DATASET, days: 14 }],
    events: f => [f.search('A', '01', 10),
      f.search('B', '14', 20, 'ok', 'claude', { occurredAt: '2020-01-14T23:59:59.999Z' }),
      f.search('C', '15', 30), f.value('C', '16', 40),
      f.auth('D', '03', 'claude'), f.value('D', '04', 50), f.value('D', '12', 60)],
    expected: report({ users: 4, calls: 6, success: 100, p95: 57.5,
      activity: [['01', 1, 1], ['04', 1, 1], ['12', 1, 1], ['14', 1, 1], ['15', 1, 1], ['16', 1, 1]],
      tools: [['create_report', 3, 100, 59], ['search_documents', 3, 100, 29]], clients: [['claude', 6, 4, 100]],
      activation: [2, 2, 2], retention: 50, coverage: [100, 100, 2, 0, 2, 0], existing: 2 }),
  },
  { name: 'key rotation starts a new existing-user window', settings: [{ ...DATASET, days: 14 }],
    events: f => [f.search('A', '01', 10), f.search('A', '20', 20, 'ok', 'claude', { identityKeyVersion: 'v2' }),
      f.search('B', '22', 30, 'ok', 'claude', { identityKeyVersion: 'v2' }),
      f.value('B', '23', 40, 'ok', 'claude', { identityKeyVersion: 'v2' }), f.search('C', '18', 50)],
    expected: report({ users: 4, calls: 5, success: 100, p95: 48,
      activity: [['01', 1, 1], ['18', 1, 1], ['20', 1, 1], ['22', 1, 1], ['23', 1, 1]],
      tools: [['search_documents', 4, 100, 47], ['create_report', 1, 100, 40]], clients: [['claude', 5, 4, 100]],
      activation: [1, 1, 0], coverage: [100, 100, 1, 0, 0, 0], existing: 3 }),
  },
  { name: 'unconfigured value action is unavailable, not zero', settings: [], expected: report({
    ...FULL, activation: [6, 5, null], retention: null, coverage: [100 * 20 / 22, 100 * 19 / 22, 6, 1, 0, 0],
    existing: 1, value: 'Not configured',
  }) },
  { name: 'different value definitions in one selection are labelled mixed',
    selection: { server: ['fixture-mcp', 'second-mcp'] },
    settings: [DATASET, { ...DATASET, server: 'second-mcp', tool: null, mode: 'application' }],
    events: f => [f.value('A', '01', 10), f.value('B', '02', 20, 'ok', 'claude', { serverId: 'second-mcp' }),
      f.event('B', '03', { kind: 'value_completed', clientApplication: 'claude', serverId: 'second-mcp' })],
    expected: report({ users: 2, calls: 2, success: 100, p95: 19.5, activity: [['01', 1, 1], ['02', 1, 1]],
      tools: [['create_report', 2, 100, 19.5]], clients: [['claude', 2, 2, 100]],
      activation: [2, 2, 2], retention: 0, coverage: [100, 100, 2, 0, 2, 0], value: 'Mixed' }),
  },
  { name: 'future range end is capped at the actual observation time', to: new Date(Date.now() + 2 * 365 * DAY).toISOString(),
    events: f => [f.search('A', '01', 10), f.value('B', '01', 900, 'ok', 'claude', {
      occurredAt: new Date(Date.now() + 365 * DAY).toISOString() })],
    expected: report({ users: 1, calls: 1, success: 100, p95: 10, activity: [['01', 1, 1]],
      tools: [['search_documents', 1, 100, 10]], clients: [['claude', 1, 1, 100]],
      activation: [1, 1, 0], coverage: [100, 100, 1, 0, 0, 0] }),
  },
];

export const LATE_VALUE = report({ ...FULL, users: 8, calls: 23, success: 100 * 15 / 21, p95: 220,
  activity: [...FULL.activity.slice(0, 6), ['11', 1, 1], ...FULL.activity.slice(6)],
  tools: [['create_report', 16, 100 * 11 / 15, 223], ['search_documents', 7, 100 * 4 / 6, 195]],
  clients: [['claude', 7, 3, 100], ['cursor', 7, 4, 50], ['chatgpt', 6, 3, 100 * 4 / 6], ['unknown', 3, 2, 50]],
  activation: [7, 7, 5], retention: 60, coverage: [100 * 21 / 23, 100 * 20 / 23, 7, 1, 5, 1],
});

// Retention purge: history start moves from Jan 1 to Jan 11 (settings: 14 days).
export const PURGE_SETTINGS = [{ ...DATASET, days: 14 }];
export const PURGE_CUTOFF = '2020-01-10T00:00:00.000Z';
export const purgeEvents = f => [f.search('A', '01', 10), f.value('A', '12', 20), f.value('A', '24', 30),
  f.search('B', '11', 40), f.value('B', '13', 50), f.search('C', '26', 60), f.search('D', '20', 70)];
export const BEFORE_PURGE = report({ users: 4, calls: 7, success: 100, p95: 67,
  activity: [['01', 1, 1], ['11', 1, 1], ['12', 1, 1], ['13', 1, 1], ['20', 1, 1], ['24', 1, 1], ['26', 1, 1]],
  tools: [['search_documents', 4, 100, 68.5], ['create_report', 3, 100, 48]], clients: [['claude', 7, 4, 100]],
  activation: [1, 1, 0], pending: 1, coverage: [100, 100, 1, 1, 0, 0], existing: 2 });
export const AFTER_PURGE = report({ users: 4, calls: 6, success: 100, p95: 67.5,
  activity: [['11', 1, 1], ['12', 1, 1], ['13', 1, 1], ['20', 1, 1], ['24', 1, 1], ['26', 1, 1]],
  tools: [['create_report', 3, 100, 48], ['search_documents', 3, 100, 69]], clients: [['claude', 6, 4, 100]],
  pending: 1, coverage: [100, 100, 0, 1, 0, 0], existing: 3 });

export const LATE_CLAUDE = report({ ...CLAUDE,
  activation: [3, 3, 2], retention: 50, coverage: [100 * 6 / 7, 100, 3, 1, 2, 1],
});
