import { memo, useId } from 'react';
import {
  modelBrandDisplayName,
  modelVendorDisplayName,
  resolveModelBrand,
  resolveModelVendor,
  type ModelBrandId,
  type ModelVendorId
} from './model-vendor';

export interface ModelVendorLogoProps {
  modelId?: string;
  modelName?: string;
  /** 仅在 modelId 为空或为 default/auto 时用于辅助推断模型品牌 */
  agentHint?: string;
  /** 显式指定厂商时跳过推断 */
  vendor?: ModelVendorId;
  /** 显式指定具体模型品牌时优先渲染（如区分 gemini 与 gemma） */
  brand?: ModelBrandId;
  size?: number;
  className?: string;
}

const EXPLICIT_VENDOR_TO_BRAND: Record<ModelVendorId, ModelBrandId> = {
  anthropic: 'claude',
  openai: 'openai',
  google: 'gemini',
  deepseek: 'deepseek',
  qwen: 'qwen',
  meta: 'llama',
  xai: 'grok',
  mistral: 'mistral',
  zhipu: 'glm',
  moonshot: 'kimi',
  minimax: 'minimax',
  bytedance: 'doubao',
  cohere: 'cohere',
  perplexity: 'perplexity',
  default: 'default'
};

/**
 * 本地零网络依赖、面向具体模型的全彩品牌 SVG Logo：
 * - 以具体模型标志性品牌色与造型呈现（Claude 珊瑚星芒、Gemini 蓝紫粉四芒星、Gemma 蓝青棱晶、
 *   OpenAI 翡翠螺旋结、DeepSeek 钴蓝鲸尾、Mistral 彩虹像素 M、Qwen 紫靛星结等），亮/暗/Tokyo Night 均通透清晰；
 * - 使用 React `useId()` 隔离渐变 ID，杜绝同屏多模型项渲染时 SVG gradient ID 冲突。
 */
export const ModelVendorLogo = memo(function ModelVendorLogo({
  modelId,
  modelName,
  agentHint,
  vendor: explicitVendor,
  brand: explicitBrand,
  size = 14,
  className = ''
}: ModelVendorLogoProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const vendor = explicitVendor ?? resolveModelVendor(modelId, modelName, agentHint);
  const brand: ModelBrandId = explicitBrand
    ?? (explicitVendor ? EXPLICIT_VENDOR_TO_BRAND[explicitVendor] : resolveModelBrand(modelId, modelName, agentHint));
  const vendorLabel = modelVendorDisplayName(vendor);
  const brandLabel = modelBrandDisplayName(brand);
  const gid = (suffix: string) => `mv-${uid}-${suffix}`;

  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    'aria-hidden': true as const,
    'data-testid': `model-vendor-logo-${vendor}`,
    'data-vendor': vendor,
    'data-brand': brand,
    'data-vendor-label': vendorLabel,
    'data-brand-label': brandLabel,
    'data-color-mode': 'brand' as const,
    className: `shrink-0 ${className}`
  };

  switch (brand) {
    case 'claude':
      // Claude 标志性珊瑚橙 12 芒太阳放射星标
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('claude')} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#E88B68"/>
              <stop offset="100%" stopColor="#D97757"/>
            </linearGradient>
          </defs>
          <path
            d="M12 2.2v6.1M12 15.7v6.1M2.2 12h6.1M15.7 12h6.1M5.1 5.1l4.3 4.3M14.6 14.6l4.3 4.3M18.9 5.1l-4.3 4.3M9.4 14.6l-4.3 4.3M7.2 3.4l2.9 5.2M13.9 15.4l2.9 5.2M20.6 7.2l-5.2 2.9M8.6 13.9l-5.2 2.9"
            stroke={`url(#${gid('claude')})`}
            strokeWidth="2.15"
            strokeLinecap="round"
          />
          <circle cx="12" cy="12" r="2.1" fill={`url(#${gid('claude')})`}/>
        </svg>
      );

    case 'gemini':
      // Gemini 经典蓝→紫→粉三色渐变四芒星
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('gemini')} x1="2.5" y1="2.5" x2="21.5" y2="21.5" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#4285F4"/>
              <stop offset="52%" stopColor="#9B72CB"/>
              <stop offset="100%" stopColor="#D96570"/>
            </linearGradient>
          </defs>
          <path
            d="M12 2C12.8 7.5 16.5 11.2 22 12c-5.5.8-9.2 4.5-10 10-.8-5.5-4.5-9.2-10-10 5.5-.8 9.2-4.5 10-10Z"
            fill={`url(#${gid('gemini')})`}
          />
        </svg>
      );

    case 'gemma':
      // Google Gemma 蓝青菱晶双星
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('gemma')} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#38BDF8"/>
              <stop offset="100%" stopColor="#2563EB"/>
            </linearGradient>
          </defs>
          <path
            d="M12 2.5 19.5 12 12 21.5 4.5 12 12 2.5Z"
            fill={`url(#${gid('gemma')})`}
            fillOpacity="0.18"
            stroke={`url(#${gid('gemma')})`}
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <path
            d="M12 6.8 15.6 12 12 17.2 8.4 12 12 6.8Z"
            fill={`url(#${gid('gemma')})`}
          />
        </svg>
      );

    case 'openai':
      // OpenAI / GPT / Codex 标志翡翠青绿六瓣螺旋结
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('openai')} x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#19C37D"/>
              <stop offset="100%" stopColor="#10A37F"/>
            </linearGradient>
          </defs>
          <path
            d="M20.36 10.1a4.78 4.78 0 0 0-.41-3.93 4.84 4.84 0 0 0-5.21-2.32A4.78 4.78 0 0 0 11.14 2a4.84 4.84 0 0 0-4.62 3.35 4.78 4.78 0 0 0-3.2 2.31 4.84 4.84 0 0 0 .6 5.68 4.78 4.78 0 0 0 .41 3.93 4.84 4.84 0 0 0 5.21 2.32 4.78 4.78 0 0 0 3.6 1.85 4.84 4.84 0 0 0 4.62-3.35 4.78 4.78 0 0 0 3.2-2.31 4.84 4.84 0 0 0-.6-5.68Z"
            stroke={`url(#${gid('openai')})`}
            strokeWidth="1.85"
            strokeLinejoin="round"
          />
          <path
            d="M9.5 8.6 14.5 5.8M14.5 18.2l-5-2.8M17.2 13.5V8M6.8 16v-5.5M14.5 11.2 9.5 14M9.5 11.2l5 2.8"
            stroke={`url(#${gid('openai')})`}
            strokeWidth="1.55"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'deepseek':
      // DeepSeek 钴蓝鲸尾弧线标识
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('deepseek')} x1="4" y1="4" x2="21" y2="20" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#38BDF8"/>
              <stop offset="55%" stopColor="#4D6BFE"/>
              <stop offset="100%" stopColor="#3B5BDB"/>
            </linearGradient>
          </defs>
          <path
            d="M4.2 13.8c1.1 3.7 4.4 6.2 8.4 6.2 4.3 0 7.4-2.8 7.8-6.6.2-1.8-.4-3.6-1.5-4.9-.5 1.3-1.6 2.1-3 2.1-1.9 0-3.3-1.4-3.7-3.4-.3-1.4-.1-2.5.4-3.2-4.6.5-8.9 4.5-8.4 9.8Z"
            fill={`url(#${gid('deepseek')})`}
            fillOpacity="0.16"
            stroke={`url(#${gid('deepseek')})`}
            strokeWidth="1.85"
            strokeLinejoin="round"
          />
          <circle cx="9.6" cy="12.6" r="1.25" fill="#4D6BFE"/>
        </svg>
      );

    case 'qwen':
      // 通义千问 Qwen 紫靛渐变六角星结
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('qwen')} x1="4" y1="3" x2="20" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#8B5CF6"/>
              <stop offset="100%" stopColor="#615CED"/>
            </linearGradient>
          </defs>
          <path
            d="M12 2.8 19.8 7.4v9.2L12 21.2l-7.8-4.6V7.4L12 2.8Z"
            fill={`url(#${gid('qwen')})`}
            fillOpacity="0.15"
            stroke={`url(#${gid('qwen')})`}
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <path
            d="M12 7 16.4 9.5v5L12 17l-4.4-2.5v-5L12 7Z"
            fill={`url(#${gid('qwen')})`}
          />
        </svg>
      );

    case 'llama':
      // Meta Llama 活力蓝无限环
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('llama')} x1="3" y1="8" x2="21" y2="16" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#0668E1"/>
              <stop offset="100%" stopColor="#38BDF8"/>
            </linearGradient>
          </defs>
          <path
            d="M7.3 16.6c-2.2 0-3.8-1.9-3.8-4.4 0-2.6 1.7-4.8 3.9-4.8 1.9 0 3.3 1.4 4.6 3.7 1.3-2.3 2.7-3.7 4.6-3.7 2.2 0 3.9 2.2 3.9 4.8 0 2.5-1.6 4.4-3.8 4.4-1.8 0-3.1-1.2-4.7-3.8-1.6 2.6-2.9 3.8-4.7 3.8Z"
            stroke={`url(#${gid('llama')})`}
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case 'grok':
      // xAI Grok 高对比轨道环与极光青光刃
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="7.5" stroke="currentColor" strokeWidth="1.9" strokeOpacity="0.88"/>
          <path
            d="M4.5 19.5 19.5 4.5"
            stroke="#38BDF8"
            strokeWidth="2.3"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'mistral':
      // Mistral 经典红橙金四层彩虹像素 M
      return (
        <svg {...common}>
          <rect x="3.5" y="4.5" width="3.4" height="3.2" fill="#FACC15"/>
          <rect x="17.1" y="4.5" width="3.4" height="3.2" fill="#FACC15"/>
          <rect x="3.5" y="7.7" width="6.8" height="3.2" fill="#FB923C"/>
          <rect x="13.7" y="7.7" width="6.8" height="3.2" fill="#FB923C"/>
          <rect x="3.5" y="10.9" width="17" height="3.2" fill="#F97316"/>
          <rect x="3.5" y="14.1" width="3.4" height="5" fill="#EF4444"/>
          <rect x="10.3" y="14.1" width="3.4" height="3.2" fill="#EF4444"/>
          <rect x="17.1" y="14.1" width="3.4" height="5" fill="#EF4444"/>
        </svg>
      );

    case 'glm':
      // 智谱 GLM 电光蓝紫 Z 标 + 青星点
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('glm')} x1="4" y1="5" x2="20" y2="19" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#3B82F6"/>
              <stop offset="100%" stopColor="#6366F1"/>
            </linearGradient>
          </defs>
          <path
            d="M5 6.5h14L5 17.5h14"
            stroke={`url(#${gid('glm')})`}
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="17.8" cy="12" r="1.7" fill="#22D3EE"/>
        </svg>
      );

    case 'kimi':
      // Moonshot Kimi 天青弯月 + 琥珀金星点
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('kimi')} x1="4" y1="5" x2="19" y2="20" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#38BDF8"/>
              <stop offset="100%" stopColor="#0284C7"/>
            </linearGradient>
          </defs>
          <path
            d="M17.8 14.9A7.2 7.2 0 0 1 9.1 6.2a7.5 7.5 0 1 0 8.7 8.7Z"
            fill={`url(#${gid('kimi')})`}
            fillOpacity="0.22"
            stroke={`url(#${gid('kimi')})`}
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <circle cx="16.8" cy="7.2" r="1.75" fill="#FBBF24"/>
        </svg>
      );

    case 'minimax':
      // MiniMax 珊瑚粉橙声浪三峰
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('minimax')} x1="3" y1="7" x2="21" y2="17" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F43F5E"/>
              <stop offset="100%" stopColor="#FB923C"/>
            </linearGradient>
          </defs>
          <path
            d="M3.5 16.5v-6c0-1.7 1.4-3 3-3s3 1.3 3 3v6M9.5 16.5v-6c0-1.7 1.4-3 3-3s3 1.3 3 3v6M15.5 16.5v-4.2c0-1.5 1.2-2.8 2.5-2.8s2.5 1.3 2.5 2.8v4.2"
            stroke={`url(#${gid('minimax')})`}
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      );

    case 'doubao':
      // 字节豆包 / Seed 蓝青绿四柱律动
      return (
        <svg {...common}>
          <rect x="4" y="10" width="2.8" height="8" rx="1.4" fill="#3B82F6"/>
          <rect x="8.8" y="6" width="2.8" height="12" rx="1.4" fill="#0EA5E9"/>
          <rect x="13.6" y="8.5" width="2.8" height="9.5" rx="1.4" fill="#06B6D4"/>
          <rect x="18.4" y="5" width="2.8" height="10" rx="1.4" fill="#10B981"/>
        </svg>
      );

    case 'cohere':
      // Cohere 翡翠绿 + 柔紫 + 珊瑚双胶囊
      return (
        <svg {...common}>
          <rect x="4" y="5" width="11" height="5.5" rx="2.75" fill="#10B981"/>
          <rect x="9" y="13.5" width="11" height="5.5" rx="2.75" fill="#A855F7" fillOpacity="0.22" stroke="#A855F7" strokeWidth="1.8"/>
          <circle cx="6.2" cy="16.2" r="2.2" fill="#F472B6"/>
        </svg>
      );

    case 'perplexity':
      // Perplexity 湖青折射菱镜星
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('pplx')} x1="5" y1="3" x2="19" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#22D3EE"/>
              <stop offset="100%" stopColor="#0891B2"/>
            </linearGradient>
          </defs>
          <path
            d="M12 3v18M5.5 6.5 12 12l6.5-5.5M5.5 17.5 12 12l6.5 5.5M6 6.5v11M18 6.5v11"
            stroke={`url(#${gid('pplx')})`}
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    default:
      // 兜底模型芯片星标（蓝紫微渐变）
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={gid('default')} x1="4" y1="4" x2="20" y2="20" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#6366F1"/>
              <stop offset="100%" stopColor="#8B5CF6"/>
            </linearGradient>
          </defs>
          <rect
            x="4.5"
            y="4.5"
            width="15"
            height="15"
            rx="4"
            fill={`url(#${gid('default')})`}
            fillOpacity="0.12"
            stroke={`url(#${gid('default')})`}
            strokeWidth="1.75"
          />
          <path
            d="M12 8.2c.4 2.1 1.7 3.4 3.8 3.8-2.1.4-3.4 1.7-3.8 3.8-.4-2.1-1.7-3.4-3.8-3.8 2.1-.4 3.4-1.7 3.8-3.8Z"
            fill={`url(#${gid('default')})`}
          />
        </svg>
      );
  }
});
