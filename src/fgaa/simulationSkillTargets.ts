/** FGA selection dialogs or the non-clicking M marker, optionally with an ally target. */
export function parseSimulationSkillTargets(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) return null;
  const allies = value.filter(v => typeof v === 'string' && /^[123]$/.test(v));
  const choices = value.filter(v => typeof v === 'string' && /^(Ch2[AB]|Ch3[ABC]|K|U|7|8|M)$/.test(v));
  return allies.length <= 1 && choices.length === 1 && allies.length + choices.length === value.length ? [...value] : null;
}
