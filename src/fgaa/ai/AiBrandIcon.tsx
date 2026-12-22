import type { ComponentType } from 'react';
import { Cpu } from 'lucide-react';
import clsx from 'clsx';
import OpenAIMono from '@lobehub/icons/es/OpenAI/components/Mono.js';
import DeepSeekColor from '@lobehub/icons/es/DeepSeek/components/Color.js';
import ClaudeColor from '@lobehub/icons/es/Claude/components/Color.js';
import GeminiColor from '@lobehub/icons/es/Gemini/components/Color.js';
import OpenRouterColor from '@lobehub/icons/es/OpenRouter/components/Color.js';
import MoonshotMono from '@lobehub/icons/es/Moonshot/components/Mono.js';
import KimiColor from '@lobehub/icons/es/Kimi/components/Color.js';
import QwenColor from '@lobehub/icons/es/Qwen/components/Color.js';
import ZhipuColor from '@lobehub/icons/es/Zhipu/components/Color.js';
import SiliconCloudColor from '@lobehub/icons/es/SiliconCloud/components/Color.js';
import VolcengineColor from '@lobehub/icons/es/Volcengine/components/Color.js';
import DoubaoColor from '@lobehub/icons/es/Doubao/components/Color.js';
import MinimaxColor from '@lobehub/icons/es/Minimax/components/Color.js';
import GrokMono from '@lobehub/icons/es/Grok/components/Mono.js';
import GroqMono from '@lobehub/icons/es/Groq/components/Mono.js';
import MistralColor from '@lobehub/icons/es/Mistral/components/Color.js';
import OllamaMono from '@lobehub/icons/es/Ollama/components/Mono.js';
import LmStudioMono from '@lobehub/icons/es/LmStudio/components/Mono.js';
import NvidiaColor from '@lobehub/icons/es/Nvidia/components/Color.js';
import FireworksColor from '@lobehub/icons/es/Fireworks/components/Color.js';
import TogetherColor from '@lobehub/icons/es/Together/components/Color.js';
import MetaColor from '@lobehub/icons/es/Meta/components/Color.js';
import PerplexityColor from '@lobehub/icons/es/Perplexity/components/Color.js';
import {
  inferModelBrandIconKey,
  inferProviderIconKey,
  type AiBrandIconKey,
} from './modelCatalog';
import type { AiProviderConfig } from './types';

type LobeSvgIcon = ComponentType<{ size?: number | string; className?: string }>;

const BRAND_ICON_MAP: Record<Exclude<AiBrandIconKey, 'custom'>, LobeSvgIcon> = {
  openai: OpenAIMono,
  deepseek: DeepSeekColor,
  claude: ClaudeColor,
  gemini: GeminiColor,
  openrouter: OpenRouterColor,
  moonshot: MoonshotMono,
  kimi: KimiColor,
  qwen: QwenColor,
  zhipu: ZhipuColor,
  siliconcloud: SiliconCloudColor,
  volcengine: VolcengineColor,
  doubao: DoubaoColor,
  minimax: MinimaxColor,
  grok: GrokMono,
  groq: GroqMono,
  mistral: MistralColor,
  ollama: OllamaMono,
  lmstudio: LmStudioMono,
  nvidia: NvidiaColor,
  fireworks: FireworksColor,
  together: TogetherColor,
  meta: MetaColor,
  perplexity: PerplexityColor,
};

export function AiBrandGlyph({
  iconKey,
  size = 18,
  className,
}: {
  iconKey: AiBrandIconKey;
  size?: number;
  className?: string;
}) {
  if (iconKey === 'custom') {
    return (
      <Cpu
        className={clsx('shrink-0 text-text-secondary', className)}
        style={{ width: size, height: size }}
        aria-hidden="true"
      />
    );
  }
  const Icon = BRAND_ICON_MAP[iconKey];
  if (!Icon) {
    return (
      <Cpu
        className={clsx('shrink-0 text-text-secondary', className)}
        style={{ width: size, height: size }}
        aria-hidden="true"
      />
    );
  }
  return <Icon size={size} className={clsx('shrink-0 text-text-primary', className)} />;
}

export function AiProviderBadgeIcon({
  provider,
  iconKey,
  size = 'md',
}: {
  provider?: Pick<AiProviderConfig, 'presetId' | 'baseUrl' | 'name' | 'model'>;
  iconKey?: AiBrandIconKey;
  size?: 'sm' | 'md';
}) {
  const resolvedKey = iconKey ?? (provider ? inferProviderIconKey(provider) : 'custom');
  const boxClass = size === 'sm' ? 'h-7 w-7 rounded-lg' : 'h-9 w-9 rounded-xl';
  const glyphSize = size === 'sm' ? 16 : 20;
  return (
    <span
      className={clsx(
        'inline-flex shrink-0 items-center justify-center border border-border/70 bg-bg-tertiary/70 text-text-primary',
        boxClass,
      )}
      aria-hidden="true"
    >
      <AiBrandGlyph iconKey={resolvedKey} size={glyphSize} />
    </span>
  );
}

export function AiModelBadgeIcon({
  modelId,
  fallbackIcon = 'custom',
  size = 16,
}: {
  modelId: string;
  fallbackIcon?: AiBrandIconKey;
  size?: number;
}) {
  const key = inferModelBrandIconKey(modelId, fallbackIcon);
  return <AiBrandGlyph iconKey={key} size={size} />;
}
