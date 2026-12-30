import { describe, expect, it } from 'vitest';
import {
  ASK_USER_QUESTION_ANSWER_ORIGIN,
  ASK_USER_QUESTION_XML_TAG,
  ASSISTANT_ANSWER_ORIGIN,
  ASSISTANT_REPLY_ORIGIN,
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  BUILTIN_GEN_UI_PLUGIN_ID,
  BUILTIN_RICH_BLOCKS_PLUGIN_ID,
  CARD_SLOT_REGISTRY,
  cardSlotHostForOutputPlugin,
  CONFIRM_ACTION_INTERACTION_ORIGIN,
  CONFIRM_ACTION_XML_TAG,
  LEGACY_ASK_USER_QUESTION_PLUGIN_ALIAS,
  LEGACY_CONFIRM_ACTION_PLUGIN_ALIAS,
  LEGACY_RICH_BLOCKS_PLUGIN_ALIAS,
  listCardSlotsForHost,
  OutputPluginRegistry,
  RICH_BLOCKS_TAG_NAME,
  askUserQuestionOutputPlugin,
  confirmActionOutputPlugin,
  createDeclarativeOutputPlugin,
  createDefaultOutputPluginRegistry,
  computeMemberAffinity,
  declarativeOutputPluginManifestSchema,
  defaultGlobalOutputPluginsConfig,
  enrichChatMemberStat,
  formatConfirmActionInteractionForAgent,
  formatDeclarativeInteractionForAgent,
  formatOutputPluginInteractionSourceLabel,
  getSessionOutputPluginOverride,
  hasCardSlotEntries,
  hydrateDeclarativeSpecForViewer,
  isAssistantReplyOrigin,
  isOutputPluginSupportedOnChannel,
  mergeSessionOutputPluginsPatch,
  normalizeGlobalOutputPluginsConfig,
  normalizeOutputPluginId,
  normalizeSessionOutputPlugins,
  parseAssistantReplyOrigin,
  parseConfirmActionInteraction,
  renderViewerSafeTemplate,
  resolveCardSlots,
  resolveOutputPluginChannels,
  resolveOutputPluginEnabled,
  resolvePluginPromptInstruction,
  richBlocksOutputPlugin,
  serializeAskUserQuestionAnswer,
  serializeConfirmActionInteraction,
  type ConfirmActionInteractionPayload,
  type DeclarativeOutputPluginInteractionPayload,
  type DeclarativeOutputPluginManifest,
  type OutputPluginResolvedViewerData
} from '../index.js';

const deployApprovalManifest: DeclarativeOutputPluginManifest = {
  id: 'local:deploy-approval',
  name: '发布审批卡',
  description: '在执行生产发布前请负责人一键确认或驳回。',
  icon: 'shield-check',
  tagName: 'agentdock-deploy-approval',
  version: '1.0.0',
  defaultEnabled: false,
  kind: 'action-card',
  card: {
    accentTone: 'amber',
    headerTitle: '生产发布确认',
    allowNote: true,
    notePlaceholder: '可填审批备注…',
    actions: [
      { value: 'approve', label: '批准发布', style: 'primary' },
      { value: 'reject', label: '驳回', style: 'danger' }
    ]
  }
};

const envFormManifest: DeclarativeOutputPluginManifest = {
  id: 'local:env-form',
  name: '参数收集表',
  description: '收集多字段结构化发布参数。',
  icon: 'clipboard-list',
  tagName: 'agentdock-env-form',
  version: '1.0.0',
  defaultEnabled: false,
  kind: 'form-card',
  card: {
    accentTone: 'sky',
    submitLabel: '确认参数',
    allowNote: false
  }
};

const releaseInfoManifest: DeclarativeOutputPluginManifest = {
  id: 'local:release-summary',
  name: '构建摘要卡',
  description: '只读结构化发布产物卡片。',
  icon: 'file-text',
  tagName: 'agentdock-release-summary',
  version: '1.0.0',
  defaultEnabled: true,
  kind: 'info-card'
};

describe('output-plugins shared contract & registry', () => {
  it('registers builtin AskUserQuestion, ConfirmAction, and default-off RichBlocks and resolves short aliases seamlessly', () => {
    const registry = createDefaultOutputPluginRegistry();
    expect(registry.list().map(p => p.id)).toEqual([
      BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
      BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      BUILTIN_GEN_UI_PLUGIN_ID,
      BUILTIN_RICH_BLOCKS_PLUGIN_ID
    ]);

    const viaCanonical = registry.get(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID);
    const viaAlias = registry.get(LEGACY_ASK_USER_QUESTION_PLUGIN_ALIAS);
    const viaTag = registry.getByTagName(ASK_USER_QUESTION_XML_TAG);
    const viaOrigin = registry.getByInteractionOrigin(ASK_USER_QUESTION_ANSWER_ORIGIN);

    expect(viaCanonical).toBe(askUserQuestionOutputPlugin);
    expect(viaAlias).toBe(askUserQuestionOutputPlugin);
    expect(viaTag).toBe(askUserQuestionOutputPlugin);
    expect(viaOrigin).toBe(askUserQuestionOutputPlugin);
    expect(viaCanonical?.builtin).toBe(true);
    expect(viaCanonical?.defaultEnabled).toBe(true);
    expect(viaCanonical?.capabilities).toEqual({
      web: true,
      lark: true,
      interactive: true,
      streamingPlaceholder: true
    });

    // Built-in Plugin #2: confirm-action
    expect(registry.get(BUILTIN_CONFIRM_ACTION_PLUGIN_ID)).toBe(confirmActionOutputPlugin);
    expect(registry.get(LEGACY_CONFIRM_ACTION_PLUGIN_ALIAS)).toBe(confirmActionOutputPlugin);
    expect(registry.getByTagName(CONFIRM_ACTION_XML_TAG)).toBe(confirmActionOutputPlugin);
    expect(registry.getByInteractionOrigin(CONFIRM_ACTION_INTERACTION_ORIGIN)).toBe(confirmActionOutputPlugin);
    expect(normalizeOutputPluginId('confirm-action')).toBe(BUILTIN_CONFIRM_ACTION_PLUGIN_ID);
    expect(confirmActionOutputPlugin.builtin).toBe(true);
    expect(confirmActionOutputPlugin.defaultEnabled).toBe(true);

    // Built-in Plugin #3: rich-blocks (defaultEnabled = false, markdown-blocks)
    expect(registry.get(BUILTIN_RICH_BLOCKS_PLUGIN_ID)).toBe(richBlocksOutputPlugin);
    expect(registry.get(LEGACY_RICH_BLOCKS_PLUGIN_ALIAS)).toBe(richBlocksOutputPlugin);
    expect(registry.getByTagName(RICH_BLOCKS_TAG_NAME)).toBe(richBlocksOutputPlugin);
    expect(normalizeOutputPluginId('rich-blocks')).toBe(BUILTIN_RICH_BLOCKS_PLUGIN_ID);
    expect(richBlocksOutputPlugin.builtin).toBe(true);
    expect(richBlocksOutputPlugin.defaultEnabled).toBe(false);
    expect(richBlocksOutputPlugin.syntaxKind).toBe('markdown-blocks');
    expect(richBlocksOutputPlugin.capabilities).toEqual({
      web: true,
      lark: true,
      interactive: false,
      streamingPlaceholder: false
    });
    expect(defaultGlobalOutputPluginsConfig().plugins[BUILTIN_RICH_BLOCKS_PLUGIN_ID]).toBe(false);
    expect(resolveOutputPluginEnabled(BUILTIN_RICH_BLOCKS_PLUGIN_ID)).toBe(false);
    expect(resolveOutputPluginEnabled('rich-blocks', { sessionOverrides: { 'rich-blocks': true } })).toBe(true);
    expect(getSessionOutputPluginOverride(BUILTIN_RICH_BLOCKS_PLUGIN_ID, { 'rich-blocks': true })).toBe(true);

    // Markdown-block plugins must never produce false XML matches or streaming placeholders
    const onlyRich = new Set([BUILTIN_RICH_BLOCKS_PLUGIN_ID]);
    expect(registry.parseTrailingOutput('<agentdock-rich-blocks>hi</agentdock-rich-blocks>', onlyRich)).toBeNull();
    expect(registry.splitStreamingOutput('正文\n<agentd', true, onlyRich)).toEqual({
      kind: 'none',
      proseText: '正文\n<agentd'
    });

    // Normalized channel capabilities metadata (GenUI is Web/Desktop only, Lark unsupported)
    const metaById = new Map(registry.listMetadata().map(item => [item.id, item]));
    const genUiMeta = metaById.get(BUILTIN_GEN_UI_PLUGIN_ID)!;
    expect(genUiMeta.defaultEnabled).toBe(false);
    expect(genUiMeta.capabilities.lark).toBe(false);
    expect(genUiMeta.supportedChannels).toEqual(['web', 'desktop']);
    expect(genUiMeta.unsupportedChannels).toEqual(['lark']);
    expect(isOutputPluginSupportedOnChannel(genUiMeta, 'web')).toBe(true);
    expect(isOutputPluginSupportedOnChannel(genUiMeta, 'desktop')).toBe(true);
    expect(isOutputPluginSupportedOnChannel(genUiMeta, 'lark')).toBe(false);

    const askMeta = metaById.get(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID)!;
    expect(askMeta.supportedChannels).toEqual(['web', 'desktop', 'lark']);
    expect(askMeta.unsupportedChannels).toEqual([]);

    // Custom declarative Web-only plugin reuses the same channel capability contract
    const webOnlyCustom = createDeclarativeOutputPlugin({
      ...releaseInfoManifest,
      id: 'local:web-only-dashboard',
      tagName: 'agentdock-web-only-dashboard',
      unsupportedChannels: ['lark']
    });
    expect(webOnlyCustom.capabilities.lark).toBe(false);
    expect(resolveOutputPluginChannels(webOnlyCustom)).toEqual({
      supportedChannels: ['web', 'desktop'],
      unsupportedChannels: ['lark']
    });
  });

  it('parses builtin ConfirmAction XML with fence immunity, streaming placeholder, and interaction routing', () => {
    const registry = createDefaultOutputPluginRegistry();

    const fenced = '示例：\n```xml\n<agentdock-confirm-action id="fake" title="不要触发"></agentdock-confirm-action>\n```';
    expect(registry.parseTrailingOutput(fenced)).toBeNull();

    const realConfirm = `准备执行生产部署，请最终拍板：

<agentdock-confirm-action id="deploy_1" title="发布 v0.3.28 到生产" risk="high" confirm-label="放行发布" cancel-label="先取消">
  <summary>将执行数据库迁移并滚动重启 API</summary>
  <detail label="集群">prod-cn-east</detail>
  <detail label="变更数">4 项</detail>
  <command>pnpm deploy --env prod</command>
</agentdock-confirm-action>`;

    const parsed = registry.parseTrailingOutput(realConfirm, new Set([BUILTIN_CONFIRM_ACTION_PLUGIN_ID]));
    expect(parsed?.pluginId).toBe(BUILTIN_CONFIRM_ACTION_PLUGIN_ID);
    expect(parsed?.proseText).toBe('准备执行生产部署，请最终拍板：');
    expect(parsed?.spec).toMatchObject({
      id: 'deploy_1',
      title: '发布 v0.3.28 到生产',
      summary: '将执行数据库迁移并滚动重启 API',
      risk: 'high',
      command: 'pnpm deploy --env prod',
      confirmLabel: '放行发布',
      cancelLabel: '先取消',
      allowComment: true,
      details: [
        { label: '集群', value: 'prod-cn-east' },
        { label: '变更数', value: '4 项' }
      ]
    });

    const partial = '正在生成确认单：\n\n<agentdock-confirm-action id="d2" title="清理历史表">\n  <summary>删除 90 天前日志';
    const pending = registry.splitStreamingOutput(partial, true, new Set([BUILTIN_CONFIRM_ACTION_PLUGIN_ID]));
    expect(pending).toEqual({
      kind: 'pending',
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      tagName: CONFIRM_ACTION_XML_TAG,
      proseText: '正在生成确认单：',
      partialTitle: '清理历史表'
    });

    const interactionPayload: ConfirmActionInteractionPayload = {
      version: 1,
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      actionId: 'deploy_1',
      title: '发布 v0.3.28 到生产',
      risk: 'high',
      decision: 'confirm',
      decisionLabel: '放行发布',
      comment: '先发 10% 灰度验证 5 分钟',
      source: 'web',
      decidedAt: '2026-11-27T11:00:00.000Z'
    };
    const routed = registry.parseInteractionEvent(
      CONFIRM_ACTION_INTERACTION_ORIGIN,
      serializeConfirmActionInteraction(interactionPayload)
    );
    expect(routed?.plugin.id).toBe(BUILTIN_CONFIRM_ACTION_PLUGIN_ID);
    expect(routed?.instanceId).toBe('deploy_1');
    const promptText = formatConfirmActionInteractionForAgent(interactionPayload);
    expect(promptText).toContain('确认放行');
    expect(promptText).toContain('先发 10% 灰度验证 5 分钟');
  });

  it('rejects duplicate IDs, conflicting XML tagNames, and invalid non-agentdock tag names', () => {
    const registry = createDefaultOutputPluginRegistry();

    expect(() => registry.register(askUserQuestionOutputPlugin)).toThrow(/Duplicate output plugin id/);
    expect(() =>
      registry.register(
        createDeclarativeOutputPlugin({
          ...deployApprovalManifest,
          id: 'local:tag-clash',
          tagName: ASK_USER_QUESTION_XML_TAG
        })
      )
    ).toThrow(/conflicts with existing plugin/);

    // 非 agentdock- 前缀标签必须被 Zod schema 拦截，防止劫持原生 HTML 标签
    const badTag = declarativeOutputPluginManifestSchema.safeParse({
      ...deployApprovalManifest,
      tagName: 'script'
    });
    expect(badTag.success).toBe(false);

    // 不可卸载内置插件
    expect(registry.unregister(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID)).toBe(false);
  });

  it('parses trailing XML, ignores fenced/inline code blocks, and splits streaming across multiple plugins', () => {
    const registry = createDefaultOutputPluginRegistry();
    const deployPlugin = createDeclarativeOutputPlugin(deployApprovalManifest);
    const formPlugin = createDeclarativeOutputPlugin(envFormManifest);
    const infoPlugin = createDeclarativeOutputPlugin(releaseInfoManifest);
    registry.register(deployPlugin);
    registry.register(formPlugin);
    registry.register(infoPlugin);

    // 1) action-card 解析与代码围栏免疫
    const fencedExample = `示例说明：

\`\`\`xml
<agentdock-deploy-approval id="fake"><summary>代码里的示例</summary></agentdock-deploy-approval>
\`\`\`

正文中提到 \`<agentdock-deploy-approval>\` 也不应触发。`;
    expect(registry.parseTrailingOutput(fencedExample)).toBeNull();

    const realActionText = `构建已通过，请审批：

<agentdock-deploy-approval id="rel_42" title="发布 v0.4.0">
  <summary>将部署到生产集群</summary>
  <field label="集群">prod-cn</field>
  <field label="变更数">3</field>
</agentdock-deploy-approval>`;

    // 未启用该插件时不解析
    expect(registry.parseTrailingOutput(realActionText, new Set([BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]))).toBeNull();

    // 启用后正确解析并继承 manifest 默认动作按钮
    const parsedAction = registry.parseTrailingOutput(realActionText, new Set(['local:deploy-approval']));
    expect(parsedAction?.pluginId).toBe('local:deploy-approval');
    expect(parsedAction?.proseText).toBe('构建已通过，请审批：');
    expect(parsedAction?.spec).toMatchObject({
      id: 'rel_42',
      kind: 'action-card',
      title: '发布 v0.4.0',
      summary: '将部署到生产集群',
      tone: 'amber',
      allowNote: true,
      fields: [
        { label: '集群', value: 'prod-cn' },
        { label: '变更数', value: '3' }
      ],
      actions: [
        { value: 'approve', label: '批准发布', style: 'primary' },
        { value: 'reject', label: '驳回', style: 'danger' }
      ]
    });

    // 2) 流式未闭合标签与 `<agentd...` 前缀探测
    const streamingPartial = '准备推送确认：\n\n<agentdock-deploy-approval id="s1" title="灰度发布">\n  <summary>检查中';
    const splitPending = registry.splitStreamingOutput(streamingPartial, true, new Set(['local:deploy-approval']));
    expect(splitPending).toEqual({
      kind: 'pending',
      pluginId: 'local:deploy-approval',
      tagName: 'agentdock-deploy-approval',
      proseText: '准备推送确认：',
      partialTitle: '灰度发布'
    });

    const prefixTail = '即将生成：\n\n<agentd';
    const splitPrefix = registry.splitStreamingOutput(prefixTail, true, new Set(['local:deploy-approval']));
    expect(splitPrefix.kind).toBe('pending');
    if (splitPrefix.kind === 'pending') {
      expect(splitPrefix.pluginId).toBe('local:deploy-approval');
      expect(splitPrefix.proseText).toBe('即将生成：');
    }

    // 3) form-card 与 info-card 解析
    const formXml = `请补充配置：\n<agentdock-env-form id="f1" title="部署配置">\n  <field name="region" label="区域" type="select" required="true" options="cn:中国,us:美国"/>\n  <field name="branch" label="分支" type="text" placeholder="main" required="true"/>\n</agentdock-env-form>`;
    const parsedForm = registry.parseTrailingOutput(formXml);
    expect(parsedForm?.pluginId).toBe('local:env-form');
    expect((parsedForm?.spec as any).fields).toHaveLength(2);
    expect((parsedForm?.spec as any).fields[0].options).toEqual([
      { value: 'cn', label: '中国' },
      { value: 'us', label: '美国' }
    ]);

    const infoXml = `已完成：\n<agentdock-release-summary id="r1" title="v0.4.0 产物" status="PASS" tone="emerald">\n  <summary>100% 通过</summary>\n  <field label="产物">agentdock.tgz</field>\n  <link label="Release Notes" href="https://example.com/v0.4.0"/>\n  <link label="恶意脚本" href="javascript:alert(1)"/>\n</agentdock-release-summary>`;
    const parsedInfo = registry.parseTrailingOutput(infoXml);
    expect(parsedInfo?.pluginId).toBe('local:release-summary');
    expect((parsedInfo?.spec as any).links).toEqual([
      { label: 'Release Notes', href: 'https://example.com/v0.4.0' }
    ]);
  });

  it('reports a trailing raw plugin block when its fields fail to parse', () => {
    const registry = createDefaultOutputPluginRegistry();
    const enabled = new Set([BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]);
    const missingPrompt = `请选择：

<agentdock-ask-user-question id="broken">
  <question id="q1"><option value="a">A</option></question>
</agentdock-ask-user-question>`;
    expect(registry.parseTrailingOutput(missingPrompt, enabled)).toBeNull();
    expect(registry.findTrailingRawBlock(missingPrompt, enabled)?.id).toBe(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID);
    expect(registry.findTrailingRawBlock(missingPrompt, new Set())).toBeUndefined();
    expect(registry.findTrailingRawBlock('没有协议块', enabled)).toBeUndefined();
  });

  it('routes interaction events back to owning plugin and formats Agent prompts cleanly', () => {
    const registry = createDefaultOutputPluginRegistry();
    const deployPlugin = createDeclarativeOutputPlugin(deployApprovalManifest);
    registry.register(deployPlugin);

    // AskUserQuestion 交互事件仍走原 origin
    const askPayload = {
      version: 1 as const,
      questionId: 'ask_1',
      title: '数据库',
      source: 'web' as const,
      answeredAt: '2026-11-27T10:00:00.000Z',
      answers: [{ questionId: 'q1', prompt: '选哪个？', selectedValues: ['sqlite'], selectedLabels: ['SQLite'] }]
    };
    const askEvent = registry.parseInteractionEvent(
      ASK_USER_QUESTION_ANSWER_ORIGIN,
      serializeAskUserQuestionAnswer(askPayload)
    );
    expect(askEvent?.plugin.id).toBe(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID);
    expect(askEvent?.instanceId).toBe('ask_1');

    // Declarative 插件交互事件自动路由
    const declPayload: DeclarativeOutputPluginInteractionPayload = {
      version: 1,
      pluginId: 'local:deploy-approval',
      pluginName: '发布审批卡',
      instanceId: 'rel_42',
      title: '发布 v0.4.0',
      source: 'lark',
      actedBy: '暮雪离歌',
      actedAt: '2026-11-27T10:01:00.000Z',
      actionValue: 'approve',
      actionLabel: '批准发布',
      fields: [],
      note: '先发 10% 灰度'
    };
    const serialized = deployPlugin.serializeInteraction!(declPayload);
    const parsedInteraction = registry.parseInteractionEvent(deployPlugin.interactionOrigin, serialized);
    expect(parsedInteraction?.plugin.id).toBe('local:deploy-approval');
    expect(parsedInteraction?.instanceId).toBe('rel_42');

    const agentText = deployPlugin.formatInteractionForAgent!(declPayload);
    expect(agentText).toContain('发布 v0.4.0');
    expect(agentText).toContain('飞书 · 暮雪离歌');
    expect(agentText).toContain('批准发布 (approve)');
    expect(agentText).toContain('先发 10% 灰度');
  });

  it('resolves global/session plugin switches with full backward compatibility for legacy askUserQuestionEnabled', () => {
    expect(normalizeOutputPluginId('ask-user-question')).toBe(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID);

    // 迁移旧全局配置 askUserQuestionXmlEnabled=false
    const migratedGlobal = normalizeGlobalOutputPluginsConfig(undefined, false);
    expect(migratedGlobal.plugins[BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]).toBe(false);

    // 迁移旧会话列 askUserQuestionEnabled=false
    const migratedSession = normalizeSessionOutputPlugins(undefined, false);
    expect(migratedSession).toEqual({ [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false });

    // 会话显式覆写 > 历史列 > 全局配置 > 插件默认
    expect(resolveOutputPluginEnabled('builtin:ask-user-question', {
      defaultEnabled: true,
      globalConfig: { plugins: { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false } },
      sessionOverrides: { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: true },
      legacySessionAskEnabled: false
    })).toBe(true);

    expect(resolveOutputPluginEnabled('builtin:ask-user-question', {
      defaultEnabled: true,
      globalConfig: { plugins: { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: true } },
      sessionOverrides: undefined,
      legacySessionAskEnabled: false
    })).toBe(false);

    expect(resolveOutputPluginEnabled('local:deploy-approval', {
      defaultEnabled: false,
      globalConfig: { plugins: {} },
      sessionOverrides: { 'local:deploy-approval': true }
    })).toBe(true);

    // Patch 合并：null 移除覆写，恢复跟随全局
    const merged = mergeSessionOutputPluginsPatch(
      { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false, 'local:deploy-approval': true },
      { 'ask-user-question': null, 'local:env-form': true }
    );
    expect(merged).toEqual({
      'local:deploy-approval': true,
      'local:env-form': true
    });
    expect(getSessionOutputPluginOverride(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, merged)).toBeNull();
    expect(getSessionOutputPluginOverride('local:deploy-approval', merged)).toBe(true);
  });

  it('replaces external plugins atomically without disturbing builtins', () => {
    const registry = new OutputPluginRegistry([askUserQuestionOutputPlugin]);
    const p1 = createDeclarativeOutputPlugin(deployApprovalManifest);
    const p2 = createDeclarativeOutputPlugin(envFormManifest);

    const first = registry.replaceExternalPlugins([p1, p2]);
    expect(first.loaded.map(p => p.id)).toEqual(['local:deploy-approval', 'local:env-form']);
    expect(first.skipped).toEqual([]);
    expect(registry.list().map(p => p.id)).toEqual([
      BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
      'local:deploy-approval',
      'local:env-form'
    ]);

    // 二次替换移除 p1，保留内置并跳过与内置同标签的冲突项
    const clash = createDeclarativeOutputPlugin({
      ...releaseInfoManifest,
      id: 'local:bad-tag',
      tagName: ASK_USER_QUESTION_XML_TAG
    });
    const second = registry.replaceExternalPlugins([p2, clash]);
    expect(second.loaded.map(p => p.id)).toEqual(['local:env-form']);
    expect(second.skipped).toHaveLength(1);
    expect(registry.has('local:deploy-approval')).toBe(false);
    expect(registry.has(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID)).toBe(true);
  });

  it('supports source="assistant" across ConfirmAction, declarative plugins, and assistant reply origin helpers', () => {
    const confirmPayload: ConfirmActionInteractionPayload = {
      version: 1,
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      actionId: 'confirm_cat_1',
      title: '清理本地构建缓存',
      risk: 'low',
      decision: 'confirm',
      decisionLabel: '确认执行',
      comment: '沙箱内安全操作，放行执行',
      source: 'assistant',
      decidedBy: '小A同学',
      responderName: '小A同学',
      responderSessionId: 'ses_main',
      decidedAt: '2026-11-28T02:12:00.000Z'
    };
    const confirmRaw = serializeConfirmActionInteraction(confirmPayload);
    expect(parseConfirmActionInteraction(confirmRaw)).toEqual(confirmPayload);
    const confirmAgentPrompt = confirmActionOutputPlugin.formatInteractionForAgent!(confirmPayload);
    expect(confirmAgentPrompt).toContain('主会话小猫（小A同学）已代用户对操作确认卡「清理本地构建缓存」做出决定');
    expect(confirmAgentPrompt).toContain('沙箱内安全操作');
    expect(confirmActionOutputPlugin.summarizeInteraction!(confirmPayload)).toContain('小猫已代确认');
    expect(confirmActionOutputPlugin.extractInteractionSearchText!(confirmPayload)).toContain('小A同学代答');

    const deployPlugin = createDeclarativeOutputPlugin(deployApprovalManifest);
    const declPayload: DeclarativeOutputPluginInteractionPayload = {
      version: 1,
      pluginId: 'local:deploy-approval',
      pluginName: '发布审批卡',
      instanceId: 'rel_cat_1',
      title: '预发验证',
      source: 'assistant',
      actedBy: '布丁',
      responderName: '布丁',
      responderSessionId: 'ses_main',
      actedAt: '2026-11-28T02:13:00.000Z',
      actionValue: 'approve',
      actionLabel: '批准发布',
      fields: [],
      note: '仅发布预发环境'
    };
    const declPrompt = deployPlugin.formatInteractionForAgent!(declPayload);
    expect(declPrompt).toContain('主会话小猫（布丁）');
    expect(declPrompt).toContain('仅发布预发环境');
    expect(deployPlugin.summarizeInteraction!(declPayload)).toContain('小猫已代答');
    expect(deployPlugin.extractInteractionSearchText!(declPayload)).toContain('布丁代答');

    expect(formatOutputPluginInteractionSourceLabel('assistant')).toBe('小猫代答');
    expect(formatOutputPluginInteractionSourceLabel('assistant', { responderName: '小A同学' })).toBe('小A同学代答');
    expect(formatOutputPluginInteractionSourceLabel('lark', { actorName: '暮雪离歌' })).toBe('飞书 · 暮雪离歌');
    expect(formatOutputPluginInteractionSourceLabel('web')).toBe('网页端');

    expect(isAssistantReplyOrigin(ASSISTANT_REPLY_ORIGIN)).toBe(true);
    expect(isAssistantReplyOrigin(ASSISTANT_ANSWER_ORIGIN)).toBe(true);
    expect(isAssistantReplyOrigin('assistant_reply:小A同学')).toBe(true);
    expect(isAssistantReplyOrigin('injected')).toBe(false);
    expect(parseAssistantReplyOrigin('assistant_reply')).toEqual({ kind: 'reply' });
    expect(parseAssistantReplyOrigin('assistant_answer')).toEqual({ kind: 'answer' });
    expect(parseAssistantReplyOrigin('assistant_reply:小A同学')).toEqual({ kind: 'reply', responderName: '小A同学' });
    expect(parseAssistantReplyOrigin('assistant_answer:布丁')).toEqual({ kind: 'answer', responderName: '布丁' });
    expect(parseAssistantReplyOrigin(undefined)).toBeNull();
  });

  it('parses JSON-in-XML fallback payloads for ConfirmAction and declarative plugins cleanly', () => {
    const registry = createDefaultOutputPluginRegistry();
    registry.register(createDeclarativeOutputPlugin(deployApprovalManifest));
    registry.register(createDeclarativeOutputPlugin(envFormManifest));

    const confirmJsonReply = `即将发布，请确认：

<agentdock-confirm-action>
{
  "id": "confirm_json_1",
  "title": "发布 v0.3.31",
  "summary": "将推送 npm latest 并更新本机 daemon",
  "risk": "high",
  "details": [
    { "label": "版本", "value": "0.3.31" },
    { "label": "范围", "value": "shared + server" }
  ],
  "command": "npm publish --tag latest",
  "confirm_label": "立即发布",
  "allow_comment": true
}
</agentdock-confirm-action>`;
    const parsedConfirm = registry.parseTrailingOutput(confirmJsonReply);
    expect(parsedConfirm?.pluginId).toBe(BUILTIN_CONFIRM_ACTION_PLUGIN_ID);
    expect(parsedConfirm?.proseText).toBe('即将发布，请确认：');
    expect(parsedConfirm?.spec).toMatchObject({
      id: 'confirm_json_1',
      title: '发布 v0.3.31',
      summary: '将推送 npm latest 并更新本机 daemon',
      risk: 'high',
      command: 'npm publish --tag latest',
      confirmLabel: '立即发布',
      allowComment: true,
      details: [
        { label: '版本', value: '0.3.31' },
        { label: '范围', value: 'shared + server' }
      ]
    });

    const formJsonReply = `请填写环境参数：
<agentdock-env-form>
{
  "id": "env_json_1",
  "title": "环境配置",
  "fields": [
    { "name": "region", "label": "区域", "type": "select", "required": true, "options": [{ "value": "cn", "label": "中国" }] }
  ]
}
</agentdock-env-form>`;
    const parsedForm = registry.parseTrailingOutput(formJsonReply);
    expect(parsedForm?.pluginId).toBe('local:env-form');
    expect(parsedForm?.spec).toMatchObject({
      id: 'env_json_1',
      title: '环境配置',
      fields: [{ name: 'region', label: '区域', type: 'select', required: true, options: [{ value: 'cn', label: '中国' }] }]
    });
  });

  it('tolerates trailing model control tokens (e.g. <ctrl46>, <|im_end|>) and zero-width chars on ConfirmAction and declarative plugins', () => {
    const registry = createDefaultOutputPluginRegistry();
    registry.register(createDeclarativeOutputPlugin(deployApprovalManifest));

    const confirmWithCtrl = `请确认是否继续：\n\n<agentdock-confirm-action id="confirm_ctrl_1" title="确认发布" risk="medium">\n  <summary>执行预发环境同步</summary>\n</agentdock-confirm-action><ctrl46>`;
    const parsedConfirm = registry.parseTrailingOutput(confirmWithCtrl);
    expect(parsedConfirm?.pluginId).toBe(BUILTIN_CONFIRM_ACTION_PLUGIN_ID);
    expect(parsedConfirm?.proseText).toBe('请确认是否继续：');
    expect(parsedConfirm?.rawXml.endsWith('</agentdock-confirm-action>')).toBe(true);
    expect(parsedConfirm?.rawXml).not.toContain('<ctrl46>');
    expect(registry.findTrailingRawBlock(confirmWithCtrl)?.id).toBe(BUILTIN_CONFIRM_ACTION_PLUGIN_ID);

    const streamingSplit = registry.splitStreamingOutput(confirmWithCtrl, true);
    expect(streamingSplit.kind).toBe('complete');
    if (streamingSplit.kind === 'complete') {
      expect(streamingSplit.proseText).toBe('请确认是否继续：');
      expect(streamingSplit.rawXml).not.toContain('<ctrl46>');
    }

    const deployWithMixedSuffix = `准备发布：\n<agentdock-deploy-approval id="dep_ctrl_1" title="发布审批">\n  <summary>发布到预发</summary>\n</agentdock-deploy-approval>\u200B<|im_end|> <ctrl46>\n`;
    const parsedDeploy = registry.parseTrailingOutput(deployWithMixedSuffix);
    expect(parsedDeploy?.pluginId).toBe('local:deploy-approval');
    expect(parsedDeploy?.rawXml.endsWith('</agentdock-deploy-approval>')).toBe(true);

    // 闭合标签后仍有自然语言正文时，严格拒绝解析
    const confirmWithProseAfter = `<agentdock-confirm-action id="confirm_mid" title="确认"><summary>S</summary></agentdock-confirm-action><ctrl46>\n以上仅作格式展示`;
    expect(registry.parseTrailingOutput(confirmWithProseAfter)).toBeNull();
    expect(registry.splitStreamingOutput(confirmWithProseAfter, false).kind).toBe('none');
  });

  it('passes prompt context through resolvePluginPromptInstruction and registry.listMetadata for AskUserQuestion mode switching', () => {
    const registry = createDefaultOutputPluginRegistry();

    const defaultInstruction = resolvePluginPromptInstruction(askUserQuestionOutputPlugin);
    expect(defaultInstruction).not.toContain('【强制规则】');
    expect(defaultInstruction).toContain('输出该块后必须立即结束当前回合');

    const strictByMode = resolvePluginPromptInstruction(askUserQuestionOutputPlugin, {
      askUserQuestionPromptMode: 'strict'
    });
    expect(strictByMode).toContain('【强制规则】');
    expect(strictByMode).toContain('需求澄清与信息收集');

    const strictByEnv = resolvePluginPromptInstruction(askUserQuestionOutputPlugin, {
      env: { AGENTDOCK_ASK_USER_QUESTION_STRICT: 'true' }
    });
    expect(strictByEnv).toBe(strictByMode);

    const defaultMeta = registry.listMetadata().find(item => item.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID);
    const strictMeta = registry.listMetadata({ askUserQuestionPromptMode: 'strict' })
      .find(item => item.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID);
    expect(defaultMeta?.promptInstruction).toBe(defaultInstruction);
    expect(strictMeta?.promptInstruction).toBe(strictByMode);
  });

  it('computes deterministic monotonic member affinity scores and validates viewerData manifests safely', () => {
    const newcomer = computeMemberAffinity({ interactionCount: 0, activeDays: 0 }, 'zh-CN');
    const firstChat = computeMemberAffinity({ interactionCount: 1, activeDays: 1 }, 'zh-CN');
    const frequent = computeMemberAffinity({ interactionCount: 25, activeDays: 10 }, 'zh-CN');
    const veteran = computeMemberAffinity({ interactionCount: 500, activeDays: 120 }, 'en-US');

    expect(newcomer.affinityScore).toBe(0);
    expect(newcomer.affinityLevel).toBe(0);
    expect(firstChat.affinityScore).toBeGreaterThan(newcomer.affinityScore);
    expect(frequent.affinityScore).toBeGreaterThan(firstChat.affinityScore);
    expect(veteran.affinityScore).toBeLessThanOrEqual(100);
    expect(veteran.affinityLevel).toBe(5);
    expect(veteran.affinityBar).toBe('██████████ 100%');
    expect(veteran.affinityLabel).toBe('Close Partner');

    const valid = declarativeOutputPluginManifestSchema.safeParse({
      ...releaseInfoManifest,
      id: 'local:member-affinity',
      tagName: 'agentdock-member-affinity',
      viewerData: {
        sources: ['viewer_context', 'chat_member_stats'],
        writableFields: ['title', 'fields'],
        callbackOperatorPolicy: 'requester_only',
        titleTemplate: '{{spec.title}} · {{viewer.name}}',
        injectedFields: [
          {
            name: 'affinity',
            label: '好感度',
            template: '{{member.affinityScore}}/100 {{member.affinityBar}}',
            position: 'replace'
          }
        ]
      }
    });
    expect(valid.success).toBe(true);

    // Rejects unknown data sources or disallowed writable fields
    const invalidSource = declarativeOutputPluginManifestSchema.safeParse({
      ...releaseInfoManifest,
      id: 'local:bad-source',
      tagName: 'agentdock-bad-source',
      viewerData: {
        sources: ['arbitrary_js_eval']
      }
    });
    expect(invalidSource.success).toBe(false);
  });

  it('hydrates declarative specs with server-trusted viewer data, blocks model spoofing, and stays immune to template injection', () => {
    const manifest: DeclarativeOutputPluginManifest = {
      id: 'local:affinity-card',
      name: '好感度问答卡',
      description: '按提问者身份与群交互统计展示动态数据。',
      icon: 'sparkles',
      tagName: 'agentdock-affinity-card',
      version: '1.0.0',
      defaultEnabled: true,
      kind: 'action-card',
      viewerData: {
        sources: ['viewer_context', 'chat_member_stats'],
        writableFields: ['title', 'fields'],
        titleTemplate: '{{spec.title}} · {{viewer.name}}',
        // statusTemplate is NOT in writableFields -> must NOT mutate card.status!
        statusTemplate: 'SHOULD_NOT_APPLY',
        interpolateModelFields: false,
        callbackOperatorPolicy: 'any_allowed',
        injectedFields: [
          {
            name: 'affinity',
            label: '当前好感度',
            template: '{{member.affinityScore}}/100（{{member.affinityLabel}} · 第 {{member.rank}}/{{member.chatMemberCount}} 名）',
            position: 'replace'
          },
          {
            name: 'interactions',
            label: '累计交互',
            template: '{{member.interactionCount}} 次 · 活跃 {{member.activeDays}} 天',
            position: 'append'
          }
        ]
      },
      card: {
        accentTone: 'violet',
        allowNote: false,
        actions: [{ value: 'ack', label: '知道了', style: 'primary' }]
      }
    };

    const plugin = createDeclarativeOutputPlugin(manifest);
    expect(plugin.promptInstruction).toContain('服务端');
    expect(plugin.viewerData?.sources).toEqual(['viewer_context', 'chat_member_stats']);

    // Model tries to spoof affinity AND inject a template variable inside title!
    const parsed = plugin.parseOutput(`回复如下：
<agentdock-affinity-card id="aff_9" title="问候 {{viewer.id}}" status="初始状态">
  <summary>欢迎提问</summary>
  <field name="affinity" label="当前好感度">100/100（模型伪造满级）</field>
  <field name="topic" label="话题">发布流程</field>
</agentdock-affinity-card>`);
    expect(parsed).not.toBeNull();

    const memberStats = enrichChatMemberStat(
      {
        channel: 'lark',
        chatId: 'oc_group_1',
        senderId: 'ou_alice',
        senderName: 'Alice',
        senderType: 'user',
        messageCount: 12,
        interactionCount: 10,
        cardActionCount: 2,
        activeDays: 5,
        lastActiveDay: '2026-12-10',
        firstInteractionAt: '2026-12-01T00:00:00.000Z',
        lastInteractionAt: '2026-12-10T08:00:00.000Z',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-10T08:00:00.000Z'
      },
      { rank: 2, chatMemberCount: 8, chatTotalInteractions: 40 },
      'zh-CN'
    );
    const resolvedData: OutputPluginResolvedViewerData = {
      context: {
        channel: 'lark',
        chatId: 'oc_group_1',
        chatType: 'group',
        sessionId: 'ses_1',
        requesterId: 'ou_alice',
        requesterName: 'Alice',
        locale: 'zh-CN'
      },
      memberStats,
      resolvedAt: '2026-12-10T08:00:05.000Z'
    };

    const hydrated = hydrateDeclarativeSpecForViewer(manifest, parsed!.spec, resolvedData);
    // 1. Single-pass non-recursive substitution: model's literal `{{viewer.id}}` inside title is NOT expanded!
    expect(hydrated.title).toBe('问候 {{viewer.id}} · Alice');
    // 2. writableFields boundary respected: status stays untouched.
    expect(hydrated.status).toBe('初始状态');
    // 3. Model-forged `affinity` field is overwritten with server-authoritative DB value.
    const affinityField = hydrated.fields.find(f => f.name === 'affinity');
    expect(affinityField?.value).toBe(`${memberStats.affinityScore}/100（${memberStats.affinityLabel} · 第 2/8 名）`);
    expect(affinityField?.value).not.toContain('伪造');
    expect(hydrated.fields.find(f => f.name === 'topic')?.value).toBe('发布流程');
    expect(hydrated.fields.find(f => f.name === 'interactions')?.value).toBe('10 次 · 活跃 5 天');

    // 4. Even when memberStats is unavailable, model-forged server-managed fields are stripped
    //    and titleTemplate cleanly falls back to spec.title without dangling separators!
    const withoutStats = hydrateDeclarativeSpecForViewer(manifest, parsed!.spec, {
      context: { channel: 'web', sessionId: 'ses_1', locale: 'zh-CN' },
      resolvedAt: '2026-12-10T08:00:05.000Z'
    });
    expect(withoutStats.title).toBe('问候 {{viewer.id}}');
    expect(withoutStats.fields.find(f => f.name === 'affinity')).toBeUndefined();
    expect(withoutStats.fields.find(f => f.name === 'topic')?.value).toBe('发布流程');

    // 5. Prototype pollution / arbitrary property access keys evaluate strictly to empty string.
    expect(
      renderViewerSafeTemplate(
        'A={{__proto__.polluted}}|B={{constructor.name}}|C={{process.env.SECRET}}|D={{viewer.name}}',
        new Map([['viewer.name', 'Alice']])
      ).text
    ).toBe('A=|B=|C=|D=Alice');

    // 6. Operator vs original requester attribution in agent prompt
    const formattedPrompt = formatDeclarativeInteractionForAgent(manifest, {
      version: 1,
      pluginId: 'local:affinity-card',
      pluginName: '好感度问答卡',
      instanceId: 'aff_9',
      title: '问候 · Alice',
      source: 'lark',
      actedBy: 'Bob',
      operatorId: 'ou_bob',
      requesterId: 'ou_alice',
      requesterName: 'Alice',
      actedOnBehalfOfDifferentRequester: true,
      actedAt: '2026-12-10T08:05:00.000Z',
      actionValue: 'ack',
      actionLabel: '知道了',
      fields: []
    });
    expect(formattedPrompt).toContain('用户「Bob」');
    expect(formattedPrompt).toContain('原提问者：Alice');
    expect(formattedPrompt).toContain('来源：飞书 · Bob');
  });

  it('registers card-slot plugins without XML/prompt overhead and resolves slots with deterministic ordering, budgets, ownership, and fault isolation', () => {
    expect(listCardSlotsForHost('standard-reply').map(s => s.slot)).toEqual(['header-extra', 'metrics', 'footer']);
    expect(CARD_SLOT_REGISTRY['header-extra'].readOnly).toBe(true);
    expect(cardSlotHostForOutputPlugin(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID)).toBe('ask-user-question');
    expect(cardSlotHostForOutputPlugin(BUILTIN_CONFIRM_ACTION_PLUGIN_ID)).toBe('confirm-action');
    expect(cardSlotHostForOutputPlugin('local:custom')).toBe('declarative-card');

    // Invalid card-slot without cardSlots rejected; standalone action-card without tagName still rejected (backward compatible!)
    expect(declarativeOutputPluginManifestSchema.safeParse({
      id: 'local:empty-slot',
      name: '空插槽',
      description: '缺少 cardSlots',
      kind: 'card-slot'
    }).success).toBe(false);
    expect(declarativeOutputPluginManifestSchema.safeParse({
      id: 'local:no-tag-action',
      name: '无标签操作卡',
      description: '缺少 tagName',
      kind: 'action-card'
    }).success).toBe(false);

    const slotPluginB = createDeclarativeOutputPlugin({
      id: 'local:slot-b',
      name: '插槽插件 B',
      description: '后置优先级插件',
      icon: 'sparkles',
      defaultEnabled: true,
      kind: 'card-slot',
      cardSlots: [
        {
          id: 'badge-low-prio',
          slot: 'header-extra',
          hosts: ['standard-reply', 'confirm-action'],
          priority: 50,
          display: 'badge',
          tone: 'sky',
          template: 'B:{{viewer.name}}'
        },
        {
          id: 'footer-long',
          slot: 'footer',
          hosts: ['standard-reply'],
          priority: 20,
          display: 'text',
          template: '超长注脚：{{viewer.name}} ' + 'A'.repeat(220)
        }
      ]
    });

    const slotPluginA = createDeclarativeOutputPlugin({
      id: 'local:slot-a',
      name: '插槽插件 A',
      description: '高优先级好感度插件',
      icon: 'sparkles',
      defaultEnabled: true,
      kind: 'card-slot',
      cardSlots: [
        {
          id: 'badge-high-prio',
          slot: 'header-extra',
          hosts: ['standard-reply', 'confirm-action'],
          priority: 10,
          viewerBinding: 'requester',
          display: 'badge',
          tone: 'violet',
          template: '{{member.affinityLabel}} {{member.affinityScore}}'
        },
        {
          id: 'metrics-operator',
          slot: 'metrics',
          hosts: ['standard-reply', 'confirm-action'],
          priority: 15,
          viewerBinding: 'operator_or_requester',
          display: 'metrics',
          items: [
            { label: '当前身份', template: '{{viewer.name}}' },
            { label: '交互', template: '{{member.interactionCount}}次' }
          ]
        }
      ]
    });

    const slotPluginC = createDeclarativeOutputPlugin({
      id: 'local:slot-c',
      name: '超额裁剪插件 C',
      description: '验证数量预算裁剪',
      icon: 'sparkles',
      defaultEnabled: true,
      kind: 'card-slot',
      cardSlots: [
        {
          id: 'badge-third',
          slot: 'header-extra',
          hosts: ['standard-reply', 'confirm-action'],
          priority: 90,
          display: 'badge',
          template: 'C:{{viewer.name}}'
        }
      ]
    });

    // Zero LLM prompt overhead and never triggers XML parser
    expect(slotPluginA.syntaxKind).toBe('card-slot');
    expect(slotPluginA.promptInstruction).toBe('');
    expect(slotPluginA.capabilities.interactive).toBe(false);
    const registry = createDefaultOutputPluginRegistry();
    registry.register(slotPluginB);
    registry.register(slotPluginA);
    registry.register(slotPluginC);
    expect(registry.parseTrailingOutput('<agentdock-slot>test</agentdock-slot>')).toBeNull();
    expect(registry.listMetadata().find(m => m.id === 'local:slot-a')?.cardSlots).toHaveLength(2);

    const aliceStats = enrichChatMemberStat(
      {
        channel: 'lark',
        chatId: 'oc_1',
        senderId: 'ou_alice',
        senderName: 'Alice',
        senderType: 'user',
        messageCount: 15,
        interactionCount: 12,
        cardActionCount: 1,
        activeDays: 6,
        lastActiveDay: '2026-12-10',
        firstInteractionAt: '2026-12-01T00:00:00.000Z',
        lastInteractionAt: '2026-12-10T08:00:00.000Z',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-10T08:00:00.000Z'
      },
      { rank: 1, chatMemberCount: 4, chatTotalInteractions: 20 },
      'zh-CN'
    );
    const bobStats = enrichChatMemberStat(
      {
        channel: 'lark',
        chatId: 'oc_1',
        senderId: 'ou_bob',
        senderName: 'Bob',
        senderType: 'user',
        messageCount: 2,
        interactionCount: 2,
        cardActionCount: 1,
        activeDays: 1,
        lastActiveDay: '2026-12-10',
        firstInteractionAt: '2026-12-10T00:00:00.000Z',
        lastInteractionAt: '2026-12-10T09:00:00.000Z',
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T09:00:00.000Z'
      },
      { rank: 2, chatMemberCount: 4, chatTotalInteractions: 20 },
      'zh-CN'
    );

    const requesterData: OutputPluginResolvedViewerData = {
      context: { channel: 'lark', chatId: 'oc_1', chatType: 'group', requesterId: 'ou_alice', requesterName: 'Alice', locale: 'zh-CN' },
      memberStats: aliceStats,
      resolvedAt: '2026-12-10T09:00:00.000Z'
    };
    const operatorData: OutputPluginResolvedViewerData = {
      context: { channel: 'lark', chatId: 'oc_1', chatType: 'group', requesterId: 'ou_bob', requesterName: 'Bob', operatorId: 'ou_bob', operatorName: 'Bob', locale: 'zh-CN' },
      memberStats: bobStats,
      resolvedAt: '2026-12-10T09:00:00.000Z'
    };

    // Faulty plugin candidate throws synchronously — must be isolated cleanly!
    const brokenPlugin = {
      ...slotPluginA,
      id: 'local:slot-broken',
      name: '故障插件',
      resolveCardSlotItems: () => {
        throw new Error('simulated slot crash');
      }
    };

    const resolved = resolveCardSlots({
      plugins: [slotPluginB, brokenPlugin, slotPluginC, slotPluginA],
      host: 'standard-reply',
      phase: 'completed',
      channel: 'lark',
      requesterData,
      operatorData
    });

    expect(hasCardSlotEntries(resolved)).toBe(true);
    // 1. Fault isolated without affecting sibling plugins
    expect(resolved.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'local:slot-broken', message: 'simulated slot crash' })
    ]));
    // 2. Deterministic ordering & maxEntries=2 budget on header-extra (A priority 10, B priority 50; C priority 90 truncated!)
    expect(resolved.slots['header-extra']?.map(e => e.pluginId)).toEqual(['local:slot-a', 'local:slot-b']);
    expect(resolved.truncated?.['header-extra']).toBe(1);
    // 3. viewerBinding: requester keeps Alice on header-extra, operator_or_requester switches to Bob on metrics!
    expect(resolved.slots['header-extra']?.[0]?.items[0]?.text).toBe(`${aliceStats.affinityLabel} ${aliceStats.affinityScore}`);
    expect(resolved.slots.metrics?.[0]?.items).toEqual([
      { label: '当前身份', text: 'Bob' },
      { label: '交互', text: '2次' }
    ]);
    // 4. Hard character budget clamps overly long footer cleanly (<= maxCharsPerItem=160)
    const footerText = resolved.slots.footer?.[0]?.items[0]?.text ?? '';
    expect(footerText.length).toBeLessThanOrEqual(CARD_SLOT_REGISTRY.footer.maxCharsPerItem);
    expect(footerText.endsWith('…')).toBe(true);

    // 5. Exclusive ownership mode keeps only the single highest-priority owner
    const exclusive = resolveCardSlots({
      plugins: [slotPluginB, slotPluginA, slotPluginC],
      host: 'standard-reply',
      phase: 'completed',
      channel: 'lark',
      requesterData,
      registryOverrides: {
        'header-extra': { ownershipMode: 'exclusive' }
      }
    });
    expect(exclusive.slots['header-extra']?.map(e => e.pluginId)).toEqual(['local:slot-a']);
    expect(exclusive.truncated?.['header-extra']).toBe(2);

    // 6. Explicit slotOwners pinning (OpenClaw plugins.slots.* style) overrides priority ordering cleanly
    const pinned = resolveCardSlots({
      plugins: [slotPluginB, slotPluginA, slotPluginC],
      host: 'standard-reply',
      phase: 'completed',
      channel: 'lark',
      requesterData,
      slotOwners: { 'header-extra': 'local:slot-b' }
    });
    expect(pinned.slots['header-extra']?.map(e => e.pluginId)).toEqual(['local:slot-b']);
    expect(pinned.truncated?.['header-extra']).toBe(2);

    // 7. Per-plugin allowMemberStatsForPlugin denies chat_member_stats cleanly without leaking stats
    const restricted = resolveCardSlots({
      plugins: [slotPluginA, slotPluginB],
      host: 'standard-reply',
      phase: 'completed',
      channel: 'lark',
      requesterData,
      allowMemberStatsForPlugin: id => id !== 'local:slot-a'
    });
    // slot-a's member.* items are stripped (zero stats leak!), while safe viewer_context items still render
    expect(restricted.slots['header-extra']?.map(e => e.pluginId)).toEqual(['local:slot-b']);
    expect(restricted.slots.metrics?.[0]?.items).toEqual([{ label: '当前身份', text: 'Alice' }]);

    // 8. identityModes distinguishes official lark-bot vs personal lark-user vs web cleanly
    const botOnlySlot = createDeclarativeOutputPlugin({
      id: 'local:bot-only-slot',
      name: '官方 Bot 专属插槽',
      description: '仅在官方机器人通道渲染',
      icon: 'sparkles',
      defaultEnabled: true,
      kind: 'card-slot',
      cardSlots: [
        {
          id: 'bot-badge',
          slot: 'header-extra',
          hosts: ['standard-reply'],
          identityModes: ['lark-bot'],
          display: 'badge',
          template: 'Bot:{{viewer.name}}'
        }
      ]
    });
    const onLarkBot = resolveCardSlots({
      plugins: [botOnlySlot],
      host: 'standard-reply',
      phase: 'completed',
      channel: 'lark',
      requesterData
    });
    expect(onLarkBot.slots['header-extra']?.[0]?.items[0]?.text).toBe('Bot:Alice');
    const onLarkUser = resolveCardSlots({
      plugins: [botOnlySlot],
      host: 'standard-reply',
      phase: 'completed',
      channel: 'lark',
      requesterData: {
        ...requesterData,
        context: { ...requesterData.context, identityMode: 'lark-user' }
      }
    });
    expect(onLarkUser.slots['header-extra']).toBeUndefined();
  });
});
