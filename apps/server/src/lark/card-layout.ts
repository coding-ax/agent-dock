import { tShared, type Locale } from '@agent-dock/agent-dock-shared';
import { webAccessSessionToken } from '../web-access.js';

/**
 * 飞书 Schema 2.0 紧凑卡片统一视觉参数（与主 Trace 回复卡保持一致的克制密度）：
 * - 顶栏：显式收紧为 `6px 10px 6px 10px` 单行标题条（避免未设 padding 时默认撑出 ~75px 巨型色块）
 * - 正文：`padding: '6px 10px 8px 10px'`、`vertical_spacing: '2px'`（去掉 12px 四周大留白与重复 margin 叠加）
 * - 底部：将同步时间戳与会话链接合入单行 `column_set`，减少 1 个独立块与冗余纵向空白
 */
export const LARK_COMPACT_HEADER_PADDING = '6px 10px 6px 10px';
export const LARK_COMPACT_BODY_PADDING = '6px 10px 8px 10px';
export const LARK_COMPACT_BODY_VERTICAL_SPACING = '2px';
export const LARK_COMPACT_FORM_VERTICAL_SPACING = '6px';
export const LARK_COMPACT_INLINE_FORM_VERTICAL_SPACING = '4px';
export const LARK_COMPACT_FOOTER_ELEMENT_ID = 'card_footer';

export interface LarkCompactHeaderTag {
  content: string;
  color?: string;
}

function normalizeHeaderTagColor(color: string | undefined): string {
  if (!color || color === 'grey') return 'neutral';
  return color;
}

export function buildLarkCompactCardHeader(input: {
  template: string;
  title: string;
  subtitle?: string;
  tags?: readonly LarkCompactHeaderTag[];
}): Record<string, unknown> {
  const header: Record<string, unknown> = {
    template: input.template,
    padding: LARK_COMPACT_HEADER_PADDING,
    title: { tag: 'plain_text', content: input.title }
  };
  const subtitle = input.subtitle?.trim();
  if (subtitle) {
    header.subtitle = { tag: 'plain_text', content: subtitle };
  }
  if (input.tags?.length) {
    const validTags = input.tags
      .map(item => ({
        content: item.content.replace(/\s+/g, ' ').trim().slice(0, 24),
        color: normalizeHeaderTagColor(item.color)
      }))
      .filter(item => item.content.length > 0)
      .slice(0, 3);
    if (validTags.length > 0) {
      header.text_tag_list = validTags.map(item => ({
        tag: 'text_tag',
        text: { tag: 'plain_text', content: item.content },
        color: item.color
      }));
    }
  }
  return header;
}

export function buildLarkCompactCardBody(
  elements: Array<Record<string, unknown>>
): Record<string, unknown> {
  return {
    direction: 'vertical',
    vertical_spacing: LARK_COMPACT_BODY_VERTICAL_SPACING,
    padding: LARK_COMPACT_BODY_PADDING,
    elements
  };
}

export function buildLarkWebSessionUrl(sessionId?: string, webBaseUrl?: string): string | undefined {
  const trimmedBase = webBaseUrl?.trim();
  if (!trimmedBase) return undefined;
  const base = trimmedBase.replace(/\/$/, '');
  let url = sessionId ? `${base}/sessions/${sessionId}` : `${base}/sessions`;
  const token = sessionId ? webAccessSessionToken(sessionId) : undefined;
  if (token) url += `?t=${token}`;
  return url;
}

/**
 * 构建紧凑单行卡片页脚：
 * - 同时有状态说明与 Web 会话链接时：使用单个 `column_set` 左右排布（左灰字状态、右灰字链接），与主回复卡底部一致；
 * - 仅有其一时：使用单个 `x-small` `markdown`；
 * - 两者皆无时：返回空数组。
 */
export function buildLarkCompactFooterElements(options: {
  locale: Locale;
  statusText?: string;
  sessionId?: string;
  webBaseUrl?: string;
  margin?: string;
}): Array<Record<string, unknown>> {
  const { locale, statusText, sessionId, webBaseUrl, margin = '4px 0px 0px 0px' } = options;
  const sessionUrl = buildLarkWebSessionUrl(sessionId, webBaseUrl);
  const cleanStatus = statusText?.trim();

  if (cleanStatus && sessionUrl) {
    return [{
      tag: 'column_set',
      element_id: LARK_COMPACT_FOOTER_ELEMENT_ID,
      flex_mode: 'none',
      horizontal_spacing: '8px',
      vertical_align: 'center',
      margin,
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          elements: [{
            tag: 'markdown',
            content: `<font color='grey'>${cleanStatus}</font>`,
            text_size: 'x-small',
            margin: '0px'
          }]
        },
        {
          tag: 'column',
          width: 'auto',
          vertical_align: 'center',
          elements: [{
            tag: 'markdown',
            content: `<font color='grey'>[${tShared(locale, 'lark.card.footer.viewSession')}](${sessionUrl})</font>`,
            text_size: 'x-small',
            margin: '0px'
          }]
        }
      ]
    }];
  }

  if (cleanStatus) {
    return [{
      tag: 'markdown',
      element_id: LARK_COMPACT_FOOTER_ELEMENT_ID,
      content: `<font color='grey'>${cleanStatus}</font>`,
      text_size: 'x-small',
      margin
    }];
  }

  if (sessionUrl) {
    return [{
      tag: 'markdown',
      element_id: LARK_COMPACT_FOOTER_ELEMENT_ID,
      content: `<font color='grey'>[${tShared(locale, 'lark.card.footer.viewSession')}](${sessionUrl})</font>`,
      text_size: 'x-small',
      margin
    }];
  }

  return [];
}
