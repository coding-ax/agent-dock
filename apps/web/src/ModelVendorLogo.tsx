import { memo } from 'react';
import { modelVendorDisplayName, resolveModelVendor, type ModelVendorId } from './model-vendor';

export interface ModelVendorLogoProps {
  modelId?: string;
  modelName?: string;
  /** 仅在 modelId 为空（默认模型）时用于辅助推断厂商 */
  agentHint?: string;
  /** 显式指定厂商时跳过推断 */
  vendor?: ModelVendorId;
  size?: number;
  className?: string;
}

/**
 * 本地零网络依赖、亮暗/20 套主题自适应的模型厂商 SVG Logo：
 * - 全部采用 currentColor 或主题中性对比色，亮色、暗色及 Tokyo Night 等全部内置主题清晰锐利；
 * - 覆盖 14 家主流模型厂商 + 统一克制的默认兜底几何图标。
 */
export const ModelVendorLogo = memo(function ModelVendorLogo({
  modelId,
  modelName,
  agentHint,
  vendor: explicitVendor,
  size = 14,
  className = ''
}: ModelVendorLogoProps) {
  const vendor = explicitVendor ?? resolveModelVendor(modelId, modelName, agentHint);
  const label = modelVendorDisplayName(vendor);
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    'aria-hidden': true as const,
    'data-testid': `model-vendor-logo-${vendor}`,
    'data-vendor': vendor,
    'data-vendor-label': label,
    className: `shrink-0 ${className}`
  };

  switch (vendor) {
    case 'openai':
      // OpenAI 六瓣螺旋结几何标识
      return (
        <svg {...common}>
          <path
            d="M20.36 10.1a4.78 4.78 0 0 0-.41-3.93 4.84 4.84 0 0 0-5.21-2.32A4.78 4.78 0 0 0 11.14 2a4.84 4.84 0 0 0-4.62 3.35 4.78 4.78 0 0 0-3.2 2.31 4.84 4.84 0 0 0 .6 5.68 4.78 4.78 0 0 0 .41 3.93 4.84 4.84 0 0 0 5.21 2.32 4.78 4.78 0 0 0 3.6 1.85 4.84 4.84 0 0 0 4.62-3.35 4.78 4.78 0 0 0 3.2-2.31 4.84 4.84 0 0 0-.6-5.68Z"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
          <path
            d="M9.5 8.6 14.5 5.8M14.5 18.2l-5-2.8M17.2 13.5V8M6.8 16v-5.5M14.5 11.2 9.5 14M9.5 11.2l5 2.8"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'anthropic':
      // Anthropic 斜杠 A 几何标识
      return (
        <svg {...common}>
          <path
            d="M14.6 4.5h2.7L21.5 19.5h-2.7l-4.2-15ZM7.2 4.5h2.9l4.3 15h-2.7l-.9-3.3H6.5l-.9 3.3H2.9l4.3-15Zm.2 9.2h2.8L8.8 8.3l-1.4 5.4Z"
            fill="currentColor"
          />
        </svg>
      );

    case 'google':
      // Google Gemini 四角星标识
      return (
        <svg {...common}>
          <path
            d="M12 2.5C12.7 7.6 16.4 11.3 21.5 12c-5.1.7-8.8 4.4-9.5 9.5-.7-5.1-4.4-8.8-9.5-9.5 5.1-.7 8.8-4.4 9.5-9.5Z"
            fill="currentColor"
          />
        </svg>
      );

    case 'deepseek':
      // DeepSeek 鲸尾弧线标识
      return (
        <svg {...common}>
          <path
            d="M4.2 13.8c1.1 3.7 4.4 6.2 8.4 6.2 4.3 0 7.4-2.8 7.8-6.6.2-1.8-.4-3.6-1.5-4.9-.5 1.3-1.6 2.1-3 2.1-1.9 0-3.3-1.4-3.7-3.4-.3-1.4-.1-2.5.4-3.2-4.6.5-8.9 4.5-8.4 9.8Z"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
          <circle cx="9.6" cy="12.6" r="1.1" fill="currentColor"/>
        </svg>
      );

    case 'qwen':
      // Qwen 六边形对称星结标识
      return (
        <svg {...common}>
          <path
            d="M12 3 19.8 7.5v9L12 21l-7.8-4.5v-9L12 3Z"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
          <path
            d="M12 7.2 16.2 9.6v4.8L12 16.8l-4.2-2.4V9.6L12 7.2Z"
            fill="currentColor"
          />
        </svg>
      );

    case 'meta':
      // Meta 无限环标识
      return (
        <svg {...common}>
          <path
            d="M7.3 16.6c-2.2 0-3.8-1.9-3.8-4.4 0-2.6 1.7-4.8 3.9-4.8 1.9 0 3.3 1.4 4.6 3.7 1.3-2.3 2.7-3.7 4.6-3.7 2.2 0 3.9 2.2 3.9 4.8 0 2.5-1.6 4.4-3.8 4.4-1.8 0-3.1-1.2-4.7-3.8-1.6 2.6-2.9 3.8-4.7 3.8Z"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'xai':
      // xAI 斜切交叉标识
      return (
        <svg {...common}>
          <path
            d="M4.5 19.5 19.5 4.5M6.2 4.5l5.1 6.7M12.7 12.8l5.1 6.7"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'mistral':
      // Mistral 像素阶梯 M 标识
      return (
        <svg {...common}>
          <path
            d="M3.5 5h3.4v3.2h3.4v3.2h3.4V8.2h3.4V5h3.4v14h-3.4v-6.4h-3.4v3.2h-3.4v-3.2H6.9V19H3.5V5Z"
            fill="currentColor"
          />
        </svg>
      );

    case 'zhipu':
      // 智谱 GLM 几何 Z 标识
      return (
        <svg {...common}>
          <path
            d="M5 6.5h14L5 17.5h14"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="17.5" cy="12" r="1.5" fill="currentColor"/>
        </svg>
      );

    case 'moonshot':
      // Moonshot / Kimi 弯月与星点标识
      return (
        <svg {...common}>
          <path
            d="M17.8 14.9A7.2 7.2 0 0 1 9.1 6.2a7.5 7.5 0 1 0 8.7 8.7Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <circle cx="16.5" cy="7.2" r="1.4" fill="currentColor"/>
        </svg>
      );

    case 'minimax':
      // MiniMax 波纹声浪双峰标识
      return (
        <svg {...common}>
          <path
            d="M3.5 16.5v-6c0-1.7 1.4-3 3-3s3 1.3 3 3v6M9.5 16.5v-6c0-1.7 1.4-3 3-3s3 1.3 3 3v6M15.5 16.5v-4.2c0-1.5 1.2-2.8 2.5-2.8s2.5 1.3 2.5 2.8v4.2"
            stroke="currentColor"
            strokeWidth="1.85"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'bytedance':
      // ByteDance 豆包 / Seed 律动四柱标识
      return (
        <svg {...common}>
          <rect x="4" y="10" width="2.8" height="8" rx="1.4" fill="currentColor"/>
          <rect x="8.8" y="6" width="2.8" height="12" rx="1.4" fill="currentColor"/>
          <rect x="13.6" y="8.5" width="2.8" height="9.5" rx="1.4" fill="currentColor"/>
          <rect x="18.4" y="5" width="2.8" height="10" rx="1.4" fill="currentColor"/>
        </svg>
      );

    case 'cohere':
      // Cohere 双胶囊对话标识
      return (
        <svg {...common}>
          <rect x="4" y="5" width="11" height="5.5" rx="2.75" fill="currentColor"/>
          <rect x="9" y="13.5" width="11" height="5.5" rx="2.75" stroke="currentColor" strokeWidth="1.8"/>
          <circle cx="6.2" cy="16.2" r="2.2" fill="currentColor"/>
        </svg>
      );

    case 'perplexity':
      // Perplexity 折射菱镜标识
      return (
        <svg {...common}>
          <path
            d="M12 3v18M5.5 6.5 12 12l6.5-5.5M5.5 17.5 12 12l6.5 5.5M6 6.5v11M18 6.5v11"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    default:
      // 克制美观的默认兜底几何芯片星标
      return (
        <svg {...common}>
          <rect x="4.5" y="4.5" width="15" height="15" rx="4" stroke="currentColor" strokeWidth="1.7"/>
          <path
            d="M12 8.2c.4 2.1 1.7 3.4 3.8 3.8-2.1.4-3.4 1.7-3.8 3.8-.4-2.1-1.7-3.4-3.8-3.8 2.1-.4 3.4-1.7 3.8-3.8Z"
            fill="currentColor"
          />
        </svg>
      );
  }
});
