import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { getSettingsCategoryMap } from '../settings/settings-registry';
import { MobileSettingsPage } from './MobileSettingsPage';

const mobileDir = dirname(fileURLToPath(import.meta.url));

describe('G7: 移动端设置页分组样式、路由直达与零 --m-* 私有色板守卫', () => {
  it('模型与执行引擎 / 消息提醒 / 主会话三项路由各自直达且目标分类存在于 settings-registry', () => {
    const src = readFileSync(join(mobileDir, 'MobileSettingsPage.tsx'), 'utf8');
    const categories = getSettingsCategoryMap('zh-CN');

    // 模型与执行引擎直达 models-engines（不再使用已失效的 'models'）
    expect(src).toContain("openAppDialog('settings', { settingsCategory: 'models-engines' }), 'mobile-settings-models-row'");
    expect(src).not.toContain("settingsCategory: 'models'");
    expect(categories['models-engines']).toBeTruthy();

    // 消息与打扰控制直达 notifications
    expect(src).toContain("openAppDialog('notifications'), 'mobile-settings-notifications-row'");

    // 主会话与托管策略直达 assistant
    expect(src).toContain("openAppDialog('assistant'), 'mobile-settings-assistant-row'");
  });

  it('SSR 渲染 iOS 分组列表（bg-rail 底 + bg-white 分组卡片 + 三项独立入口）且不出现 Mobile Shell v1 落款', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale: 'zh-CN' },
          createElement(MobileSettingsPage, {
            archivedCount: 3,
            outputPluginsEnabledCount: 2,
            larkConnected: true,
            onOpenNodes: vi.fn(),
            onBack: vi.fn()
          })
        )
      )
    );

    expect(html).toContain('data-testid="mobile-settings-page"');
    expect(html).toContain('bg-rail');
    expect(html).toContain('data-testid="mobile-settings-models-row"');
    expect(html).toContain('data-testid="mobile-settings-notifications-row"');
    expect(html).toContain('data-testid="mobile-settings-assistant-row"');
    expect(html).toContain('AgentDock');
    expect(html).not.toContain('Mobile Shell v1');
  });

  it('mobile-shell.css 与移动端组件彻底清除私有 --m-amber / --m-red 色板变量', () => {
    const css = readFileSync(join(mobileDir, 'mobile-shell.css'), 'utf8');
    expect(css).not.toMatch(/--m-(?:amber|red)/);
    for (const file of ['MobileSettingsPage.tsx', 'MobileWorkPage.tsx', 'MobileWorkstreamDetailPage.tsx']) {
      const tsx = readFileSync(join(mobileDir, file), 'utf8');
      expect(tsx, `${file} 不得引用私有 --m-amber/--m-red`).not.toMatch(/--m-(?:amber|red)/);
    }
  });
});
