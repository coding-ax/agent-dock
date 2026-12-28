export type ModelVendorId =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'deepseek'
  | 'qwen'
  | 'meta'
  | 'xai'
  | 'mistral'
  | 'zhipu'
  | 'moonshot'
  | 'minimax'
  | 'cohere'
  | 'perplexity'
  | 'bytedance'
  | 'ollama'
  | 'default';

/** 具体模型/厂商官方品牌标识（区分 Gemini vs Gemma、Claude vs Anthropic、Kimi vs Moonshot、GLM vs Zhipu、Grok vs xAI、Doubao vs Volcengine 等） */
export type ModelBrandId =
  | 'claude'
  | 'anthropic'
  | 'openai'
  | 'gemini'
  | 'gemma'
  | 'deepseek'
  | 'qwen'
  | 'llama'
  | 'grok'
  | 'xai'
  | 'mistral'
  | 'glm'
  | 'zhipu'
  | 'kimi'
  | 'moonshot'
  | 'minimax'
  | 'cohere'
  | 'perplexity'
  | 'doubao'
  | 'volcengine'
  | 'ollama'
  | 'default';

interface VendorMatcher {
  vendor: Exclude<ModelVendorId, 'default'>;
  /** 模型名/模型 ID 主体特征（优先于路由/代理前缀匹配） */
  modelPattern: RegExp;
  /** 厂商前缀或明确厂商名特征（如 openai/custom-ft、anthropic/xxx） */
  providerPattern: RegExp;
}

const VENDOR_MATCHERS: readonly VendorMatcher[] = [
  {
    vendor: 'anthropic',
    modelPattern: /(?:^|[\s._:/()-])(?:claude|opus|sonnet|haiku|fable)(?:$|[\s._:/()-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/()-])(?:anthropic|claudecode)(?:$|[\s._:/()-])/i
  },
  {
    vendor: 'openai',
    modelPattern: /(?:^|[\s._:/-])(?:gpt|chatgpt|codex|o[134](?:-mini|-pro|-preview|-high|-medium|-low)?|davinci|text-embedding|whisper)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:openai|codex)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'google',
    modelPattern: /(?:^|[\s._:/()-])(?:gemini|gemma|palm|neon|helium|carbon|hydrogen)(?:$|[\s._:/()-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/()-])(?:google|antigravity|agy|vertex|google-ai|googleai)(?:$|[\s._:/()-])/i
  },
  {
    vendor: 'deepseek',
    modelPattern: /(?:^|[\s._:/-])(?:deepseek|dsh)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:deepseek|deepseekharness)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'qwen',
    modelPattern: /(?:^|[\s._:/-])(?:qwen|qwq|qvq)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:qwen|qwencode|alibaba|aliyun|dashscope|tongyi|bailian)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'meta',
    modelPattern: /(?:^|[\s._:/-])(?:llama|codellama)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:meta|meta-llama)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'xai',
    modelPattern: /(?:^|[\s._:/-])(?:grok)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:xai|x-ai|grokbuild)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'mistral',
    modelPattern: /(?:^|[\s._:/-])(?:mistral|mixtral|codestral|pixtral|ministral|devstral|magistral)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:mistral|mistralai)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'zhipu',
    modelPattern: /(?:^|[\s._:/-])(?:glm|chatglm|codegeex)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:zhipu|zhipuai|bigmodel|zai)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'moonshot',
    modelPattern: /(?:^|[\s._:/-])(?:kimi|moonshot)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:moonshot|kimi|kimicli)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'minimax',
    modelPattern: /(?:^|[\s._:/-])(?:minimax|abab)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:minimax|mcode)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'cohere',
    modelPattern: /(?:^|[\s._:/-])(?:command|aya)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:cohere)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'perplexity',
    modelPattern: /(?:^|[\s._:/-])(?:sonar)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:perplexity|pplx)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'bytedance',
    modelPattern: /(?:^|[\s._:/-])(?:doubao|skylark|seed(?:-(?:thinking|coder|oss|1|2)))(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:bytedance|volcengine|volc|ark|doubao)(?:$|[\s._:/-])/i
  },
  {
    vendor: 'ollama',
    modelPattern: /(?:^|[\s._:/-])(?:ollama)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:ollama)(?:$|[\s._:/-])/i
  }
];

const VENDOR_DISPLAY_NAMES: Record<ModelVendorId, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  meta: 'Meta',
  xai: 'xAI',
  mistral: 'Mistral',
  zhipu: 'Zhipu',
  moonshot: 'Moonshot',
  minimax: 'MiniMax',
  cohere: 'Cohere',
  perplexity: 'Perplexity',
  bytedance: 'Volcengine',
  ollama: 'Ollama',
  default: 'Model'
};

const BRAND_DISPLAY_NAMES: Record<ModelBrandId, string> = {
  claude: 'Claude',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Gemini',
  gemma: 'Gemma',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  llama: 'Llama',
  grok: 'Grok',
  xai: 'xAI',
  mistral: 'Mistral',
  glm: 'GLM',
  zhipu: 'Zhipu',
  kimi: 'Kimi',
  moonshot: 'Moonshot',
  minimax: 'MiniMax',
  cohere: 'Cohere',
  perplexity: 'Perplexity',
  doubao: 'Doubao',
  volcengine: 'Volcengine',
  ollama: 'Ollama',
  default: 'Model'
};

const VENDOR_TO_BRAND: Record<ModelVendorId, ModelBrandId> = {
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
  cohere: 'cohere',
  perplexity: 'perplexity',
  bytedance: 'doubao',
  ollama: 'ollama',
  default: 'default'
};

const GEMMA_PATTERN = /(?:^|[\s._:/()-])gemma(?:$|[\s._:/()-]|[0-9])/i;
const CLAUDE_FAMILY_PATTERN = /(?:^|[\s._:/()-])(?:claude|opus|sonnet|haiku|fable|claudecode)(?:$|[\s._:/()-]|[0-9])/i;
const ANTHROPIC_ONLY_PATTERN = /(?:^|[\s._:/()-])anthropic(?:$|[\s._:/()-])/i;
const KIMI_PATTERN = /(?:^|[\s._:/-])(?:kimi|kimicli)(?:$|[\s._:/-]|[0-9])/i;
const MOONSHOT_PATTERN = /(?:^|[\s._:/-])moonshot(?:$|[\s._:/-]|[0-9])/i;
const GLM_MODEL_PATTERN = /(?:^|[\s._:/-])(?:glm|chatglm|codegeex)(?:$|[\s._:/-]|[0-9])/i;
const ZHIPU_ONLY_PATTERN = /(?:^|[\s._:/-])(?:zhipu|zhipuai|bigmodel)(?:$|[\s._:/-])/i;
const GROK_PATTERN = /(?:^|[\s._:/-])(?:grok|grokbuild)(?:$|[\s._:/-]|[0-9])/i;
const XAI_ONLY_PATTERN = /(?:^|[\s._:/-])(?:xai|x-ai)(?:$|[\s._:/-])/i;
const DOUBAO_MODEL_PATTERN = /(?:^|[\s._:/-])(?:doubao|skylark|seed(?:-(?:thinking|coder|oss|1|2)))(?:$|[\s._:/-]|[0-9])/i;
const VOLCENGINE_ONLY_PATTERN = /(?:^|[\s._:/-])(?:bytedance|volcengine|volc|ark)(?:$|[\s._:/-])/i;

function matchModelSegment(raw: string): Exclude<ModelVendorId, 'default'> | undefined {
  for (const matcher of VENDOR_MATCHERS) {
    if (matcher.modelPattern.test(raw)) return matcher.vendor;
  }
  return undefined;
}

function matchProviderSegment(raw: string): Exclude<ModelVendorId, 'default'> | undefined {
  for (const matcher of VENDOR_MATCHERS) {
    if (matcher.providerPattern.test(raw)) return matcher.vendor;
  }
  return undefined;
}

/**
 * 解析模型真实厂商：
 * 1. 先拆解 `provider/model-id`（含 `openrouter/anthropic/claude-sonnet-4`、`provider:model`、`ollama/deepseek-r1:14b` 多级路由），
 *    优先识别末段模型家族（避免把反代/路由名误认成厂商）；
 * 2. 模型本体未命中时，自右向左匹配路径中的厂商段（兼容 `openai/ft-custom`、`ollama/custom-7b`）；
 * 3. 再尝试展示名 `modelName`（如 `Gemini Neon`、`Claude Opus 4.6`）；
 * 4. 仅当模型 ID 与名称均未命中时，才按可选 `agentHint`（如 `claude` / `codex` / `ollama`）兜底，否则返回 `'default'`。
 */
export function resolveModelVendor(
  modelId?: string,
  modelName?: string,
  agentHint?: string
): ModelVendorId {
  const id = modelId?.trim() ?? '';
  if (id) {
    const segments = id
      .split(/[/:]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const leaf = segments[segments.length - 1] ?? id;

    // 1. 优先识别末段模型本体
    const byLeafModel = matchModelSegment(leaf);
    if (byLeafModel) return byLeafModel;

    // 2. 尝试整串模型特征（处理带连字符/括号的完整名）
    const byFullModel = matchModelSegment(id);
    if (byFullModel) return byFullModel;

    // 3. 自右向左匹配路由前缀中的厂商段
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const seg = segments[i]!;
      const bySeg = matchProviderSegment(seg);
      if (bySeg) return bySeg;
    }
  }

  // 4. 尝试可读展示名（如 "Gemini Neon"、"Orchestrator (Carbon)"）
  const name = modelName?.trim() ?? '';
  if (name) {
    const byNameModel = matchModelSegment(name);
    if (byNameModel) return byNameModel;
    const byNameProvider = matchProviderSegment(name);
    if (byNameProvider) return byNameProvider;
  }

  // 5. 无明确模型 ID（或 generic 占位 default / auto）时按 Agent 身份做温和推断，但若已有未知自定义模型 ID 则回退默认兜底 Logo
  const isGenericPlaceholder = !id || /^(?:default|auto|recommended)$/i.test(id);
  if (isGenericPlaceholder && agentHint?.trim()) {
    const hint = agentHint.trim();
    const byHintProvider = matchProviderSegment(hint) ?? matchModelSegment(hint);
    if (byHintProvider) return byHintProvider;
  }

  return 'default';
}

export function resolveModelBrand(
  modelId?: string,
  modelName?: string,
  agentHint?: string
): ModelBrandId {
  const vendor = resolveModelVendor(modelId, modelName, agentHint);
  const combined = `${modelId ?? ''} ${modelName ?? ''}`;

  switch (vendor) {
    case 'google':
      return GEMMA_PATTERN.test(combined) ? 'gemma' : 'gemini';
    case 'anthropic':
      if (CLAUDE_FAMILY_PATTERN.test(combined) || CLAUDE_FAMILY_PATTERN.test(agentHint ?? '')) {
        return 'claude';
      }
      return ANTHROPIC_ONLY_PATTERN.test(combined) ? 'anthropic' : 'claude';
    case 'moonshot':
      if (KIMI_PATTERN.test(combined) || KIMI_PATTERN.test(agentHint ?? '')) {
        return 'kimi';
      }
      return MOONSHOT_PATTERN.test(combined) ? 'moonshot' : 'kimi';
    case 'zhipu':
      if (GLM_MODEL_PATTERN.test(combined)) return 'glm';
      return ZHIPU_ONLY_PATTERN.test(combined) ? 'zhipu' : 'glm';
    case 'xai':
      if (GROK_PATTERN.test(combined) || GROK_PATTERN.test(agentHint ?? '')) {
        return 'grok';
      }
      return XAI_ONLY_PATTERN.test(combined) ? 'xai' : 'grok';
    case 'bytedance':
      if (DOUBAO_MODEL_PATTERN.test(combined)) return 'doubao';
      return VOLCENGINE_ONLY_PATTERN.test(combined) ? 'volcengine' : 'doubao';
    default:
      return VENDOR_TO_BRAND[vendor];
  }
}

export function modelVendorDisplayName(vendor: ModelVendorId): string {
  return VENDOR_DISPLAY_NAMES[vendor];
}

export function modelBrandDisplayName(brand: ModelBrandId): string {
  return BRAND_DISPLAY_NAMES[brand];
}
