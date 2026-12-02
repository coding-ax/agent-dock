/** 图标来自 AgentDock 仓库 apps/web/public/agent-icons（Lobe Icons 等，见 public/agent-icons/README.md）。 */
export interface AgentInfo { id: string; name: string; icon: string; url: string; mono?: boolean }

const icon = (file: string) => `/agent-icons/${file}`;

export const AGENTS: Record<string, AgentInfo> = {
  claude: { id: 'claude', name: 'Claude Code', icon: icon('claudecode.svg'), url: 'https://claude.com/product/claude-code' },
  codex: { id: 'codex', name: 'Codex', icon: icon('codex.svg'), url: 'https://openai.com/codex/' },
  gemini: { id: 'gemini', name: 'Gemini CLI', icon: icon('gemini.svg'), url: 'https://geminicli.com/' },
  cursor: { id: 'cursor', name: 'Cursor', icon: icon('cursor.svg'), url: 'https://cursor.com/', mono: true },
  antigravity: { id: 'antigravity', name: 'Antigravity', icon: icon('antigravity.svg'), url: 'https://antigravity.google/' },
  copilot: { id: 'copilot', name: 'GitHub Copilot', icon: icon('copilot.svg'), url: 'https://github.com/features/copilot' },
  opencode: { id: 'opencode', name: 'opencode', icon: icon('opencode.svg'), url: 'https://opencode.ai/', mono: true },
  trae: { id: 'trae', name: 'Trae', icon: icon('trae.svg'), url: 'https://www.trae.ai/' },
  qwen: { id: 'qwen', name: 'Qwen Code', icon: icon('qwen.svg'), url: 'https://github.com/QwenLM/qwen-code' },
  kimi: { id: 'kimi', name: 'Kimi CLI', icon: icon('kimi.svg'), url: 'https://www.kimi.com/code', mono: true },
  pi: { id: 'pi', name: 'Pi', icon: icon('pi.svg'), url: 'https://pi.dev/', mono: true },
  droid: { id: 'droid', name: 'Factory Droid', icon: icon('droid.svg'), url: 'https://factory.com/' },
  kiro: { id: 'kiro', name: 'Kiro', icon: icon('kiro.svg'), url: 'https://kiro.dev/' },
  kilocode: { id: 'kilocode', name: 'Kilo Code', icon: icon('kilocode.svg'), url: 'https://kilo.ai/', mono: true },
  iflow: { id: 'iflow', name: 'iFlow CLI', icon: icon('iflow.png'), url: 'https://cli.iflow.cn/' },
  grok: { id: 'grok', name: 'Grok Build', icon: icon('grok.svg'), url: 'https://github.com/xai-org/grok-build', mono: true },
  deepseek: { id: 'deepseek', name: 'DeepSeek', icon: icon('deepseek.svg'), url: 'https://www.deepseek.com/' },
  qoder: { id: 'qoder', name: 'Qoder', icon: icon('qoder.svg'), url: 'https://qoder.com/' },
  mcode: { id: 'mcode', name: 'MiniMax Code', icon: icon('mcode.svg'), url: 'https://github.com/MiniMax-AI/minimax-code' },
  openclaw: { id: 'openclaw', name: 'OpenClaw', icon: icon('openclaw.svg'), url: 'https://openclaw.ai/' },
  fastagent: { id: 'fastagent', name: 'fast-agent', icon: icon('fast-agent.svg'), url: 'https://fast-agent.ai/' },
  mux: { id: 'mux', name: 'Mux', icon: icon('mux.svg'), url: 'https://github.com/coder/xum', mono: true },
  poolside: { id: 'poolside', name: 'Poolside', icon: icon('poolside.svg'), url: 'https://www.poolside.ai/' },
  zeroclaw: { id: 'zeroclaw', name: 'ZeroClaw', icon: icon('zeroclaw.svg'), url: 'https://www.zeroclaw.com/' }
};

export const AGENT_ROWS: string[][] = [
  ['claude', 'codex', 'gemini', 'cursor', 'antigravity', 'copilot', 'opencode', 'trae', 'qwen', 'kimi', 'pi', 'droid'],
  ['kiro', 'kilocode', 'iflow', 'grok', 'deepseek', 'qoder', 'mcode', 'openclaw', 'fastagent', 'mux', 'poolside', 'zeroclaw']
];

export const agentByName = (name: string): AgentInfo | undefined =>
  Object.values(AGENTS).find(agent => agent.name === name || agent.name.startsWith(name));
