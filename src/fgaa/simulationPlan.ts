import { parseCommand, type Action } from './skillPlan';
import { parseSimulationSkillTargets } from './simulationSkillTargets';

export interface SimulationCard { actor: number; card: number | 'np'; critical: boolean }
export interface PlanStep { wave: number; turn: number; action: Action }
export type SimulationDecision =
  | { kind: 'step'; action: Record<string, unknown> }
  | { kind: 'cards'; count: number; beforeNP: number; nps: number[] }
  | { kind: 'complete' }
  | { kind: 'error'; code: string };

/** FGA presses Attack each turn even when that turn contains only skills. */
export function simulationPlan(command: string): PlanStep[] {
  return parseCommand(command).flatMap((wave, w) => wave.flatMap((turn, t) => {
    const actions = structuredClone(turn);
    const attacks = actions.filter(a => a.type === 'attack');
    if (attacks.length > 1 || attacks.length === 1 && actions[actions.length - 1]?.type !== 'attack') throw Error('attack_must_end_turn');
    if (attacks.length === 0) actions.push({ type:'attack',nps:[],cardsBeforeNP:0 });
    return actions.map(action => ({ wave:w+1,turn:t+1,action }));
  }));
}

export function nextSimulationStep(plan: PlanStep[], index: number, position: { wave: number; turn: number; finished: boolean; failed: boolean }, cards?: SimulationCard[]): SimulationDecision {
  if (position.failed) return {kind:'error',code:'simulation_failed'};
  if (position.finished || index >= plan.length) return {kind:'complete'};
  const step=plan[index];
  if (step.wave !== position.wave || step.turn !== position.turn) return {kind:'error',code:'plan_position_mismatch'};
  const a=step.action;
  switch(a.type) {
    case 'enemyTarget': return {kind:'step',action:{type:'target',enemy:Number(a.target)-1}};
    case 'orderChange': return {kind:'step',action:{type:'orderChange',starting:Number(a.starting)-1,backup:Number(a.sub)-1}};
    case 'commandSpell':
      if(a.skill !== 'o' || !a.target || !['1','2','3'].includes(a.target)) return {kind:'error',code:'command_spell_target_required'};
      return {kind:'step',action:{type:'commandSpell',effect:'np',ally:Number(a.target)-1}};
    case 'servantSkill': {
      const targets=parseSimulationSkillTargets(a.targets);
      if (targets) {
        const skill='abcdefghi'.indexOf(a.skill);
        return {kind:'step',action:{type:'skill',actor:Math.floor(skill/3),skill:skill%3,targets}};
      }
      if(a.targets.length>1 || a.targets.some(t=>!['1','2','3'].includes(t))) return {kind:'error',code:'special_target_not_supported'};
      const skill='abcdefghi'.indexOf(a.skill);
      return {kind:'step',action:{type:'skill',actor:Math.floor(skill/3),skill:skill%3,...(a.targets.length?{ally:Number(a.targets[0])-1}:{})}};
    }
    case 'masterSkill':
      if(a.target && !['1','2','3'].includes(a.target)) return {kind:'error',code:'special_target_not_supported'};
      return {kind:'step',action:{type:'skill',actor:null,skill:'jkl'.indexOf(a.skill),...(a.target?{ally:Number(a.target)-1}:{})}};
    case 'attack': {
      const nps=a.nps.map(n=>Number(n)-4), count=3-nps.length;
      if(a.cardsBeforeNP>count) return {kind:'error',code:'invalid_attack_order'};
      if(count>0 && cards===undefined) return {kind:'cards',count,beforeNP:a.cardsBeforeNP,nps};
      const chosen=cards??[];
      if(chosen.length!==count || chosen.some(c=>!Number.isInteger(c.actor)||c.actor<0||c.actor>2||typeof c.card!=='number'||!Number.isInteger(c.card)||c.card<0||c.card>4||typeof c.critical!=='boolean') ||
        new Set(chosen.map(c=>`${c.actor}:${c.card}`)).size!==chosen.length) return {kind:'error',code:'invalid_card_selection'};
      const npCards=nps.map(actor=>({actor,card:'np',critical:false}));
      return {kind:'step',action:{type:'attack',cards:[...chosen.slice(0,a.cardsBeforeNP),...npCards,...chosen.slice(a.cardsBeforeNP)]}};
    }
  }
}
