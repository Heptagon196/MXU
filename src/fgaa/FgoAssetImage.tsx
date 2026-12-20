import { useEffect, useState, type ReactNode } from 'react';

const failedUrls = new Set<string>();
const preloadedUrls = new Set<string>();

export function preloadFgoAssets(urls: (string | null | undefined)[]): void {
  if (typeof Image === 'undefined') return;
  for (const url of urls) {
    if (!url || preloadedUrls.has(url) || failedUrls.has(url)) continue;
    preloadedUrls.add(url);
    const img = new Image();
    img.decoding = 'async';
    img.onerror = () => {
      failedUrls.add(url);
    };
    img.src = url;
  }
}

export function resetFgoAssetCacheForTest(): void {
  failedUrls.clear();
  preloadedUrls.clear();
}

export function FgoAssetImage({
  src,
  fallbackSrc,
  alt = '',
  className,
  fallback,
  draggable = false,
}: {
  src?: string | null;
  fallbackSrc?: string | null;
  alt?: string;
  className?: string;
  fallback?: ReactNode;
  draggable?: boolean;
}) {
  const candidates = [src, fallbackSrc].filter(
    (url): url is string => typeof url === 'string' && url.length > 0 && !failedUrls.has(url),
  );
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setAttempt(0);
  }, [src, fallbackSrc]);

  const activeUrl = candidates[attempt] ?? null;

  if (!activeUrl) {
    return <>{fallback ?? null}</>;
  }

  return (
    <img
      src={activeUrl}
      alt={alt}
      className={className}
      loading="lazy"
      decoding="async"
      draggable={draggable}
      onError={() => {
        failedUrls.add(activeUrl);
        setAttempt((prev) => prev + 1);
      }}
    />
  );
}

export const CARD_META: Record<
  number,
  {
    key: 'arts' | 'buster' | 'quick';
    short: string;
    label: string;
    labelZh: string;
    color: string;
    bg: string;
  }
> = {
  1: {
    key: 'arts',
    short: 'A',
    label: 'Arts',
    labelZh: '技击',
    color: '#3b82f6',
    bg: '/chaldea/assets/res/assets/card_bg_arts.png',
  },
  2: {
    key: 'buster',
    short: 'B',
    label: 'Buster',
    labelZh: '力击',
    color: '#ef4444',
    bg: '/chaldea/assets/res/assets/card_bg_buster.png',
  },
  3: {
    key: 'quick',
    short: 'Q',
    label: 'Quick',
    labelZh: '迅击',
    color: '#22c55e',
    bg: '/chaldea/assets/res/assets/card_bg_quick.png',
  },
};

export function cardIconUrl(cardType: number): string | null {
  const meta = CARD_META[cardType];
  return meta ? `/chaldea/assets/res/assets/card_icon_${meta.key}.png` : null;
}

export function cardTextUrl(cardType: number): string | null {
  const meta = CARD_META[cardType];
  return meta ? `/chaldea/assets/res/assets/card_txt_${meta.key}.png` : null;
}
