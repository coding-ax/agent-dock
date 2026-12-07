import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeStore } from 'acpx/runtime';
import { AGENTDOCK_RUNTIME_ENV_KEYS } from '@agent-dock/agent-dock-shared';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('acpx persisted session_options key policy', () => {
  it('rejects camelCase structural keys on acpx.session_options while allowing arbitrary-case env keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentdock-acpx-key-policy-'));
    tempDirs.push(dir);
    const store = createRuntimeStore({ stateDir: dir });

    const baseRecord = {
      schema: 'acpx.session.v1' as const,
      acpx_record_id: 'rec_1',
      acp_session_id: 'acp_1',
      agent_command: 'mock-agent',
      cwd: dir,
      created_at: new Date().toISOString(),
      last_used_at: new Date().toISOString(),
      last_seq: 0,
      closed: false,
      messages: [],
      updated_at: new Date().toISOString(),
      cumulative_token_usage: {},
      request_token_usage: {}
    };

    await expect(store.save({
      ...baseRecord,
      acpx: {
        session_options: {
          systemPrompt: 'illegal camelCase structural key'
        } as Record<string, unknown>
      }
    } as any)).rejects.toThrow(/snake_case/);

    await expect(store.save({
      ...baseRecord,
      acpx: {
        session_options: {
          system_prompt: 'valid snake_case structural key',
          env: {
            UPPER_SNAKE_VAR: '1',
            MixedCase_Var: '2',
            [AGENTDOCK_RUNTIME_ENV_KEYS.groupToolsUrl]: 'http://127.0.0.1:4310/api/lark/agent-tools',
            [AGENTDOCK_RUNTIME_ENV_KEYS.groupToolsToken]: 'scoped-token'
          }
        }
      }
    } as any)).resolves.toBeUndefined();
  });
});
