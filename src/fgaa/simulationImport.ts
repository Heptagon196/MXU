import { parseCommand, planCommand, type Action, type SkillPlan } from './skillPlan';
import { parseSimulationSkillTargets } from './simulationSkillTargets';

export interface SimulationImportIssue {
  event: number;
  code: string;
  severity: 'error' | 'review';
}
export interface SimulationImportResult {
  command: string | null;
  issues: SimulationImportIssue[];
  exact: boolean;
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

/** Convert the host's wave/turn trace, not Chaldea's upload records (which omit wave boundaries).
 * Any unsupported action makes the command unavailable; lossy card assumptions require review.
 */
export function convertSimulationTrace(trace: unknown): SimulationImportResult {
  const issues: SimulationImportIssue[] = [];
  const issue = (event: number, code: string, severity: 'error' | 'review' = 'error') => {
    if (!issues.some(value => value.event === event && value.code === code && value.severity === severity))
      issues.push({ event, code, severity });
  };
  if (!Array.isArray(trace) || trace.length === 0 || trace.length > 1000)
    return { command: null, exact: false, issues: [{ event: 0, code: 'invalid_trace', severity: 'error' }] };
  const plan: SkillPlan = [[[]]];
  let wave = 1, turn = 1, afterWave = 1, afterTurn = 1;
  for (const [index, raw] of trace.entries()) {
    if (!record(raw) || !integer(raw.wave, 1, 100) || !integer(raw.turn, 1, 1000) ||
        !integer(raw.afterWave, 1, 100) || !integer(raw.afterTurn, 1, 1000) || !record(raw.action)) {
      issue(index, 'invalid_event'); continue;
    }
    if (raw.wave !== afterWave || raw.turn !== afterTurn) issue(index, 'discontinuous_trace');
    if (raw.wave === wave && raw.turn === turn + 1) {
      plan[wave - 1].push([]); turn++;
    } else if (raw.wave === wave + 1 && raw.turn === 1) {
      plan.push([[]]); wave++; turn = 1;
    } else if (raw.wave !== wave || raw.turn !== turn) {
      issue(index, 'unrepresentable_turn_boundary'); continue;
    }
    afterWave = raw.afterWave; afterTurn = raw.afterTurn;
    const a = raw.action;
    const output: Action[] = [];
    const allowed: Record<string, string[]> = {
      target: ['type', 'enemy', 'ally'], skill: ['type', 'actor', 'skill', 'enemy', 'ally', 'targets'],
      orderChange: ['type', 'starting', 'backup'], attack: ['type', 'cards', 'enemy'],
      commandSpell: ['type', 'effect', 'ally'],
    };
    if (typeof a.type !== 'string' || !allowed[a.type] || Object.keys(a).some(k => !allowed[a.type as string].includes(k))) {
      issue(index, 'unsupported_action'); continue;
    }
    if ('enemy' in a) {
      if (!integer(a.enemy, 0, 2)) issue(index, 'enemy_outside_fga_slots');
      else output.push({ type: 'enemyTarget', target: String(a.enemy + 1) });
    }
    if ('ally' in a && !integer(a.ally, 0, 2)) issue(index, 'ally_outside_fga_slots');
    switch (a.type) {
      case 'commandSpell':
        if (a.effect !== 'np' || !integer(a.ally, 0, 2)) issue(index, 'command_spell_target_required');
        else output.push({ type: 'commandSpell', skill: 'o', target: String(a.ally + 1) });
        issue(index, 'command_spell_availability_not_guaranteed', 'review');
        break;
      case 'target':
        // A bare ally target selects no FGA command. It must be resolved into the next skill.
        if ('ally' in a) issue(index, 'standalone_ally_target');
        if (!('enemy' in a) && !('ally' in a)) issue(index, 'target_missing');
        break;
      case 'skill':
        if (!integer(a.skill, 0, 2) || !(a.actor === null || integer(a.actor, 0, 2))) { issue(index, 'invalid_skill'); break; }
        if ('targets' in a) {
          const targets=parseSimulationSkillTargets(a.targets);
          if (a.actor === null || 'ally' in a || !targets) { issue(index,'invalid_skill'); break; }
          output.push({type:'servantSkill',skill:'abcdefghi'[a.actor * 3 + a.skill],targets});
          break;
        }
        if (a.actor === null) output.push({ type: 'masterSkill', skill: 'jkl'[a.skill], target: integer(a.ally, 0, 2) ? String(a.ally + 1) : null });
        else output.push({ type: 'servantSkill', skill: 'abcdefghi'[a.actor * 3 + a.skill], targets: integer(a.ally, 0, 2) ? [String(a.ally + 1)] : [] });
        break;
      case 'orderChange':
        if (!integer(a.starting, 0, 2) || !integer(a.backup, 0, 2)) issue(index, 'invalid_order_change');
        else output.push({ type: 'orderChange', starting: String(a.starting + 1), sub: String(a.backup + 1) });
        break;
      case 'attack': {
        if (!Array.isArray(a.cards) || a.cards.length < 1 || a.cards.length > 3) { issue(index, 'invalid_cards'); break; }
        const nps: string[] = [];
        let before = 0, after = 0;
        const seen = new Set<string>();
        for (const card of a.cards) {
          if (!record(card) || !integer(card.actor, 0, 2) || !(card.card === 'np' || integer(card.card, 0, 4)) ||
              typeof card.critical !== 'boolean' || Object.keys(card).some(k => !['actor', 'card', 'critical'].includes(k))) {
            issue(index, 'invalid_card'); continue;
          }
          const identity = `${card.actor}:${card.card}`;
          if (seen.has(identity)) issue(index, 'duplicate_card');
          seen.add(identity);
          if (card.card === 'np') {
            if (after > 0) issue(index, 'interleaved_nps');
            nps.push(String(card.actor + 4));
          } else {
            if (nps.length) after++; else before++;
            issue(index, 'normal_card_identity_not_expressible', 'review');
          }
          if (card.critical) issue(index, 'critical_not_guaranteed', 'review');
        }
        // FGA fills unused positions with normal cards. Explicitly acknowledge this loss.
        if (a.cards.length < 3) issue(index, 'fga_fills_remaining_cards', 'review');
        output.push({ type: 'attack', nps, cardsBeforeNP: nps.length ? before : 0 });
        break;
      }
    }
    const currentTurn = plan[wave - 1][turn - 1];
    if (currentTurn.some(a => a.type === 'attack')) issue(index, 'action_after_attack_in_same_turn');
    currentTurn.push(...output);
  }
  if (issues.some(i => i.severity === 'error')) return { command: null, issues, exact: false };
  const command = planCommand(plan);
  try { parseCommand(command); } catch { issue(trace.length - 1, 'invalid_fga_command'); return { command: null, issues, exact: false }; }
  return { command, issues, exact: issues.length === 0 };
}
