export function buildNestedBundle(
  rootKey: string,
  dict: Record<string, string>,
): Record<string, Record<string, unknown>> {
  const root: Record<string, unknown> = {};
  for (const [dotKey, value] of Object.entries(dict)) {
    const parts = dotKey.split('.');
    let cursor: Record<string, unknown> = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!cursor[part] || typeof cursor[part] !== 'object') {
        cursor[part] = {};
      }
      cursor = cursor[part] as Record<string, unknown>;
    }
    cursor[parts[parts.length - 1]] = value;
  }
  return { [rootKey]: root };
}
