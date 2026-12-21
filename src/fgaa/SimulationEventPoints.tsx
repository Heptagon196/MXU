import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formButtonClass, formInputClass, CheckboxInput } from '@/components/FormControls';
import type { FgaConfig } from './battleLibrary';
import { readChaldeaConfig } from './chaldeaConfig';
import { simulationRequest } from './chaldeaSimulation';

interface PointBuff { id:number; groupId:number; name:string; points:number; value:number; level:number }
export function SimulationEventPoints({configuration,disabled,selected,onChange,enemyIds,onEnemyChange}:{configuration:FgaConfig;disabled:boolean;selected:number[];onChange(ids:number[]):void;enemyIds:number[]|undefined;onEnemyChange(ids:number[]):void}) {
  const {t}=useTranslation('fgaa');
  const [buffs,setBuffs]=useState<PointBuff[]|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(false);
  const [traits,setTraits]=useState<{id:number;name:string}[]>([]);
  const controller=useRef<AbortController|null>(null);
  const parsed=readChaldeaConfig(configuration), config=parsed.kind==='ready'?parsed.value:null;
  const signature=JSON.stringify([config?.region,config?.quest]);
  useEffect(()=>{controller.current?.abort();setBuffs(null);setTraits([]);setBusy(false);setError(false);return()=>controller.current?.abort();},[signature]);
  const load=async()=>{
    if(!config?.region||!config.quest?.phase)return;
    controller.current?.abort();const control=new AbortController();controller.current=control;setBusy(true);setError(false);
    try {
      const value=await simulationRequest('questEnvironment',{questId:config.quest.id,phase:config.quest.phase,region:config.region,enemyHash:config.quest.enemyHash},control.signal);
      if(!value||typeof value!=='object')throw Error('invalid_event_points');
      const result=value as Record<string,unknown>;
      if(result.questId!==config.quest.id||result.phase!==config.quest.phase||result.region!==config.region||!Array.isArray(result.pointBuffs))throw Error('invalid_event_points');
      const ids=new Set<number>();
      const rows:PointBuff[]=result.pointBuffs.map((row:unknown)=>{
        if(!row||typeof row!=='object')throw Error('invalid_event_points');
        const b=row as PointBuff;
        if(!Number.isSafeInteger(b.id)||b.id<=0||ids.has(b.id)||!Number.isSafeInteger(b.groupId)||b.groupId<0||typeof b.name!=='string'||![b.points,b.value,b.level].every(Number.isSafeInteger))throw Error('invalid_event_points');
        ids.add(b.id);return b;
      });
      const traitIds=new Set<number>();
      const choices=(result.enemyCopyTraits??[]);
      if(!Array.isArray(choices))throw Error('invalid_enemy_traits');
      for(const c of choices){if(!c||typeof c!=='object'||!Number.isSafeInteger(c.id)||c.id<=0||traitIds.has(c.id)||typeof c.name!=='string')throw Error('invalid_enemy_traits');traitIds.add(c.id);}
      if(!control.signal.aborted){setBuffs(rows);setTraits(choices);}
    }catch{if(!control.signal.aborted)setError(true);}finally{if(controller.current===control)setBusy(false);}
  };
  const groups=[...new Set(buffs?.map(b=>b.groupId)??[])];
  return <fieldset disabled={disabled} className="rounded-xl bg-bg-secondary p-4 space-y-3 fgaa-event-points">
    <legend>{t('simulation.eventPoints')}</legend><p>{t('simulation.eventPointsHint')}</p>
    <button type="button" className={formButtonClass} disabled={busy||!config?.region||!config.quest?.phase} onClick={()=>void load()}>{t('simulation.loadEventPoints')}</button>
    <button type="button" className={formButtonClass} disabled={!selected.length} onClick={()=>onChange([])}>{t('simulation.clearPointBuffs')}</button>
    {busy&&<p role="status">{t('simulation.working')}</p>}{error&&<p role="alert">{t('simulation.eventPointsError')}</p>}
    {buffs?.length===0&&<p>{t('simulation.eventPointsNone')}</p>}
    {groups.map(group=>{const choices=buffs!.filter(b=>b.groupId===group);return <label key={group} className="flex flex-col gap-1">{t('simulation.pointBuffGroup',{id:group})}
      <select aria-label={t('simulation.pointBuffGroup',{id:group})} className={formInputClass} value={selected.find(id=>choices.some(b=>b.id===id))??''} onChange={e=>onChange([...selected.filter(id=>!choices.some(b=>b.id===id)),...(e.target.value?[Number(e.target.value)]:[])])}>
        <option value="">{t('simulation.pointBuffOff')}</option>{choices.map(b=><option key={b.id} value={b.id}>{t('simulation.pointBuffOption',{...b})}</option>)}
      </select></label>;})}
    <h3>{t('simulation.enemyCopies')}</h3><p>{t('simulation.enemyCopiesHint')}</p>
    <button type="button" className={formButtonClass} onClick={()=>onEnemyChange([])}>{t('simulation.enemyCopiesClear')}</button>
    {enemyIds===undefined&&<p>{t('simulation.enemyCopiesOriginal')}</p>}
    {traits.map(trait=><label key={trait.id} className="flex items-center gap-2"><CheckboxInput checked={enemyIds?.includes(trait.id)??false}
      onChange={e=>onEnemyChange(e.target.checked?[...(enemyIds??[]),trait.id]:(enemyIds??[]).filter(id=>id!==trait.id))}/>{trait.name} · ID {trait.id}</label>)}
    {enemyIds?.filter(id=>!traits.some(t=>t.id===id)).map(id=><p key={id}>{t('simulation.pointBuffUnavailable',{id})}</p>)}
    {selected.filter(id=>!buffs?.some(b=>b.id===id)).map(id=><p key={id}>{t('simulation.pointBuffUnavailable',{id})}</p>)}
  </fieldset>;
}
