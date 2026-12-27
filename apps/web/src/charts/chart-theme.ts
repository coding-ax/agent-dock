export interface ResolvedChartPalette {
  colors: string[];
  textPrimary: string;
  textMuted: string;
  gridLine: string;
  axisLine: string;
  tooltipBg: string;
  tooltipBorder: string;
  surfaceBg: string;
  dark: boolean;
}

export interface UsageChartPalette extends ResolvedChartPalette {
  seriesColors: string[];
  otherColor: string;
  unrecordedColor: string;
  unrecordedStripeColor: string;
  success: string;
  warning: string;
  danger: string;
  accent: string;
  accentFg: string;
}

function cssRgbVar(style: CSSStyleDeclaration, varName: string, fallback: string, alpha?: number): string {
  const raw = style.getPropertyValue(varName).trim();
  if (!raw) return fallback;
  if (raw.startsWith('#') || raw.startsWith('rgb') || raw.startsWith('hsl')) return raw;
  return alpha !== undefined ? `rgb(${raw} / ${alpha})` : `rgb(${raw})`;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 读取当前主题下的 GenUI 图表色板（保持既有系列色顺序，不影响对话内图表）。
 */
export function readThemePalette(dark: boolean): ResolvedChartPalette {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      colors: dark
        ? ['rgb(236 236 236)', 'rgb(251 191 36)', 'rgb(122 167 255)', 'rgb(52 211 153)', 'rgb(248 113 113)', 'rgb(155 155 155)']
        : ['rgb(13 13 13)', 'rgb(217 119 6)', 'rgb(37 99 235)', 'rgb(5 150 105)', 'rgb(220 38 38)', 'rgb(107 107 107)'],
      textPrimary: dark ? 'rgb(236 236 236)' : 'rgb(13 13 13)',
      textMuted: dark ? 'rgb(155 155 155)' : 'rgb(107 107 107)',
      gridLine: dark ? 'rgb(51 51 51 / 0.7)' : 'rgb(236 236 236 / 0.9)',
      axisLine: dark ? 'rgb(69 69 69)' : 'rgb(212 212 212)',
      tooltipBg: dark ? 'rgb(47 47 47)' : 'rgb(255 255 255)',
      tooltipBorder: dark ? 'rgb(51 51 51)' : 'rgb(236 236 236)',
      surfaceBg: dark ? 'rgb(42 42 42)' : 'rgb(255 255 255)',
      dark
    };
  }

  const cs = window.getComputedStyle(document.documentElement);
  const accent = cssRgbVar(cs, '--chart-1', cssRgbVar(cs, '--accent', dark ? 'rgb(236 236 236)' : 'rgb(13 13 13)'));
  const info = cssRgbVar(cs, '--chart-2', cs.getPropertyValue('--theme-info').trim() || cssRgbVar(cs, '--link', dark ? 'rgb(122 167 255)' : 'rgb(37 99 235)'));
  const success = cssRgbVar(cs, '--chart-3', cs.getPropertyValue('--theme-success').trim() || (dark ? 'rgb(52 211 153)' : 'rgb(5 150 105)'));
  const warning = cssRgbVar(cs, '--chart-4', cs.getPropertyValue('--theme-warning').trim() || (dark ? 'rgb(251 191 36)' : 'rgb(217 119 6)'));
  const danger = cs.getPropertyValue('--theme-danger').trim() || (dark ? 'rgb(248 113 113)' : 'rgb(220 38 38)');
  const neutralMid = cssRgbVar(cs, '--zinc-500', dark ? 'rgb(155 155 155)' : 'rgb(107 107 107)');

  return {
    colors: [accent, warning, info, success, danger, neutralMid],
    textPrimary: cssRgbVar(cs, '--zinc-900', dark ? 'rgb(236 236 236)' : 'rgb(13 13 13)'),
    textMuted: cssRgbVar(cs, '--zinc-500', dark ? 'rgb(155 155 155)' : 'rgb(107 107 107)'),
    gridLine: cssRgbVar(cs, '--zinc-200', dark ? 'rgb(51 51 51)' : 'rgb(236 236 236)', 0.7),
    axisLine: cssRgbVar(cs, '--zinc-300', dark ? 'rgb(69 69 69)' : 'rgb(212 212 212)'),
    tooltipBg: cssRgbVar(cs, '--elevated', dark ? 'rgb(47 47 47)' : 'rgb(255 255 255)'),
    tooltipBorder: cssRgbVar(cs, '--zinc-200', dark ? 'rgb(51 51 51)' : 'rgb(236 236 236)'),
    surfaceBg: cssRgbVar(cs, '--surface', dark ? 'rgb(42 42 42)' : 'rgb(255 255 255)'),
    dark
  };
}

/**
 * 读取消耗看板 v2 专用色板：严格消费 --chart-1..6 / --chart-other / --chart-unrecorded，
 * 全自动跟随 20 套主题与亮暗模式。
 */
export function readUsageChartPalette(dark: boolean): UsageChartPalette {
  const base = readThemePalette(dark);
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    const seriesColors = dark
      ? ['rgb(236 236 236)', 'rgb(122 167 255)', 'rgb(52 211 153)', 'rgb(251 191 36)', 'rgb(192 132 252)', 'rgb(45 212 191)']
      : ['rgb(13 13 13)', 'rgb(37 99 235)', 'rgb(5 150 105)', 'rgb(217 119 6)', 'rgb(147 51 234)', 'rgb(13 148 136)'];
    return {
      ...base,
      colors: seriesColors,
      seriesColors,
      otherColor: dark ? 'rgb(111 111 111)' : 'rgb(163 163 163)',
      unrecordedColor: dark ? 'rgb(69 69 69)' : 'rgb(212 212 212)',
      unrecordedStripeColor: dark ? 'rgb(111 111 111)' : 'rgb(163 163 163)',
      success: seriesColors[2]!,
      warning: seriesColors[3]!,
      danger: dark ? 'rgb(248 113 113)' : 'rgb(220 38 38)',
      accent: seriesColors[0]!,
      accentFg: dark ? 'rgb(23 23 23)' : 'rgb(255 255 255)'
    };
  }

  const cs = window.getComputedStyle(document.documentElement);
  const c1 = cssRgbVar(cs, '--chart-1', dark ? 'rgb(236 236 236)' : 'rgb(13 13 13)');
  const c2 = cssRgbVar(cs, '--chart-2', dark ? 'rgb(122 167 255)' : 'rgb(37 99 235)');
  const c3 = cssRgbVar(cs, '--chart-3', dark ? 'rgb(52 211 153)' : 'rgb(5 150 105)');
  const c4 = cssRgbVar(cs, '--chart-4', dark ? 'rgb(251 191 36)' : 'rgb(217 119 6)');
  const c5 = cssRgbVar(cs, '--chart-5', dark ? 'rgb(192 132 252)' : 'rgb(147 51 234)');
  const c6 = cssRgbVar(cs, '--chart-6', dark ? 'rgb(45 212 191)' : 'rgb(13 148 136)');
  const seriesColors = [c1, c2, c3, c4, c5, c6];

  return {
    ...base,
    colors: seriesColors,
    seriesColors,
    otherColor: cssRgbVar(cs, '--chart-other', cssRgbVar(cs, '--zinc-400', dark ? 'rgb(111 111 111)' : 'rgb(163 163 163)')),
    unrecordedColor: cssRgbVar(cs, '--chart-unrecorded', cssRgbVar(cs, '--zinc-300', dark ? 'rgb(69 69 69)' : 'rgb(212 212 212)')),
    unrecordedStripeColor: cssRgbVar(cs, '--zinc-400', dark ? 'rgb(111 111 111)' : 'rgb(163 163 163)', 0.65),
    success: c3,
    warning: c4,
    danger: cs.getPropertyValue('--theme-danger').trim() || (dark ? 'rgb(248 113 113)' : 'rgb(220 38 38)'),
    accent: cssRgbVar(cs, '--accent', c1),
    accentFg: cssRgbVar(cs, '--accent-fg', dark ? 'rgb(23 23 23)' : 'rgb(255 255 255)')
  };
}
