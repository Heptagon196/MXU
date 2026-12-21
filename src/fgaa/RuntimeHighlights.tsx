import { useEffect, useState } from 'react';
import { useFgaaRuntimeStore } from '@/stores/fgaaRuntimeStore';

// Game screenshot recognition overlay exception (docs/ui-design-guidelines.md §2.2.4):
// fixed high-contrast stroke colors rendered directly over captured game frames.
const colors = { Error: '#ef4444', Success: '#22c55e', Warning: '#f59e0b', Info: '#38bdf8' };

/** SVG and image share the same contain fit, including letterboxing. */
export function RuntimeHighlights({ instanceId, width, height }: {
  instanceId: string; width: number; height: number;
}) {
  const run = useFgaaRuntimeStore(state => {
    const runs = state.instances[instanceId];
    return runs?.[runs.length - 1];
  });
  const [, refresh] = useState(0);
  const now = Date.now();
  const visible = run?.status === 'running' ? (run.highlights ?? []).filter(h => h.expiresAt > now) : [];
  const nextExpiry = visible.length ? Math.min(...visible.map(h => h.expiresAt)) : null;
  useEffect(() => {
    if (nextExpiry === null) return;
    const timer = window.setTimeout(() => refresh(value => value + 1), Math.max(0, nextExpiry - Date.now()) + 1);
    return () => window.clearTimeout(timer);
  }, [nextExpiry, run?.runId]);
  if (!width || !height || !visible.length) return null;
  return <svg data-testid="fgaa-runtime-highlights" aria-hidden="true"
    className="absolute inset-0 w-full h-full pointer-events-none overflow-hidden"
    viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="xMidYMid meet">
    {visible.map(h => <rect key={h.sequence} x={h.x} y={h.y} width={h.width} height={h.height}
      fill="none" stroke={colors[h.color]} strokeWidth={2} vectorEffect="non-scaling-stroke" />)}
  </svg>;
}
