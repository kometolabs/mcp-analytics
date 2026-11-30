/**
 * Built-in client families and the other names their applications report as
 * `clientInfo.name`, matched ignoring case. The family name itself always
 * matches (`Cursor` -> `cursor`). The names come from observed traffic recorded
 * by the community MCP client registry; a client that reports anything else is
 * recorded as `unknown` until it is added through `clients` and
 * `clientAliases`.
 */
const BUILT_IN: Readonly<Record<string, readonly string[]>> = {
  claude: ['claude-ai', 'Anthropic/ClaudeAI', 'Claude Desktop', 'claude.ai'],
  'claude-code': ['Claude Code'],
  chatgpt: ['openai-mcp'],
  cursor: ['cursor-vscode'],
  vscode: ['Visual Studio Code', 'Visual Studio Code - Insiders', 'github-copilot-developer'],
  windsurf: ['windsurf-client'],
  codex: ['codex-mcp-client'],
  gemini: ['gemini-cli', 'gemini-cli-mcp-client'],
  zed: [],
  cline: [],
  goose: [],
};

/** The client labels recorded when `clients` is not configured. */
export const DEFAULT_CLIENTS: readonly string[] = Object.freeze(Object.keys(BUILT_IN));

/** Reported names for a configured client whose name matches a built-in family, ignoring case. */
export function builtInAliases(client: string): readonly string[] {
  const key = client.toLowerCase();
  return Object.hasOwn(BUILT_IN, key) ? BUILT_IN[key]! : [];
}
