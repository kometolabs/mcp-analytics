import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createNotesServer } from './server.js';

// Analytics reads MCP_ANALYTICS_URL and, for user metrics,
// MCP_ANALYTICS_IDENTITY_SECRET. Without them the server runs normally and
// prints one line to stderr, which stdio servers keep free of protocol messages.
// Events are flushed when the server closes or the process drains.
// A local stdio server has one user. Use a stable account ID, not a name or email.
const user = process.env.NOTES_USER_ID;
const server = createNotesServer({ user: () => user });
await server.connect(new StdioServerTransport());
