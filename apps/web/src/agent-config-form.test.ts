import { describe, expect, it } from 'vitest';
import {
  agentToDraft,
  canSave,
  detectKnownCliLaunchHint,
  draftToPayload,
  formatAgentArgs,
  nameToId,
  newAgentDraft,
  parseAgentArgs,
  uniqueAgentId,
  validateDraft
} from './agent-config-form.js';

describe('agentToDraft / newAgentDraft', () => {
  it('空模板四项都为空', () => {
    expect(newAgentDraft()).toEqual({ name: '', command: '', args: '', cwd: '' });
  });

  it('回填可编辑的四个字段（含启动参数）', () => {
    const draft = agentToDraft({ id: 'x', name: 'X', command: '/bin/x', cwd: '/tmp/work', args: ['acp', '--flag', 'a b'], protocol: 'acp', env: { A: '1' }, permissionMode: 'full-trust', timeout: 42, capabilities: { pause: true, resume: false }, builtin: true, extraModels: ['m1'] });
    expect(draft).toEqual({ name: 'X', command: '/bin/x', args: 'acp --flag "a b"', cwd: '/tmp/work' });
  });
});

describe('nameToId', () => {
  it('转小写、把非字母数字压成连字符、去掉首尾连字符', () => {
    expect(nameToId('DeepSeek Harness')).toBe('deepseek-harness');
    expect(nameToId('  My  Bot__1  ')).toBe('my-bot-1');
    expect(nameToId('Claude Code (v2)')).toBe('claude-code-v2');
  });

  it('压不出合法 id 的名称返回空串，交给调用方兜底', () => {
    // 纯中文名压完是空串——不能拿它当 id，否则 idPattern 通不过。
    expect(nameToId('深度求索')).toBe('');
    expect(nameToId('---')).toBe('');
    expect(nameToId('')).toBe('');
  });

  it('派生结果一定满足 idPattern（有字符时）', () => {
    for (const name of ['A', 'a b', '9x', 'x-9', 'UPPER_case-Mix']) {
      const id = nameToId(name);
      if (id) expect(id).toMatch(/^[a-z0-9][a-z0-9-_]*$/);
    }
  });
});

describe('uniqueAgentId', () => {
  it('不冲突时直接用派生 id', () => {
    expect(uniqueAgentId('DeepSeek Harness', ['codex', 'claude'])).toBe('deepseek-harness');
  });

  it('冲突时依次加后缀，不静默顶掉同名的另一个 Agent', () => {
    expect(uniqueAgentId('DeepSeek Harness', ['deepseek-harness'])).toBe('deepseek-harness-2');
    expect(uniqueAgentId('DeepSeek Harness', ['deepseek-harness', 'deepseek-harness-2'])).toBe('deepseek-harness-3');
  });

  it('名称压不出 id 时兜底成 agent / agent-2', () => {
    expect(uniqueAgentId('深度求索', [])).toBe('agent');
    expect(uniqueAgentId('深度求索', ['agent'])).toBe('agent-2');
  });
});

describe('validateDraft', () => {
  it('名称与启动命令齐了就能存，工作目录可以留空', () => {
    const draft = { name: 'B', command: 'bot', cwd: '' };
    expect(validateDraft(draft)).toEqual([]);
    expect(canSave(draft)).toBe(true);
  });

  it('拒绝空名称与空启动命令', () => {
    const fields = validateDraft({ name: '   ', command: '', cwd: '' }).map(error => error.field);
    expect(fields).toEqual(['name', 'command']);
    expect(canSave({ name: '', command: 'bot', cwd: '' })).toBe(false);
  });
});

describe('draftToPayload', () => {
  it('只下发三个字段，工作目录留空时省略该键', () => {
    const payload = draftToPayload({ name: ' B ', command: ' /bin/b ', cwd: '   ' }) as any;
    expect(payload).toEqual({ name: 'B', command: '/bin/b' });
    // 空串不能写成一个真实的空路径——省略即「跟随会话 cwd」。
    expect('cwd' in payload).toBe(false);
  });

  it('工作目录有值时下发（去空白）', () => {
    expect(draftToPayload({ name: 'B', command: 'b', cwd: ' /tmp/w ' })).toEqual({ name: 'B', command: 'b', cwd: '/tmp/w' });
  });

  it('不再下发已从表单移除的字段；args 留空时省略，填写时按数组下发', () => {
    const payload = draftToPayload({ name: 'B', command: 'b', args: '   ', cwd: '' }) as any;
    // 未填 args 时省略该键，走服务端 schema 默认值。
    for (const key of ['args', 'protocol', 'env', 'systemPrompt', 'timeout', 'permissionMode', 'extraModels', 'model', 'reasoningEffort', 'capabilities']) {
      expect(key in payload).toBe(false);
    }

    const withArgs = draftToPayload({ name: 'Agy', command: 'agy', args: 'acp --profile "my work"', cwd: '' });
    expect(withArgs).toEqual({ name: 'Agy', command: 'agy', args: ['acp', '--profile', 'my work'] });
  });
});

describe('parseAgentArgs / formatAgentArgs & 已知内置 CLI 引导（#33）', () => {
  it('按空白与引号往返解析启动参数', () => {
    expect(parseAgentArgs('')).toEqual([]);
    expect(parseAgentArgs('acp --model "sonnet 4" --flag \'x y\'')).toEqual(['acp', '--model', 'sonnet 4', '--flag', 'x y']);
    expect(formatAgentArgs(['acp', '--dir', '/my dir'])).toBe('acp --dir "/my dir"');
  });

  it('识别裸 agy / gemini / 整行粘贴命令并给出重扫与一键补全参数建议', () => {
    const bareAgy = detectKnownCliLaunchHint('/opt/homebrew/bin/agy', '');
    expect(bareAgy).toMatchObject({ builtinId: 'antigravity', suggestedArgs: 'acp' });
    expect(bareAgy?.message).toContain('重新扫描本机 CLI');

    // 已补全 acp 后不再告警
    expect(detectKnownCliLaunchHint('agy', 'acp')).toBeUndefined();

    // 整行把参数粘进启动命令时给出拆分建议
    const pasted = detectKnownCliLaunchHint('agy acp', '');
    expect(pasted).toMatchObject({ builtinId: 'antigravity', suggestedCommand: 'agy', suggestedArgs: 'acp' });

    // gemini 缺少 --acp 时提示补全 --acp；已有 --experimental-acp 时放行
    expect(detectKnownCliLaunchHint('gemini', '')).toMatchObject({ builtinId: 'gemini', suggestedArgs: '--acp' });
    expect(detectKnownCliLaunchHint('gemini', '--experimental-acp')).toBeUndefined();

    // claude / codex 依赖内置桥接，不给裸参数建议，强制引导重扫
    const claudeHint = detectKnownCliLaunchHint('claude', '');
    expect(claudeHint?.builtinId).toBe('claude');
    expect(claudeHint?.suggestedArgs).toBeUndefined();

    // 未知自定义 CLI 不误报
    expect(detectKnownCliLaunchHint('/usr/local/bin/my-custom-agent', '')).toBeUndefined();
  });
});
