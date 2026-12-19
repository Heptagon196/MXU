import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';
import { formButtonClass, formInputClass, primaryButtonClass, SwitchInput, CheckboxInput } from '@/components/FormControls';
import type { FgaConfig } from './battleLibrary';
import { prepareSimulation, simulationRequest, validateSimulationState, type SimulationEnvironment, type SimulationPreparation, type SimulationState } from './chaldeaSimulation';
import { simulationPlan, nextSimulationStep, type SimulationCard } from './simulationPlan';
import { SimulationEventPoints } from './SimulationEventPoints';
import { convertSimulationTrace } from './simulationImport';

export function SimulationPanel({ configuration, onClose, onEditConfiguration, onImport }: {
  configuration: FgaConfig; onClose(): void; onEditConfiguration(): void; onImport(value: FgaConfig): void;
}) {
  const { t } = useTranslation('fgaa');
  const root=useRef<HTMLDivElement>(null), controller=useRef<AbortController | null>(null);
  const [environment,setEnvironment]=useState<SimulationEnvironment>({random:900,threshold:1000,simulateAi:false,simulateEnemy:false,disableEvent:false,commandSpells:0});
  const [prepared,setPrepared]=useState<SimulationPreparation | null>(null);
  const [state,setState]=useState<SimulationState | null>(null);
  const [snapshot,setSnapshot]=useState('');
  const [snapshotInvalidated,setSnapshotInvalidated]=useState(false);
  const [accepted,setAccepted]=useState(false), [reviewed,setReviewed]=useState(false);
  const [busy,setBusy]=useState(false), [error,setError]=useState(''), [cursor,setCursor]=useState(0), [done,setDone]=useState(false);
  const [cards,setCards]=useState<SimulationCard[]>([]);
  const [importError,setImportError]=useState('');
  const current=JSON.stringify({configuration,environment});
  const stale=snapshotInvalidated || (!!snapshot && snapshot!==current);
  const plan=useMemo(()=>{try{return simulationPlan(String(configuration.autoskill_cmd??''));}catch{return null;}},[configuration.autoskill_cmd]);
  const insufficientSpells=(plan?.filter(step=>step.action.type==='commandSpell').length??0)>(environment.commandSpells??0);
  const cancel=()=>{
    controller.current?.abort(); controller.current=null; setBusy(false);
    void simulationRequest('cancel',{}).catch(()=>{});
  };
  const close=()=>{cancel();onClose();};
  useModalFocusTrap({containerRef:root,onEscape:close});
  useEffect(()=>()=>{controller.current?.abort();void simulationRequest('cancel',{}).catch(()=>{});},[]);
  useEffect(()=>{if(stale){setSnapshotInvalidated(true);controller.current?.abort();setBusy(false);}},[stale]);
  const failure=(reason:unknown)=>{if(!(reason instanceof DOMException && reason.name==='AbortError'))setError(reason instanceof Error?reason.message:'simulation_failed');};
  const prepare=async()=>{
    cancel();const control=new AbortController();controller.current=control;
    setBusy(true);setError('');setImportError('');setState(null);setPrepared(null);setAccepted(false);setReviewed(false);setDone(false);setCards([]);setCursor(0);setSnapshot(current);setSnapshotInvalidated(false);
    try {const value=await prepareSimulation(configuration,environment,control.signal);if(!control.signal.aborted)setPrepared(value);}
    catch(e){failure(e);}finally{if(controller.current===control)setBusy(false);}
  };
  const advance=async(initial:SimulationState,from:number,selection?:SimulationCard[])=>{
    if(!plan || !controller.current)return;
    const signal=controller.current.signal;
    let value=initial,index=from;
    while(!signal.aborted && index<=plan.length){
      const decision=nextSimulationStep(plan,index,value,selection);selection=undefined;
      if(decision.kind==='complete'){setDone(true);setCursor(index);return;}
      if(decision.kind==='error')throw Error(decision.code);
      if(decision.kind==='cards'){setCursor(index);setCards([]);return;}
      value=validateSimulationState(await simulationRequest('step',{snapshotId:value.snapshotId,action:decision.action},signal),value.snapshotId);
      if(signal.aborted)return;
      setState(value);setCursor(++index);
    }
  };
  const start=async()=>{
    if(!prepared?.snapshotId || !controller.current || !accepted || stale)return;
    const control=controller.current;
    setBusy(true);setError('');
    try {
      const value=validateSimulationState(await simulationRequest('start',{snapshotId:prepared.snapshotId,acceptedAssumptions:prepared.assumptions!.map(a=>a.code)},control.signal),prepared.snapshotId);
      if(control.signal.aborted)return;
      setState(value);await advance(value,0);
    }catch(e){failure(e);}finally{if(controller.current===control)setBusy(false);}
  };
  const resume=async()=>{if(!state||stale||!controller.current)return;const control=controller.current;setBusy(true);setError('');try{await advance(state,cursor,cards);}catch(e){failure(e);}finally{if(controller.current===control)setBusy(false);}};
  const decision=state&&plan&&!done?nextSimulationStep(plan,cursor,state):null;
  const conversion=useMemo(()=>state?.trace.length?convertSimulationTrace(state.trace):null,[state]);
  const importResult=async()=>{
    const control=controller.current, command=conversion?.command;
    if(!control || !command || busy || stale || error || !done || !reviewed)return;
    const value={...structuredClone(configuration),autoskill_cmd:command,autoskill_name:`${configuration.autoskill_name??''} ${t('simulation.importSuffix')}`};
    setBusy(true);setImportError('');
    try {
      await invoke<void>('fgaa_validate_skill',{command});
      if(control.signal.aborted || controller.current!==control)return;
      onImport(value);close();
    } catch(reason) {
      if(!control.signal.aborted)setImportError(String(reason));
    } finally {if(controller.current===control)setBusy(false);}
  };
  const textError=(code:string)=>t(`simulation.errors.${code}`,{defaultValue:t('simulation.otherError',{code})});
  const issueLabel=(path:string)=>{
    const top:Record<string,string>={fgaa_chaldea:'issueConfiguration',quest:'issueQuest','quest.id':'issueQuest','quest.phase':'issuePhase'};
    if(top[path])return t(`simulation.${top[path]}`);
    const member=/^formation\.slots\.(\d+)\.(svtId|lv|limitCount|tdLv|atkFou|hpFou|bondLv|ceLv)$/.exec(path);
    if(member)return `${t('formation.position',{number:Number(member[1])+1})} · ${member[2]==='svtId'?t('simulation.issueServant'):t(`formation.stats.${member[2]}`)}`;
    return path;
  };
  return <ModalPortal><div ref={root} role="dialog" aria-modal="true" aria-label={t('simulation.title')}
    className="fixed inset-0 z-[1400] flex flex-col bg-bg-primary text-text-primary" onContextMenu={e=>{e.preventDefault();e.stopPropagation();close();}}>
    <header className="flex flex-wrap items-center gap-3 border-b border-border p-3">
      <button className={formButtonClass} onClick={close}>{t('simulation.back')}</button><h1 className="mr-auto font-semibold">{t('simulation.title')}</h1>
      <button className={formButtonClass} onClick={()=>{cancel();onEditConfiguration();}}>{t('simulation.editConfiguration')}</button>
      <button className={formButtonClass} disabled={!busy} onClick={()=>{cancel();setError('simulation_cancelled');}}>{t('simulation.cancel')}</button>
    </header>
    <main className="flex-1 min-h-0 overflow-auto p-4 space-y-4">
      <p>{t('simulation.description')}</p>
      {stale&&<p role="alert">{t('simulation.stale')}</p>}
      {!plan&&<p role="alert">{t('simulation.invalidPlan')}</p>}
      <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-3 rounded-xl bg-bg-secondary p-4">
        {(['random','threshold'] as const).map(key=><label key={key} className="flex flex-col gap-1">{t(`simulation.${key}`)}
          <input type="number" min={key==='random'?900:0} max={key==='random'?1099:1000} value={environment[key]}
            onChange={e=>setEnvironment(v=>({...v,[key]:Number(e.target.value)}))} className={formInputClass} />
        </label>)}
        <label className="flex flex-col gap-1">{t('simulation.commandSpells')}
          <select className={formInputClass} value={environment.commandSpells??0}
            onChange={e=>setEnvironment(v=>({...v,commandSpells:Number(e.target.value)}))}>
            {[0,1,2,3].map(count=><option key={count} value={count}>{count}</option>)}
          </select>
        </label>
        {(['simulateAi','simulateEnemy','disableEvent'] as const).map(key=><label key={key} className="flex gap-2 items-center">
          <SwitchInput checked={environment[key]} onChange={e=>setEnvironment(v=>({...v,[key]:e.target.checked}))}/>{t(`simulation.${key}`)}
        </label>)}
      </fieldset>
      <SimulationEventPoints configuration={configuration} disabled={busy} selected={environment.pointBuffIds??[]} enemyIds={environment.enemyRateUpIds} onEnemyChange={enemyRateUpIds=>setEnvironment(v=>({...v,enemyRateUpIds}))} onChange={pointBuffIds=>setEnvironment(v=>({...v,pointBuffIds}))}/>
      {insufficientSpells&&<p role="alert">{textError('command_spells_exhausted')}</p>}
      <button disabled={busy||!plan||insufficientSpells} onClick={()=>void prepare()} className={primaryButtonClass}>{t('simulation.prepare')}</button>
      {busy&&<p role="status">{t('simulation.working')}</p>}
      {error&&<p role="alert">{textError(error)}</p>}
      {prepared&&!prepared.ready&&<section><h2>{t('simulation.missing')}</h2><ul className="list-disc pl-6">
        {prepared.issues.map((issue,index)=><li key={index}>{issueLabel(issue.path)}: {textError(issue.code)}</li>)}
      </ul></section>}
      {prepared?.ready&&!state&&<section className="rounded-xl bg-bg-secondary p-4 space-y-3">
        <h2>{t('simulation.assumptionsTitle')}</h2>
        <ul className="list-disc pl-6">{prepared.assumptions!.map(a=><li key={a.code}>{t(`simulation.assumptions.${a.code}`,{...a,defaultValue:a.code})}</li>)}</ul>
        <label className="flex gap-2 items-center"><CheckboxInput checked={accepted} onChange={e=>setAccepted(e.target.checked)}/>{t('simulation.accept')}</label>
        <button disabled={busy||!accepted||stale} onClick={()=>void start()} className={primaryButtonClass}>{t('simulation.start')}</button>
      </section>}
      {state&&<section className="space-y-3">
        <h2>{t('simulation.position',{wave:state.wave,turn:state.turn})} · {error==='simulation_cancelled'?t('simulation.cancelled'):error||state.failed?t('simulation.failed'):state.won?t('simulation.won'):done?t('simulation.planFinished'):t('simulation.inProgress')}</h2>
        {state.enemyCounts&&<p>{t('simulation.enemyCounts',{counts:state.enemyCounts.join(' / ')})}</p>}
        <p>{t('simulation.resources',{stars:state.stars.toFixed(2)})}</p>
        <div className="grid gap-3 sm:grid-cols-2">{(['allies','enemies'] as const).map(side=><div key={side} className="rounded-xl bg-bg-secondary p-3">
          <h3>{t(`simulation.${side}`)}</h3>{state[side].map((member,i)=><p key={i}>{i+1}: {member?`ID ${member.id} · HP ${member.hp}${'np' in member?` · NP ${(member.np/100).toFixed(2)}%`:''}`:'—'}</p>)}
        </div>)}</div>
        {decision?.kind==='cards'&&!error&&<fieldset disabled={busy||stale} className="rounded-xl bg-bg-secondary p-4 space-y-3">
          <legend>{t('simulation.chooseCards',{count:decision.count,before:decision.beforeNP})}</legend>
          <div className="grid gap-2 grid-cols-3 sm:grid-cols-5">{state.cards.filter(c=>c.card!=='np').map(c=>{
            const selected=cards.findIndex(x=>x.actor===c.actor&&x.card===c.card);
            return <button key={`${c.actor}:${c.card}`} disabled={!c.available||selected<0&&cards.length>=decision.count} aria-pressed={selected>=0}
              className={`rounded border p-2 ${selected>=0?'border-accent':'border-border'}`} onClick={()=>setCards(v=>selected>=0?v.filter((_,i)=>i!==selected):[...v,{actor:c.actor,card:c.card,critical:false}])}>
              {t('simulation.card',{actor:c.actor+1,card:Number(c.card)+1,type:({1:'Arts',2:'Buster',3:'Quick'} as Record<number,string>)[c.cardType]??String(c.cardType)})}{selected>=0?` (${selected+1})`:''}
            </button>;
          })}</div>
          {cards.map((c,i)=><label key={`${c.actor}:${c.card}`} className="flex gap-2 items-center"><CheckboxInput checked={c.critical} onChange={e=>setCards(v=>v.map((x,n)=>n===i?{...x,critical:e.target.checked}:x))}/>{t('simulation.critical',{number:i+1})}</label>)}
          <button className={primaryButtonClass} disabled={cards.length!==decision.count} onClick={()=>void resume()}>{t('simulation.continue')}</button>
        </fieldset>}
        <details><summary>{t('simulation.logs')}</summary><pre className="whitespace-pre-wrap break-words text-xs">{state.logs.map(l=>l.message).join('\n')}</pre></details>
        {conversion&&<section className="rounded-xl bg-bg-secondary p-4 space-y-2">
          <h2>{t('simulation.importTitle')}</h2>
          <pre className="whitespace-pre-wrap break-all">{conversion.command??t('simulation.importBlocked')}</pre>
          {conversion.issues.map((issue,i)=><p key={i}>{t('simulation.issueAt',{number:issue.event+1})}: {textError(issue.code)}</p>)}
          <label className="flex gap-2 items-center"><CheckboxInput disabled={busy} checked={reviewed} onChange={e=>setReviewed(e.target.checked)}/>{t('simulation.review')}</label>
          {importError&&<p role="alert">{t('simulation.parserValidationFailed',{error:importError})}</p>}
          <button className={primaryButtonClass} disabled={busy||stale||!!error||!done||!conversion.command||!reviewed} onClick={()=>void importResult()}>{t('simulation.createConfig')}</button>
        </section>}
      </section>}
    </main>
  </div></ModalPortal>;
}
