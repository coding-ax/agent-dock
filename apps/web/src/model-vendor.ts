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
  | 'bytedance'
  | 'cohere'
  | 'perplexity'
  | 'default';

/** 具体模型品牌标识（区分 Gemini vs Gemma、Claude 星芒、GPT/Codex、Llama、Grok 等模型自身视觉标志） */
export type ModelBrandId =
  | 'claude'
  | 'openai'
  | 'gemini'
  | 'gemma'
  | 'deepseek'
  | 'qwen'
  | 'llama'
  | 'grok'
  | 'mistral'
  | 'glm'
  | 'kimi'
  | 'minimax'
  | 'doubao'
  | 'cohere'
  | 'perplexity'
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
    providerPattern: /(?:^|[\s._:/-])(?:qwen|qwencode|alibaba|aliyun|dashscope|tongyi)(?:$|[\s._:/-])/i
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
    vendor: 'bytedance',
    modelPattern: /(?:^|[\s._:/-])(?:doubao|seed|skylark)(?:$|[\s._:/-]|[0-9])/i,
    providerPattern: /(?:^|[\s._:/-])(?:bytedance|volcengine|volces|ark|doubao)(?:$|[\s._:/-])/i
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
  bytedance: 'ByteDance',
  cohere: 'Cohere',
  perplexity: 'Perplexity',
  default: 'Model'
};

const BRAND_DISPLAY_NAMES: Record<ModelBrandId, string> = {
  claude: 'Claude',
  openai: 'OpenAI',
  gemini: 'Gemini',
  gemma: 'Gemma',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  llama: 'Llama',
  grok: 'Grok',
  mistral: 'Mistral',
  glm: 'GLM',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  doubao: 'Doubao',
  cohere: 'Cohere',
  perplexity: 'Perplexity',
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
  bytedance: 'doubao',
  cohere: 'cohere',
  perplexity: 'perplexity',
  default: 'default'
};

const GEMMA_PATTERN = /(?:^|[\s._:/()-])gemma(?:$|[\s._:/()-]|[0-9])/i;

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
 * 1. 先拆解 `provider/model-id`（含 `openrouter/anthropic/claude-sonnet-4`、`provider:model` 多级路由），
 *    优先识别末段模型家族（避免把反代/路由名误认成厂商）；
 * 2. 模型本体未命中时，自右向左匹配路径中的厂商段（兼容 `openai/ft-custom`）；
 * 3. 再尝试展示名 `modelName`（如 `Gemini Neon`、`Claude Opus 4.6`）；
 * 4. 仅当模型 ID 与名称均未命中时，才按可选 `agentHint`（如 `claude` / `codex`）兜底，否则返回 `'default'`。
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
  if (vendor === 'google') {
    if (GEMMA_PATTERN.test(modelId ?? '') || GEMMA_PATTERN.test(modelName ?? '')) {
      return 'gemma';
    }
    return 'gemini';
  }
  return VENDOR_TO_BRAND[vendor];
}

export function modelVendorDisplayName(vendor: ModelVendorId): string {
  return VENDOR_DISPLAY_NAMES[vendor];
}

export function modelBrandDisplayName(brand: ModelBrandId): string {
  return BRAND_DISPLAY_NAMES[brand];
}
