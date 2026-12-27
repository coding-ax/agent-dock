import colors from 'tailwindcss/colors';

const v = name => `rgb(var(--${name}) / <alpha-value>)`;
const scale = (name, shades) => Object.fromEntries(shades.map(shade => [shade, v(`${name}-${shade}`)]));
const tinted = name => ({ ...colors[name], ...scale(name, [50, 100, 200]) });

/**
 * 颜色全部走 CSS 变量（见 index.css 的 :root 与 [data-theme="dark"]）。
 * 业务代码里到处是 zinc-* / white / red-50 这类 class，把这些色阶重映射成变量，
 * 暗色模式和配色调整就只改一处，不用逐个替换 class。
 */
/** @type {import('tailwindcss').Config} */
export default {
  darkMode: ['selector', '[data-theme="dark"]'],
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        white: v('surface'),
        zinc: scale('zinc', [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950]),
        red: tinted('red'), amber: tinted('amber'), orange: tinted('orange'), emerald: tinted('emerald'), blue: tinted('blue'), sky: tinted('sky'),
        accent: v('accent'), 'accent-soft': v('accent-soft'), 'accent-fg': v('accent-fg'), canvas: v('bg'), rail: v('rail'), elevated: v('elevated'), link: v('link'), ink: v('ink'), scrim: v('scrim'),
        success: v('success'), warning: v('warning'), danger: v('danger'), info: v('info'), 'on-danger': v('on-danger')
      },
      boxShadow: {
        1: 'var(--shadow-1)',
        2: 'var(--shadow-2)',
        3: 'var(--shadow-3)'
      },
      fontSize: {
        micro: ['11px', { lineHeight: '16px', fontWeight: '500' }],
        caption: ['12px', { lineHeight: '18px' }],
        body: ['13px', { lineHeight: '20px' }],
        title: ['15px', { lineHeight: '22px', fontWeight: '600' }],
        heading: ['18px', { lineHeight: '26px', fontWeight: '600', letterSpacing: '-0.01em' }],
        display: ['24px', { lineHeight: '32px', fontWeight: '600', letterSpacing: '-0.015em' }]
      },
      fontFamily: { sans: ['"Fira Code"', '-apple-system', 'BlinkMacSystemFont', '"PingFang SC"', '"Segoe UI"', '"Helvetica Neue"', '"Microsoft YaHei"', 'sans-serif'], mono: ['"Fira Code"', 'SFMono-Regular', 'ui-monospace', 'Menlo', 'monospace'] }
    }
  },
  plugins: []
};
