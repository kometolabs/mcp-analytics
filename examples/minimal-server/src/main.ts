import { createAnalytics } from '@kometolabs/mcp-analytics';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createNotesServer } from './server.js';

// All analytics settings come from MCP_ANALYTICS_* variables: PROJECT_ID,
// SERVER_ID, ENVIRONMENT, ENDPOINT, WRITE_KEY, and IDENTITY_SECRET. Problems
// are reported on stderr, which stdio servers keep free of protocol messages.
const analytics = createAnalytics();
// A local stdio server has one user. Use a stable account ID, not a name or email.
const user = process.env.NOTES_USER_ID;
const server = createNotesServer(analytics, () => (user ? { issuer: 'notes-example', id: user } : undefined));

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await server.close();
  await analytics.close();
}
process.stdin.once('end', () => { void shutdown(); });
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
await server.connect(new StdioServerTransport());
