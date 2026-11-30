import { observe, type ObserveOptions } from '@kometolabs/mcp-analytics';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod/v4';

/**
 * The notes server on the MCP TypeScript SDK v1 (`@modelcontextprotocol/sdk`).
 * `observe()` is the only analytics code and covers both registration styles:
 * `registerTool` and the older `tool()` shorthand.
 */
export function createNotesServer(analytics: ObserveOptions = {}) {
  const server = observe(new McpServer({ name: 'notes-v1', version: '0.1.0' }), analytics);
  const notes = new Map<string, string>();

  server.registerTool('add_note', {
    description: 'Save a note under a title, replacing any note with the same title.',
    inputSchema: { title: z.string().min(1).max(200), text: z.string().max(10_000) },
  }, async ({ title, text }) => {
    notes.set(title, text);
    return { content: [{ type: 'text' as const, text: `Saved "${title}".` }] };
  });

  server.tool('find_notes', 'List the titles of notes that contain the given words.', { query: z.string().min(1).max(200) },
    async ({ query }) => {
      const needle = query.toLowerCase();
      const titles = [...notes].filter(([title, text]) => `${title}\n${text}`.toLowerCase().includes(needle)).map(([title]) => title);
      if (titles.length === 0) return { content: [{ type: 'text' as const, text: 'No matching notes.' }], isError: true };
      return { content: [{ type: 'text' as const, text: titles.join('\n') }] };
    });

  server.tool('count_notes', async () => ({ content: [{ type: 'text' as const, text: String(notes.size) }] }));

  return server;
}
