import { observe, type ObserveOptions } from '@kometolabs/mcp-analytics';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

/**
 * A small notes server. `observe()` is the only analytics code: each call
 * records its tool, outcome, duration, client, and hashed user, never the note
 * text. The tool registrations are ordinary MCP SDK code.
 */
export function createNotesServer(analytics: ObserveOptions = {}) {
  const server = observe(new McpServer({ name: 'notes', version: '0.1.0' }), analytics);
  const notes = new Map<string, string>();

  server.registerTool('add_note', {
    description: 'Save a note under a title, replacing any note with the same title.',
    inputSchema: z.object({ title: z.string().min(1).max(200), text: z.string().max(10_000) }),
  }, async ({ title, text }) => {
    notes.set(title, text);
    return { content: [{ type: 'text' as const, text: `Saved "${title}".` }] };
  });

  server.registerTool('find_notes', {
    description: 'List the titles of notes that contain the given words.',
    inputSchema: z.object({ query: z.string().min(1).max(200) }),
  }, async ({ query }) => {
    const needle = query.toLowerCase();
    const titles = [...notes].filter(([title, text]) => `${title}\n${text}`.toLowerCase().includes(needle)).map(([title]) => title);
    if (titles.length === 0) return { content: [{ type: 'text' as const, text: 'No matching notes.' }], isError: true };
    return { content: [{ type: 'text' as const, text: titles.join('\n') }] };
  });

  return server;
}
