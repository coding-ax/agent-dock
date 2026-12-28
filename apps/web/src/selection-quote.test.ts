import { describe, expect, it } from 'vitest';
import {
  composeQuotedMessage,
  computeSelectionPopoverPosition,
  formatQuoteBlock,
  normalizeQuotedText,
  resolveAssistantSelection,
  resolveTimelineSelection
} from './selection-quote';

describe('selection quote formatting', () => {
  it('normalizes line endings, trims surrounding whitespace, and collapses excessive blank lines', () => {
    expect(normalizeQuotedText('  第一行\r\n\r\n\r\n第二行  \n')).toBe('第一行\n\n第二行');
    expect(normalizeQuotedText('   \n\t  ')).toBe('');
  });

  it('formats single-line and multi-paragraph quotes as a contiguous markdown blockquote', () => {
    expect(formatQuoteBlock('关键结论如下')).toBe('> 关键结论如下');
    expect(formatQuoteBlock('第一段\n\n第二段')).toBe('> 第一段\n>\n> 第二段');
    expect(formatQuoteBlock('   ')).toBe('');
  });

  it('composes quoted text before the user reply', () => {
    expect(composeQuotedMessage('需要排查缓存失效', '帮我展开讲讲这一步'))
      .toBe('> 需要排查缓存失效\n\n帮我展开讲讲这一步');
    expect(composeQuotedMessage(undefined, '普通消息')).toBe('普通消息');
    expect(composeQuotedMessage('仅引用', '   ')).toBe('> 仅引用');
  });
});

describe('selection popover positioning', () => {
  const viewport = { width: 1200, height: 800 };
  const popoverSize = { width: 96, height: 34 };

  it('places the popover centered above the selection when space permits', () => {
    const pos = computeSelectionPopoverPosition({
      selectionRect: { top: 240, bottom: 262, left: 400, right: 520, width: 120, height: 22 },
      popoverSize,
      viewport,
      bounds: { top: 52, bottom: 720, left: 0, right: 1200 }
    });
    expect(pos).toEqual({ left: 412, top: 198, placement: 'top' });
  });

  it('flips below the selection when above space is insufficient relative to container top bounds', () => {
    const pos = computeSelectionPopoverPosition({
      selectionRect: { top: 64, bottom: 86, left: 400, right: 520, width: 120, height: 22 },
      popoverSize,
      viewport,
      bounds: { top: 52, bottom: 720, left: 0, right: 1200 }
    });
    expect(pos).toEqual({ left: 412, top: 94, placement: 'bottom' });
  });

  it('clamps horizontally inside the viewport on narrow or edge selections', () => {
    const leftEdge = computeSelectionPopoverPosition({
      selectionRect: { top: 200, bottom: 220, left: 4, right: 34, width: 30, height: 20 },
      popoverSize,
      viewport: { width: 375, height: 667 }
    });
    expect(leftEdge.left).toBe(12);

    const rightEdge = computeSelectionPopoverPosition({
      selectionRect: { top: 200, bottom: 220, left: 340, right: 372, width: 32, height: 20 },
      popoverSize,
      viewport: { width: 375, height: 667 }
    });
    expect(rightEdge.left).toBe(375 - 96 - 12);
  });
});

describe('resolveAssistantSelection', () => {
  function makeMockNode({ insideContainer, insideAssistant }: { insideContainer: boolean; insideAssistant: boolean }) {
    const assistantEl = insideAssistant ? ({ __assistant: true } as unknown as Element) : null;
    const parentEl = {
      closest: (selector: string) => (selector === '[data-assistant-output]' ? assistantEl : null)
    } as unknown as Element;
    const textNode = {
      nodeType: 3,
      parentElement: parentEl
    } as unknown as Node;
    const container = {
      contains: (node: Node | null) => {
        if (!insideContainer) return false;
        return node === parentEl || node === assistantEl;
      },
      getBoundingClientRect: () => ({ top: 52, bottom: 700, left: 0, right: 900, width: 900, height: 648 })
    } as unknown as HTMLElement;
    return { textNode, container };
  }

  function makeSelection(text: string, node: Node, rect = { top: 200, bottom: 220, left: 100, right: 260, width: 160, height: 20 }, collapsed = false) {
    return {
      isCollapsed: collapsed,
      rangeCount: 1,
      toString: () => text,
      getRangeAt: () => ({
        startContainer: node,
        endContainer: node,
        getBoundingClientRect: () => rect
      })
    } as unknown as Selection;
  }

  it('returns target when selection is inside assistant output within container', () => {
    const { textNode, container } = makeMockNode({ insideContainer: true, insideAssistant: true });
    const result = resolveAssistantSelection(makeSelection('  Agent 回答片段  ', textNode), container);
    expect(result).toEqual({
      text: 'Agent 回答片段',
      rect: { top: 200, bottom: 220, left: 100, right: 260, width: 160, height: 20 }
    });
  });

  it('returns null when selection is outside assistant output (e.g. user bubble)', () => {
    const { textNode, container } = makeMockNode({ insideContainer: true, insideAssistant: false });
    expect(resolveAssistantSelection(makeSelection('用户自己的消息', textNode), container)).toBeNull();
  });

  it('returns null when selection is collapsed, blank, outside container, or scrolled out of view', () => {
    const { textNode, container } = makeMockNode({ insideContainer: true, insideAssistant: true });
    expect(resolveAssistantSelection(makeSelection('text', textNode, undefined, true), container)).toBeNull();
    expect(resolveAssistantSelection(makeSelection('   \n  ', textNode), container)).toBeNull();
    expect(resolveAssistantSelection(makeSelection('scrolled out', textNode, { top: -40, bottom: 10, left: 100, right: 200, width: 100, height: 50 }), container)).toBeNull();

    const outside = makeMockNode({ insideContainer: false, insideAssistant: true });
    expect(resolveAssistantSelection(makeSelection('other pane', outside.textNode), outside.container)).toBeNull();
  });
});

describe('resolveTimelineSelection (ThinkingStep + assistant + user)', () => {
  function makeRegionMock(options: {
    region: 'assistant' | 'thinking' | 'user' | 'none' | 'input';
    insideContainer?: boolean;
    thinkingScrollRect?: { top: number; bottom: number; left: number; right: number; width: number; height: number };
    containerRect?: { top: number; bottom: number; left: number; right: number; width: number; height: number };
  }) {
    const insideContainer = options.insideContainer ?? true;
    const assistantEl = options.region === 'assistant' ? ({ __kind: 'assistant' } as unknown as Element) : null;
    const thinkingEl = options.region === 'thinking' ? ({ __kind: 'thinking' } as unknown as Element) : null;
    const thinkingScrollEl = options.region === 'thinking' && options.thinkingScrollRect
      ? ({
          __kind: 'thinking-scroll',
          getBoundingClientRect: () => options.thinkingScrollRect!
        } as unknown as Element)
      : null;
    const userEl = options.region === 'user' ? ({ __kind: 'user' } as unknown as Element) : null;
    const inputEl = options.region === 'input' ? ({ __kind: 'input' } as unknown as Element) : null;

    const parentEl = {
      closest: (selector: string) => {
        if (selector.includes('input') && inputEl) return inputEl;
        if (selector === '[data-assistant-output]') return assistantEl;
        if (selector === '[data-thinking-output]') return thinkingEl;
        if (selector === '[data-thinking-scroll]') return thinkingScrollEl;
        if (selector === '.ui-user-bubble') return userEl;
        return null;
      }
    } as unknown as Element;
    const textNode = { nodeType: 3, parentElement: parentEl } as unknown as Node;
    const validNodes = new Set<unknown>([parentEl, assistantEl, thinkingEl, thinkingScrollEl, userEl, inputEl].filter(Boolean));
    const container = {
      contains: (node: Node | null) => insideContainer && Boolean(node && validNodes.has(node)),
      getBoundingClientRect: () => options.containerRect ?? { top: 52, bottom: 700, left: 0, right: 900, width: 900, height: 648 }
    } as unknown as HTMLElement;
    return { textNode, container };
  }

  function makeSelection(text: string, node: Node, rect = { top: 200, bottom: 224, left: 120, right: 340, width: 220, height: 24 }, collapsed = false) {
    return {
      isCollapsed: collapsed,
      rangeCount: 1,
      toString: () => text,
      getRangeAt: () => ({
        startContainer: node,
        endContainer: node,
        getBoundingClientRect: () => rect
      })
    } as unknown as Selection;
  }

  it('resolves ThinkingStep selections and clips anchor rect to the inner max-h-80 scrollport', () => {
    const { textNode, container } = makeRegionMock({
      region: 'thinking',
      thinkingScrollRect: { top: 180, bottom: 420, left: 80, right: 760, width: 680, height: 240 }
    });
    const result = resolveTimelineSelection(
      makeSelection('  Let me inspect ThinkingStep first.  ', textNode, {
        top: 140,
        bottom: 240,
        left: 110,
        right: 460,
        width: 350,
        height: 100
      }),
      container
    );
    expect(result).toEqual({
      text: 'Let me inspect ThinkingStep first.',
      rect: { top: 180, bottom: 240, left: 110, right: 460, width: 350, height: 60 },
      sourceKind: 'thinking',
      canQuote: false,
      canExportImage: false,
      canTranslate: true
    });
  });

  it('returns null when ThinkingStep selection is completely scrolled out of its inner scrollport', () => {
    const { textNode, container } = makeRegionMock({
      region: 'thinking',
      thinkingScrollRect: { top: 240, bottom: 420, left: 80, right: 760, width: 680, height: 180 }
    });
    expect(
      resolveTimelineSelection(
        makeSelection('Scrolled above thinking box', textNode, {
          top: 120,
          bottom: 200,
          left: 110,
          right: 360,
          width: 250,
          height: 80
        }),
        container
      )
    ).toBeNull();
  });

  it('enables quote, translate, and image export for assistant output and translate-only for user bubbles', () => {
    const assistant = makeRegionMock({ region: 'assistant' });
    expect(resolveTimelineSelection(makeSelection('Assistant response', assistant.textNode), assistant.container)).toMatchObject({
      text: 'Assistant response',
      sourceKind: 'assistant',
      canQuote: true,
      canExportImage: true,
      canTranslate: true
    });

    const user = makeRegionMock({ region: 'user' });
    expect(resolveTimelineSelection(makeSelection('User message text', user.textNode), user.container)).toMatchObject({
      text: 'User message text',
      sourceKind: 'user',
      canQuote: false,
      canExportImage: false,
      canTranslate: true
    });
  });

  it('ignores selections inside inputs or unrelated timeline chrome', () => {
    const input = makeRegionMock({ region: 'input' });
    expect(resolveTimelineSelection(makeSelection('typed input', input.textNode), input.container)).toBeNull();

    const none = makeRegionMock({ region: 'none' });
    expect(resolveTimelineSelection(makeSelection('12:00 PM', none.textNode), none.container)).toBeNull();
  });
});
