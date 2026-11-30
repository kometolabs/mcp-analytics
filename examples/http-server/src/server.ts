import { observe, type ObserveOptions } from '@kometolabs/mcp-analytics';
import {
  createMcpHandler, McpServer, OAuthError, OAuthErrorCode, requireBearerAuth, type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

/**
 * Stand-in for your authorization server: accepts `demo-token-<user>` and
 * returns verified claims. Replace it with JWT or token-introspection
 * verification; `extra.sub` and `extra.iss` are what analytics reads.
 */
export const demoVerifier: OAuthTokenVerifier = {
  async verifyAccessToken(token) {
    const match = /^demo-token-([a-z0-9-]{1,64})$/.exec(token);
    if (!match) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown token');
    return {
      token, clientId: 'demo-client', scopes: ['mcp'], expiresAt: Math.floor(Date.now() / 1000) + 3600,
      extra: { sub: match[1], iss: 'https://auth.example.test' },
    };
  },
};

/**
 * A fetch-style MCP endpoint that builds one McpServer per request. observe()
 * shares one analytics queue across those servers, and when
 * MCP_ANALYTICS_IDENTITY_SECRET is set it records the verified `sub` as the
 * user with no further code. Tool arguments and results never leave the server.
 */
export function createReportsHandler(analytics: ObserveOptions = {}, verifier: OAuthTokenVerifier = demoVerifier) {
  const authenticate = requireBearerAuth({ verifier });
  const handler = createMcpHandler(() => {
    const server = observe(new McpServer({ name: 'reports', version: '1.0.0' }), analytics);
    server.registerTool('create_report', {
      description: 'Create a report with the given title.',
      inputSchema: z.object({ title: z.string().min(1).max(200) }),
    }, async ({ title }) => ({ content: [{ type: 'text' as const, text: `Created "${title}".` }] }));
    server.registerTool('list_reports', {
      description: 'List report titles.',
    }, async () => ({ content: [{ type: 'text' as const, text: 'No reports yet.' }] }));
    return server;
  });
  return {
    async fetch(request: Request): Promise<Response> {
      const auth = await authenticate(request);
      if (auth instanceof Response) return auth;
      return handler.fetch(request, { authInfo: auth });
    },
    close: () => handler.close(),
  };
}
