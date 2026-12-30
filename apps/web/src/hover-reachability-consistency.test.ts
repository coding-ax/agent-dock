import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOVER_CLOSE_GRACE_MS } from './hover-bridge';
import { SUBMENU_CLOSE_DELAY_MS, SUBMENU_OVERLAP_X } from './context-menu/placement';

/**
 * 悬浮交互按钮防死区一致性守卫。
 *
 * 防止再次出现「鼠标离开触发区移向悬浮按钮时因像素间隙、0ms 瞬关或 Portal 事件断链导致点不到」的 badcase。
 */
const sourceDir = dirname(fileURLToPath(import.meta.url));

function collectTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsxFiles(full));
    } else if (entry.name.endsWith('.tsx') && !entry.name.includes('.test.')) {
      results.push(full);
    }
  }
  return results;
}

describe('悬浮交互按钮防死区一致性守卫', () => {
  it('公共关闭宽限与子菜单关闭延迟均处于合理防抖区间（>= 150ms）且有横向重叠', () => {
    expect(HOVER_CLOSE_GRACE_MS).toBeGreaterThanOrEqual(150);
    expect(HOVER_CLOSE_GRACE_MS).toBeLessThanOrEqual(300);
    expect(SUBMENU_CLOSE_DELAY_MS).toBeGreaterThanOrEqual(150);
    expect(SUBMENU_OVERLAP_X).toBeGreaterThan(0);
  });

  it('BlockQuoteHover 使用连续透明桥接层、hover-bridge 宽限锁与成对 enter/leave/focus 处理', () => {
    const src = readFileSync(join(sourceDir, 'BlockQuoteHover.tsx'), 'utf8');
    expect(src).toContain('computeHoverBridgeRect');
    expect(src).toContain('isPointInHoverCorridor');
    expect(src).toContain('createHoverGraceController');
    expect(src).toContain('data-block-quote-bridge');
    expect(src).toContain('onPointerEnter=');
    expect(src).toContain('onPointerLeave=');
    expect(src).toContain('onFocusCapture=');
    expect(src).toContain('onBlurCapture=');
  });

  it('TurnNavRail 预览浮层具备零间隙桥接带与标准宽限延迟', () => {
    const src = readFileSync(join(sourceDir, 'TurnNavRail.tsx'), 'utf8');
    expect(src).toContain('data-turn-nav-bridge');
    expect(src).toContain('HOVER_CLOSE_GRACE_MS');
    expect(src).toContain('onMouseEnter={handleRailMouseEnter}');
    expect(src).toContain('onMouseLeave={scheduleHoverDismiss}');
  });

  it('InlineAnnotationLayer 序号角标预览卡使用 hover-bridge 零死区桥接、标准宽限与成对 enter/leave/focus 处理', () => {
    const src = readFileSync(join(sourceDir, 'InlineAnnotationLayer.tsx'), 'utf8');
    expect(src).toContain('computeHoverBridgeRect');
    expect(src).toContain('isPointInHoverCorridor');
    expect(src).toContain('createHoverGraceController');
    expect(src).toContain('HOVER_CLOSE_GRACE_MS');
    expect(src).toContain('data-annotation-preview-bridge');
    expect(src).toContain('onPointerEnter=');
    expect(src).toContain('onPointerLeave=');
    expect(src).toContain('onFocusCapture=');
    expect(src).toContain('onBlurCapture=');
  });

  it('轮次底栏与用户消息时间槽在桌面端悬停模式下具备连续零死区命中桥接（防 #217）', () => {
    const css = readFileSync(join(sourceDir, 'index.css'), 'utf8');
    const sendTimeHint = readFileSync(join(sourceDir, 'SendTimeHint.tsx'), 'utf8');

    // 提取所有 @media (hover: hover) and (pointer: fine) { ... } 块内容
    const fineMediaBlocks: string[] = [];
    const marker = '@media (hover: hover) and (pointer: fine)';
    let cursor = 0;
    while (true) {
      const idx = css.indexOf(marker, cursor);
      if (idx === -1) break;
      const openBrace = css.indexOf('{', idx);
      let depth = 0;
      let end = openBrace;
      for (let i = openBrace; i < css.length; i += 1) {
        if (css[i] === '{') depth += 1;
        else if (css[i] === '}') {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      fineMediaBlocks.push(css.slice(openBrace + 1, end));
      cursor = end + 1;
    }
    const fineCss = fineMediaBlocks.join('\n');

    // 1. .ui-send-time-row::after 透明桥接层无缝覆盖 -bottom-7（1.75rem = 28px）且不上侵正文底行
    const bridgeMatch = /\.ui-send-time-row::after\s*\{([^}]*)\}/.exec(fineCss);
    expect(bridgeMatch, '缺少 .ui-send-time-row::after 悬停桥接层').toBeTruthy();
    const bridgeBody = bridgeMatch![1]!;
    expect(bridgeBody).toMatch(/content:\s*['"]{2}/);
    expect(bridgeBody).toMatch(/position:\s*absolute/);
    expect(bridgeBody).toMatch(/left:\s*0/);
    expect(bridgeBody).toMatch(/right:\s*0/);
    expect(bridgeBody).toMatch(/top:\s*100%/);
    expect(bridgeBody).toMatch(/pointer-events:\s*auto/);
    const heightRem = /height:\s*([\d.]+)rem/.exec(bridgeBody);
    expect(heightRem, '桥接层 height 必须覆盖 -bottom-7 (1.75rem)').toBeTruthy();
    const h = Number(heightRem![1]);
    expect(h).toBeGreaterThanOrEqual(1.75);
    expect(h).toBeLessThanOrEqual(2.25);

    // 历史轮次容器不得启用会裁切悬停桥接层的 paint containment（若未来重新开启 paint 裁切则必须配足 overflow-clip-margin）
    const virtualTurnMatch = /\.ui-timeline-turn-virtual\s*\{([^}]*)\}/.exec(css);
    expect(virtualTurnMatch).toBeTruthy();
    const virtualTurnBody = virtualTurnMatch![1]!;
    const hasPaintClip = /content-visibility:\s*auto/.test(virtualTurnBody)
      || /contain:\s*[^;]*\b(?:paint|strict|content)\b/.test(virtualTurnBody);
    if (hasPaintClip) {
      const clipMarginMatch = /overflow-clip-margin:\s*([\d.]+)px/.exec(virtualTurnBody);
      expect(clipMarginMatch).toBeTruthy();
      expect(Number(clipMarginMatch![1])).toBeGreaterThanOrEqual(h * 16);
    }

    // 底栏容器保持 z-10，确保朗读按钮 / 时间角标 / 执行元信息处于桥接层之上正常响应点击
    expect(sendTimeHint).toMatch(/className=\{`pointer-events-none absolute -bottom-7 [^`]*z-10/);
    expect(sendTimeHint).toMatch(/className=\{`ui-turn-execution-meta absolute -bottom-7 [^`]*z-10/);

    // 2. 用户消息时间槽将外边距 mt-1 转为 padding-top，消除气泡到时间角标的 4px 悬停死区
    const userSlotMatch = /\.ui-user-send-time-slot\s*\{([^}]*)\}/.exec(fineCss);
    expect(userSlotMatch).toBeTruthy();
    const userSlotBody = userSlotMatch![1]!;
    expect(userSlotBody).toMatch(/top:\s*100%/);
    expect(userSlotBody).toMatch(/margin-top:\s*0/);
    expect(userSlotBody).toMatch(/padding-top:\s*0\.25rem/);
  });

  it('全仓所有使用 createPortal 且绑定离开事件（onPointerLeave/onMouseLeave）的浮层必须成对绑定进入保活事件', () => {
    const offenders: string[] = [];
    for (const file of collectTsxFiles(sourceDir)) {
      const content = readFileSync(file, 'utf8');
      if (!content.includes('createPortal')) continue;
      const hasPointerLeave = /\bonPointerLeave\s*=/.test(content);
      const hasPointerEnter = /\bonPointerEnter\s*=/.test(content);
      if (hasPointerLeave && !hasPointerEnter) {
        offenders.push(`${relative(sourceDir, file)}: 绑定了 onPointerLeave 但缺少成对的 onPointerEnter 保活处理`);
      }
      const hasMouseLeave = /\bonMouseLeave\s*=/.test(content);
      const hasMouseEnter = /\bonMouseEnter\s*=/.test(content);
      if (hasMouseLeave && !hasMouseEnter) {
        offenders.push(`${relative(sourceDir, file)}: 绑定了 onMouseLeave 但缺少成对的 onMouseEnter 保活处理`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
