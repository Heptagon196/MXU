import { useTranslation } from 'react-i18next';
import type { CatalogEntry } from './chaldeaCatalog';
import type { FormationSlot } from './formation';
import { FormationSliderControl } from './FormationTouchControls';

export function FormationClassBoards({slot,entry,onChange,defaultOpen=false}:{slot:FormationSlot;entry?:CatalogEntry;onChange(value:Partial<FormationSlot>):void;defaultOpen?:boolean}) {
  const {t}=useTranslation('fgaa');
  return <details className="formation-boards formation-class-boards" open={defaultOpen || undefined}><summary>{t('formation.classBoards')}</summary>
    {(['classBoardSquares','grandClassBoardSquares'] as const).map((key,index)=>{
      const board=entry?.classBoards?.find(b=>b.grand===(index===1));
      const selected=slot[key]??[];
      const known=board?.squares??[];
      const missing=selected.filter(id=>!known.some(s=>s.id===id));
      return <section key={key} aria-label={t(index?'formation.grandBoard':'formation.ordinaryBoard')}>
        <h4>{t(index?'formation.grandBoard':'formation.ordinaryBoard')} · {selected.length}/{known.length}</h4>
        <div className="formation-tools">
          <button type="button" disabled={!board} onClick={()=>onChange({[key]:[...new Set([...selected,...known.map(s=>s.id)])]})}>{t('formation.boardAll')}</button>
          <button type="button" disabled={!selected.length} onClick={()=>onChange({[key]:[]})}>{t('formation.boardClear')}</button>
        </div>
        {!board&&<p>{t('formation.boardUnavailable')}</p>}
        <div className="formation-board-grid">{[...known,...missing.map(id=>({id,name:`ID ${id}`,level:0}))].map(square=><label key={square.id}>
          <input type="checkbox" value={square.id} checked={selected.includes(square.id)} onChange={e=>onChange({[key]:e.target.checked?[...selected,square.id]:selected.filter(id=>id!==square.id)})}/>
          <span>{square.name} · {square.id}{square.level>0?` (+${square.level})`:''}</span>
        </label>)}</div>
      </section>;
    })}
    <h4>{t('formation.boardStatistics')}</h4>
    <div className="formation-stats">{[1,2,3,4,5].map(type=><FormationSliderControl key={type} label={t(`formation.boardStat${type}`)}
      min={0} max={10000} step={1} fineStep={10} nullable={false} showStepper compact disabled={!entry?.classId}
      value={slot.classStatistics?.find(s=>s.classId===entry?.classId&&s.type===type)?.typeVal??0}
      onChange={value=>{if(entry?.classId&&value!==null&&Number.isSafeInteger(value)&&value>=0&&value<=2147483647)onChange({classStatistics:[...(slot.classStatistics??[]).filter(s=>s.classId!==entry.classId||s.type!==type),{classId:entry.classId,type,typeVal:value}]});}}/>)}</div>
  </details>;
}
