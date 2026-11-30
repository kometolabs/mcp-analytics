import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createNotesServer } from './server.js';

// Analytics reads MCP_ANALYTICS_URL and, for user metrics,
// MCP_ANALYTICS_IDENTITY_SECRET. Without them the server runs normally and
// prints one line to stderr. Events are flushed when the server closes or the
// process drains (for example when the client closes stdin).
const user = process.env.NOTES_USER_ID;
const server = createNotesServer({ user: () => user });
await server.connect(new StdioServerTransport());
