import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from '../HoverTooltip';
import { I18nProvider, setLocalePreference } from '../i18n';
import { FieldInfoTip, SettingsGroup, SettingsRow } from './SettingsPrimitives';
import { SETTINGS_CATEGORIES } from './settings-registry';

describe('Settings "Let Layout Speak" cleanup: FieldInfoTip, flat AutoUpdate, untruncated nav', () => {
  it('renders FieldInfoTip as a restrained 14px info button with zero native title and zero rest height bloat', () => {
    setLocalePreference('zh-CN');
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TooltipProvider, null,
          createElement(SettingsGroup, { title: '语言与外观', info: '调整界面语言与主题' },
            createElement(SettingsRow, {
              title: '编辑模式',
              info: '支持纯文本与 Markdown 富文本切换',
              control: createElement('span', null, '控件')
            })
          )
        )
      )
    );
    expect(html).toContain('data-testid="field-info-tip"');
    expect(html).not.toMatch(/data-testid="field-info-tip"[^>]*title="/);
    // At rest, inline mobile popover is closed so zero extra vertical lines are rendered
    expect(html).not.toContain('data-testid="field-info-tip-popover"');
    expect(html).not.toContain('支持纯文本与 Markdown 富文本切换');

    // Empty content renders nothing
    const empty = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(FieldInfoTip, { content: undefined })
      )
    );
    expect(empty).toBe('');
  });

  it('uses concise untruncated AI 助手 label in settings nav and widens desktop rail to 232px', () => {
    const agentsCat = SETTINGS_CATEGORIES.find(c => c.id === 'agents');
    expect(agentsCat?.label).toBe('AI 助手');
    const dialogSrc = readFileSync(new URL('./SettingsCenterDialog.tsx', import.meta.url), 'utf8');
    expect(dialogSrc).toContain('w-[232px]');
    expect(dialogSrc).toContain('<FieldInfoTip');
  });

  it('flattens AutoUpdateSettingsPanel inside outer SettingsCard with zero nested rounded-xl sub-cards', () => {
    const autoUpdateSrc = readFileSync(new URL('../AutoUpdateSettingsPanel.tsx', import.meta.url), 'utf8');
    expect(autoUpdateSrc).toContain('<FieldInfoTip');
    expect(autoUpdateSrc).not.toContain('rounded-xl border border-zinc-200/80 bg-white');
    expect(autoUpdateSrc).not.toContain('rounded-xl border border-zinc-200/75 bg-zinc-50/75');
  });
});
