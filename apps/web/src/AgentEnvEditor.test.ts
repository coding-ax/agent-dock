import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentEnvEditor } from './AgentEnvEditor.js';
import { createEnvEntry } from './agent-config-form.js';

describe('AgentEnvEditor SSR rendering', () => {
  it('renders built-in defaults, override state, secret masking, and validation errors', () => {
    const html = renderToStaticMarkup(createElement(AgentEnvEditor, {
      resetKey: 'antigravity:0',
      defaultEnv: {
        AGY_CLI_AUTO_COMPACT_OVERRIDE: '1',
        BUILTIN_DEFAULT_ONLY: 'keep'
      },
      entries: [
        createEnvEntry('HTTP_PROXY', 'http://127.0.0.1:7890'),
        createEnvEntry('OPENAI_API_KEY', 'sk-secret-123456'),
        createEnvEntry('AGY_CLI_AUTO_COMPACT_OVERRIDE', '0'),
        createEnvEntry('1BAD_NAME', 'oops')
      ],
      showValidation: true,
      onChange: () => {}
    }));

    // 内置默认层与覆盖状态
    expect(html).toContain('data-testid="agent-builtin-default-env"');
    expect(html).toContain('AGY_CLI_AUTO_COMPACT_OVERRIDE');
    expect(html).toContain('已覆盖');
    expect(html).toContain('data-testid="agent-env-override-BUILTIN_DEFAULT_ONLY"');

    // 敏感值默认使用 password 脱敏，非敏感值明文展示
    expect(html).toMatch(/<input type="password"[^>]*value="sk-secret-123456"/);
    expect(html).toMatch(/<input type="text"[^>]*value="http:\/\/127\.0\.0\.1:7890"/);
    expect(html).toContain('data-testid="agent-env-toggle-secret"');

    // 行级校验错误与模式切换按钮
    expect(html).toContain('data-testid="agent-env-key-error"');
    expect(html).toContain('data-testid="agent-env-mode-kv"');
    expect(html).toContain('data-testid="agent-env-mode-dotenv"');
    expect(html).toContain('data-testid="agent-env-add-proxy-preset"');
  });
});
