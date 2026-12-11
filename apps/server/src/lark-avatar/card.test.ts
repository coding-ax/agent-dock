import { describe, expect, it, vi } from 'vitest';
import type { StoredLarkConfig } from '../lark/config.js';
import { LarkServiceError } from '../lark/service.js';
import {
  createLarkAvatarCardBridge,
  hashLarkAvatarCard,
  LarkAvatarCardError,
  openApiStageUuid,
  parseLarkAvatarCardJson,
  redactCardBridgeSecrets,
  validateCardIdempotencyKey,
  validateLarkAvatarCard
} from './card.js';

const sampleCardV2 = {
  schema: '2.0',
  header: { title: { tag: 'plain_text', content: '发布通知' }, template: 'blue' },
  body: {
    elements: [
      { tag: 'markdown', content: '版本 **v0.3.47** 已上线。' },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '查看变更' },
        behaviors: [{ type: 'open_url', default_url: 'https://example.com/releases' }]
      }
    ]
  }
};

const sampleCardV1 = {
  config: { wide_screen_mode: true },
  header: { title: { tag: 'plain_text', content: '旧版卡片' } },
  elements: [
    { tag: 'div', text: { tag: 'lark_md', content: 'Hello v1' } }
  ]
};

const makeBotConfig = (overrides: Partial<StoredLarkConfig> = {}): StoredLarkConfig => ({
  appId: 'cli_bot_1',
  appSecret: 'sec_super_secret_value_123',
  name: '发布助手',
  preInjectPrompt: '',
  listening: true,
  groupToolsEnabled: false,
  groupToolsAllowSend: false,
  groupSessionScope: 'chat',
  pushIntervalMs: 1_000,
  hideTraceOnComplete: true,
  quietReply: false,
  allowedUsers: [],
  allowedEmails: [],
  allowedBots: [],
  peerBotsAllowed: true,
  highRiskAllowedUsers: [],
  highRiskAllowedEmails: [],
  highRiskPattern: '',
  gateEnabled: false,
  softGateEnabled: false,
  hardGateEnabled: false,
  hookTrustConfirmed: false,
  ...overrides
});

describe('lark-avatar card JSON validation', () => {
  it('parses valid Card JSON 2.0, 1.0, template and UTF-8 BOM input', () => {
    const parsed = parseLarkAvatarCardJson(`\uFEFF  ${JSON.stringify(sampleCardV2)}  `);
    const v2 = validateLarkAvatarCard(parsed);
    expect(v2.schema).toBe('2.0');
    expect(v2.hasInteractiveCallbacks).toBe(false);
    expect(v2.bytes).toBeGreaterThan(20);

    const v1 = validateLarkAvatarCard(sampleCardV1);
    expect(v1.schema).toBe('1.0');
    expect(v1.hasInteractiveCallbacks).toBe(false);

    const i18nV1 = validateLarkAvatarCard({
      i18n_elements: { zh_cn: [{ tag: 'markdown', content: '中文内容' }] }
    });
    expect(i18nV1.schema).toBe('1.0');

    const tpl = validateLarkAvatarCard({
      type: 'template',
      data: { template_id: 'AAq123456', template_variable: { name: 'AgentDock' } }
    });
    expect(tpl.schema).toBe('template');
  });

  it('produces canonical hashes regardless of object key order', () => {
    const a = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'hi' }] }, config: { wide_screen_mode: true } };
    const b = { config: { wide_screen_mode: true }, body: { elements: [{ content: 'hi', tag: 'markdown' }] }, schema: '2.0' };
    expect(hashLarkAvatarCard(a)).toBe(hashLarkAvatarCard(b));
  });

  it('detects callback/form interactive elements while leaving open_url buttons unmarked', () => {
    expect(validateLarkAvatarCard(sampleCardV2).hasInteractiveCallbacks).toBe(false);

    const withCallback = validateLarkAvatarCard({
      schema: '2.0',
      body: {
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: '批准' },
          behaviors: [{ type: 'callback', value: { action: 'approve' } }]
        }]
      }
    });
    expect(withCallback.hasInteractiveCallbacks).toBe(true);

    const withLegacyButtonValue = validateLarkAvatarCard({
      elements: [{ tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '点我' }, value: { k: 'v' } }] }]
    });
    expect(withLegacyButtonValue.hasInteractiveCallbacks).toBe(true);

    const withForm = validateLarkAvatarCard({
      schema: '2.0',
      body: { elements: [{ tag: 'form', name: 'f1', elements: [{ tag: 'input', name: 'x' }] }] }
    });
    expect(withForm.hasInteractiveCallbacks).toBe(true);
  });

  it('rejects malformed JSON, non-object payloads, invalid structures, oversized cards and enable_forward=false', () => {
    expect(() => parseLarkAvatarCardJson('')).toThrowError(LarkAvatarCardError);
    expect(() => parseLarkAvatarCardJson('   ')).toThrow(/不能为空/);
    expect(() => parseLarkAvatarCardJson('{bad json')).toThrow(/语法无效/);
    expect(() => parseLarkAvatarCardJson('["not","an","object"]')).toThrow(/顶层必须是对象/);

    expect(() => validateLarkAvatarCard(null)).toThrowError(expect.objectContaining({ code: 'CARD_INVALID_FORMAT', statusCode: 400 }));
    expect(() => validateLarkAvatarCard({})).toThrowError(expect.objectContaining({ code: 'CARD_INVALID_STRUCTURE', statusCode: 400 }));
    expect(() => validateLarkAvatarCard({ schema: '2.0', elements: [{ tag: 'markdown', content: 'wrong place' }] }))
      .toThrowError(expect.objectContaining({ code: 'CARD_INVALID_STRUCTURE', hint: expect.stringContaining('body.elements') }));
    expect(() => validateLarkAvatarCard({ schema: '2.0', body: { elements: [] } }))
      .toThrowError(expect.objectContaining({ code: 'CARD_INVALID_STRUCTURE' }));
    expect(() => validateLarkAvatarCard({ schema: '2.0', body: { elements: [{ content: 'no tag' }] } }))
      .toThrowError(expect.objectContaining({ code: 'CARD_INVALID_STRUCTURE' }));
    expect(() => validateLarkAvatarCard({ schema: '3.0', body: { elements: [{ tag: 'markdown' }] } }))
      .toThrowError(expect.objectContaining({ code: 'CARD_INVALID_STRUCTURE' }));
    expect(() => validateLarkAvatarCard({ ...sampleCardV2, config: { enable_forward: false } }))
      .toThrowError(expect.objectContaining({ code: 'CARD_FORWARD_DISABLED', statusCode: 400 }));
    expect(() => validateLarkAvatarCard(sampleCardV2, { maxBytes: 16 }))
      .toThrowError(expect.objectContaining({ code: 'CARD_TOO_LARGE', statusCode: 413 }));
  });

  it('validates idempotency keys, folds long OpenAPI uuids and redacts secrets', () => {
    expect(validateCardIdempotencyKey('  deploy-1  ')).toBe('deploy-1');
    expect(() => validateCardIdempotencyKey('   ')).toThrowError(expect.objectContaining({ code: 'CARD_INCOMPATIBLE_OPTIONS' }));
    expect(() => validateCardIdempotencyKey('a\nb')).toThrowError(expect.objectContaining({ code: 'CARD_INCOMPATIBLE_OPTIONS' }));
    expect(() => validateCardIdempotencyKey('x'.repeat(129))).toThrowError(expect.objectContaining({ code: 'CARD_INCOMPATIBLE_OPTIONS' }));

    expect(openApiStageUuid('short-key')).toBe('short-key');
    const folded = openApiStageUuid('k'.repeat(80));
    expect(folded.length).toBeLessThanOrEqual(50);
    expect(folded).toBe(openApiStageUuid('k'.repeat(80)));

    const leaked = 'fail app_secret=sec_abc123 Bearer t-1234567890abcdef session=my_secret_cookie; swp_csrf_token=csrf_xyz ticket=tkt_999';
    const redacted = redactCardBridgeSecrets(leaked, ['sec_abc123', 'my_secret_cookie']);
    expect(redacted).not.toContain('sec_abc123');
    expect(redacted).not.toContain('t-1234567890abcdef');
    expect(redacted).not.toContain('my_secret_cookie');
    expect(redacted).not.toContain('csrf_xyz');
    expect(redacted).not.toContain('tkt_999');
  });
});

describe('createLarkAvatarCardBridge', () => {
  const avatar = { userId: '7000001', name: '张三', email: 'zhangsan@example.com' };

  const makeMockCardService = (overrides: Record<string, unknown> = {}) => ({
    getBotInfo: vi.fn(async () => ({ appName: '发布助手', openId: 'ou_bot_1' })),
    getAppOwner: vi.fn(async () => ({ openId: 'ou_owner_1', ownerType: '2' })),
    getUserIdentity: vi.fn(async (id: string) => ({
      openId: id,
      userId: 'u_ext',
      name: '张三',
      emails: ['zhangsan@example.com']
    })),
    resolveUserOpenIdByEmail: vi.fn(async () => 'ou_self_1'),
    sendInteractiveCard: vi.fn(async () => ({ messageId: 'om_staged_1', chatId: 'oc_dm_1' })),
    ...overrides
  });

  it('fails with CARD_BRIDGE_NOT_CONFIGURED when no bot credentials exist', async () => {
    const bridge = createLarkAvatarCardBridge({
      env: {},
      loadConfigs: async () => []
    });
    await expect(bridge.verifyIdentity({ avatarAccount: avatar, region: 'feishu' }))
      .rejects.toMatchObject({ code: 'CARD_BRIDGE_NOT_CONFIGURED', statusCode: 409 });
  });

  it('rejects LARK_RECEIVE_ID pointing to a group chat (oc_*) instead of a DM user', async () => {
    const mockSvc = makeMockCardService();
    const bridge = createLarkAvatarCardBridge({
      env: { LARK_RECEIVE_ID: 'oc_some_group' },
      loadConfigs: async () => [makeBotConfig()],
      createCardService: () => mockSvc
    });
    await expect(bridge.verifyIdentity({ avatarAccount: avatar, region: 'feishu' }))
      .rejects.toMatchObject({ code: 'CARD_BRIDGE_INVALID_TARGET', statusCode: 400 });
    expect(mockSvc.sendInteractiveCard).not.toHaveBeenCalled();
  });

  it('verifies explicit LARK_RECEIVE_ID and fails loudly on identity mismatch', async () => {
    const matchingSvc = makeMockCardService();
    const bridgeOk = createLarkAvatarCardBridge({
      env: { LARK_RECEIVE_ID: 'ou_self_1' },
      loadConfigs: async () => [makeBotConfig()],
      createCardService: () => matchingSvc
    });
    const verified = await bridgeOk.verifyIdentity({ avatarAccount: avatar, region: 'feishu' });
    expect(verified).toMatchObject({
      matchedBy: 'email',
      bot: { appId: 'cli_bot_1', name: '发布助手', botOpenId: 'ou_bot_1' },
      targetUser: { receiveId: 'ou_self_1', receiveIdType: 'open_id', source: 'explicit_env' }
    });

    const mismatchSvc = makeMockCardService({
      getUserIdentity: vi.fn(async () => ({
        openId: 'ou_other',
        name: '李四',
        emails: ['lisi@example.com']
      }))
    });
    const bridgeBad = createLarkAvatarCardBridge({
      env: { LARK_RECEIVE_ID: 'ou_other' },
      loadConfigs: async () => [makeBotConfig()],
      createCardService: () => mismatchSvc
    });
    await expect(bridgeBad.verifyIdentity({ avatarAccount: avatar, region: 'feishu' }))
      .rejects.toMatchObject({ code: 'CARD_IDENTITY_MISMATCH', statusCode: 409 });
  });

  it('prioritizes Web numeric userId comparison and catches same-name different-user mismatch', async () => {
    const svc = makeMockCardService({
      getUserIdentity: vi.fn(async () => ({ openId: 'ou_same_name', name: '张三', emails: [] }))
    });
    const bridge = createLarkAvatarCardBridge({
      env: { LARK_RECEIVE_ID: 'ou_same_name' },
      loadConfigs: async () => [makeBotConfig()],
      createCardService: () => svc
    });
    await expect(bridge.verifyIdentity({
      avatarAccount: { userId: '7000001', name: '张三' },
      region: 'feishu',
      lookupWebUser: async () => ({ id: '7999999', name: '张三' })
    })).rejects.toMatchObject({ code: 'CARD_IDENTITY_MISMATCH', statusCode: 409 });

    const matched = await bridge.verifyIdentity({
      avatarAccount: { userId: '7000001', name: '张三' },
      region: 'feishu',
      lookupWebUser: async () => ({ id: '7000001', name: '张三' })
    });
    expect(matched.matchedBy).toBe('web_user_id');
  });

  it('verifies bot allowedUsers / allowedEmails and rejects mismatched allowlists', async () => {
    const svc = makeMockCardService({
      getUserIdentity: vi.fn(async (id: string) => (
        id === 'ou_bob'
          ? { openId: 'ou_bob', name: '王五', emails: ['wangwu@example.com'] }
          : { openId: 'ou_self', name: '张三', emails: ['zhangsan@example.com'] }
      ))
    });
    const bridge = createLarkAvatarCardBridge({
      env: {},
      loadConfigs: async () => [makeBotConfig({ allowedUsers: [{ openId: 'ou_bob', name: '王五' }] })],
      createCardService: () => svc
    });
    await expect(bridge.verifyIdentity({ avatarAccount: avatar, region: 'feishu' }))
      .rejects.toMatchObject({ code: 'CARD_IDENTITY_MISMATCH', statusCode: 409 });

    const bridgeMatched = createLarkAvatarCardBridge({
      env: {},
      loadConfigs: async () => [makeBotConfig({
        allowedUsers: [
          { openId: 'ou_bob', name: '王五' },
          { openId: 'ou_self', name: '张三' }
        ]
      })],
      createCardService: () => svc
    });
    const verified = await bridgeMatched.verifyIdentity({ avatarAccount: avatar, region: 'feishu' });
    expect(verified.targetUser).toMatchObject({ receiveId: 'ou_self', receiveIdType: 'open_id', source: 'allowed_user' });
  });

  it('supports enterprise open bots via appOwner or avatar email fallback and selects named bots', async () => {
    // 管理员创建的应用机器人：owner 是管理员，但员工张三用自己的邮箱解析到自己的 open_id
    const svc = makeMockCardService({
      getAppOwner: vi.fn(async () => ({ openId: 'ou_admin' })),
      getUserIdentity: vi.fn(async (id: string) => (
        id === 'ou_admin'
          ? { openId: 'ou_admin', name: '管理员', emails: ['admin@example.com'] }
          : { openId: 'ou_zhangsan', name: '张三', emails: ['zhangsan@example.com'] }
      )),
      resolveUserOpenIdByEmail: vi.fn(async () => 'ou_zhangsan')
    });
    const bridge = createLarkAvatarCardBridge({
      env: {},
      loadConfigs: async () => [
        makeBotConfig({ appId: 'cli_a', name: '机器人A' }),
        makeBotConfig({ appId: 'cli_b', name: '机器人B' })
      ],
      createCardService: () => svc
    });

    const verified = await bridge.verifyIdentity({ avatarAccount: avatar, region: 'feishu', bot: '机器人B' });
    expect(verified.bot.appId).toBe('cli_b');
    expect(verified.targetUser).toMatchObject({ receiveId: 'ou_zhangsan', receiveIdType: 'open_id', source: 'avatar_email' });

    await expect(bridge.verifyIdentity({ avatarAccount: avatar, region: 'feishu', bot: '不存在' }))
      .rejects.toMatchObject({ code: 'CARD_BRIDGE_BOT_NOT_FOUND', statusCode: 404 });

    // 缺少邮箱且无法核验身份时拒绝静默发卡
    const noEmailBridge = createLarkAvatarCardBridge({
      env: {},
      loadConfigs: async () => [makeBotConfig()],
      createCardService: () => makeMockCardService({
        getAppOwner: vi.fn(async () => ({})),
        getUserIdentity: vi.fn(async () => ({ emails: [] }))
      })
    });
    await expect(noEmailBridge.verifyIdentity({ avatarAccount: { userId: '7000001', name: '张三' }, region: 'feishu' }))
      .rejects.toMatchObject({ code: 'CARD_IDENTITY_UNVERIFIABLE', statusCode: 409 });
  });

  it('stages interactive cards via bot DM and redacts appSecret / tokens on upstream errors', async () => {
    const svc = makeMockCardService({
      sendInteractiveCard: vi.fn(async () => {
        throw new LarkServiceError(
          'LARK_OPENAPI_ERROR',
          'failed with app_secret=sec_super_secret_value_123 Bearer tok_abcdef1234567890 (code: 230025)',
          502,
          { upstreamCode: 230025, httpStatus: 400 }
        );
      })
    });
    const bridge = createLarkAvatarCardBridge({
      env: {},
      loadConfigs: async () => [makeBotConfig()],
      createCardService: () => svc
    });
    const verified = await bridge.verifyIdentity({ avatarAccount: avatar, region: 'feishu' });

    let caught: unknown;
    try {
      await bridge.stageCard({
        card: sampleCardV2,
        avatarAccount: avatar,
        region: 'feishu',
        idempotencyKey: 'rel-001',
        verified
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LarkAvatarCardError);
    const cardErr = caught as LarkAvatarCardError;
    expect(cardErr.code).toBe('CARD_STAGE_FAILED');
    expect(cardErr.statusCode).toBe(400);
    expect(cardErr.upstreamCode).toBe(230025);
    expect(cardErr.message).not.toContain('sec_super_secret_value_123');
    expect(cardErr.message).not.toContain('tok_abcdef1234567890');
  });
});
