import {test,expect} from '@playwright/test';
import { installRealFgaParser } from './realFgaParser';

for (const mode of ['normal','commandSpell','branch']) {
const commandSpell=mode==='commandSpell';
test(`skill plan simulation requires review, preserves original, and supports mode=${mode}`,async({page})=>{
  await installRealFgaParser(page);
  await page.route('**/chaldea/index.html',route=>route.fulfill({contentType:'text/html',body:`<html data-fgaa="true"><script>
    let state;
    addEventListener('message',e=>{
      let m;try{m=JSON.parse(e.data)}catch{return}
      if(m.type!=='fgaa.chaldea.simulation')return;
      let result;
      if(m.operation==='cancel')result={cancelled:true};
      if(m.operation==='prepare')window.__lastEnvironment=m.environment;
      if(m.operation==='questEnvironment')result={questId:m.questId,phase:m.phase,region:m.region,dataVersion:1792854400,eventId:80319,enemyCopyTraits:[{id:2808,name:"童话敌人"}],pointBuffs:[{id:80319001,groupId:8031902,name:'活动加成',points:100,value:100,level:0},{id:80319002,groupId:8031902,name:'活动加成',points:200,value:200,level:0}]};
      if(m.operation==='prepare')result={ready:true,issues:[],snapshotId:'a'.repeat(64),dataVersion:1792854400,
        assumptions:[{code:'simulation_is_not_live_execution'}],region:'jp',quest:{id:93050101,phase:3,enemyHash:null}};
      if(m.operation==='start')state=result={snapshotId:m.snapshotId,dataVersion:1792854400,wave:1,turn:1,failed:false,finished:false,won:false,stars:0,
        cards:[0,1,2,3,4].map(card=>({actor:0,card,cardType:card===0?2:1,available:true})),
        allies:[{id:406000,hp:10000,np:0},null,null],enemies:[{id:1,hp:22713}],trace:[],logs:[]};
      if(m.operation==='step'){
        const after=m.action.type==='attack'?state.turn+1:state.turn;
        state.trace.push({wave:state.wave,turn:state.turn,afterWave:state.wave,afterTurn:after,action:m.action});
        state.turn=after;result=state;
      }
      e.source.postMessage(JSON.stringify({type:m.type+'.result',version:1,id:m.id,result}),e.origin);
    });</script></html>`}));
  await page.addInitScript(()=>localStorage.setItem('mxu-language','zh-CN'));
  await page.goto('/');
  await page.getByRole('tab',{name:'战斗配置',exact:true}).click();
  const originalCommand=commandSpell?'o1a1':mode==='branch'?'a(1[Ch2B])b[Ch3C]':'a1';
  await page.getByLabel('导入 .fga',{exact:true}).setInputFiles({name:'simulation.fga',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({autoskill_name:'原始配置',autoskill_cmd:originalCommand,fgaa_chaldea:{version:1,region:'jp',quest:{id:93050101,phase:3}}}))});
  await page.getByRole('button',{name:'编辑技能顺序',exact:true}).click();
  await page.getByRole('button',{name:'战斗模拟',exact:true}).click();
  const panel=page.getByRole('dialog',{name:'战斗模拟',exact:true});
  await panel.getByRole('button',{name:'读取当前关卡活动加成',exact:true}).click();
  const points=panel.getByLabel('加成组 8031902',{exact:true});await points.selectOption('80319001');await points.selectOption('80319002');
  const copies=panel.getByLabel('童话敌人 · ID 2808',{exact:true});await copies.check();await panel.getByRole('button',{name:'不追加敌人',exact:true}).click();await expect(copies).not.toBeChecked();await copies.check();
  if(commandSpell){
    await expect(panel.getByRole('button',{name:'检查资料并准备快照',exact:true})).toBeDisabled();
    await expect(panel.getByRole('alert')).toContainText('所选可用令咒不足');
    await panel.getByRole('combobox',{name:'本次模拟可用令咒数',exact:true}).selectOption('1');
  }
  await panel.getByRole('button',{name:'检查资料并准备快照',exact:true}).click();
  await expect(panel.getByRole('button',{name:'从技能计划开始模拟',exact:true})).toBeDisabled();
  expect(await page.evaluate(()=>((document.querySelector('iframe[title="Chaldea"]') as HTMLIFrameElement).contentWindow as any)?.__lastEnvironment?.pointBuffIds)).toEqual([80319002]);
  expect(await page.evaluate(()=>((document.querySelector('iframe[title="Chaldea"]') as HTMLIFrameElement).contentWindow as any)?.__lastEnvironment?.enemyRateUpIds)).toEqual([2808]);
  await panel.getByLabel('伤害随机值（900–1099）',{exact:true}).fill('1000');
  await expect(panel.getByText('配置或环境已变更，当前结果已过期，请重新准备。',{exact:true})).toBeVisible();
  // Restoring the same value must not revive the already aborted session.
  await panel.getByLabel('伤害随机值（900–1099）',{exact:true}).fill('900');
  await expect(panel.getByText('配置或环境已变更，当前结果已过期，请重新准备。',{exact:true})).toBeVisible();
  await panel.getByLabel('已检查并确认以上条件适用于这次模拟',{exact:true}).check();
  await expect(panel.getByRole('button',{name:'从技能计划开始模拟',exact:true})).toBeDisabled();
  await panel.getByRole('button',{name:'检查资料并准备快照',exact:true}).click();
  await panel.getByLabel('已检查并确认以上条件适用于这次模拟',{exact:true}).check();
  await panel.getByRole('button',{name:'从技能计划开始模拟',exact:true}).click();
  await expect(panel.getByText('按顺序选择 3 张普通卡，其中 0 张放在宝具前',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'位置 1 · 卡 1 · Buster',exact:true}).click();
  await panel.getByRole('button',{name:'位置 1 · 卡 2 · Arts',exact:true}).click();
  await panel.getByRole('button',{name:'位置 1 · 卡 3 · Arts',exact:true}).click();
  await panel.getByRole('button',{name:'按此选卡继续',exact:true}).click();
  await expect(panel.getByText(/计划已执行完/)).toBeVisible();
  await expect(panel.getByText(/FGA 指令不能指定模拟中的具体普通卡身份/)).toHaveCount(1);
  if(commandSpell) await expect(panel.getByText(/真实执行前需要确认账号有足够令咒/)).toBeVisible();
  await expect(panel.getByRole('button',{name:'创建转换后的新配置',exact:true})).toBeDisabled();
  await panel.getByLabel('已检查指令和转换限制；创建新配置，保留原配置',{exact:true}).check();
  await page.screenshot({path:'test-results/simulation-review.png'});
  await page.evaluate(() => {
    const bridge=(window as any).__TAURI_INTERNALS__, invoke=bridge.invoke;
    let first=true;
    bridge.invoke=(command:string,args:unknown)=>{
      if(command==='fgaa_validate_skill'&&first){first=false;return Promise.reject(Error('parser-unavailable-test'));}
      return invoke(command,args);
    };
  });
  await panel.getByRole('button',{name:'创建转换后的新配置',exact:true}).click();
  await expect(panel.getByRole('alert')).toContainText('原 FGA 解析校验未通过，未创建配置');
  await panel.getByRole('button',{name:'创建转换后的新配置',exact:true}).click();
  await page.getByRole('button',{name:'保存配置库',exact:true}).click();
  const library=await page.evaluate(()=>JSON.parse(localStorage.getItem('fgaa.battle-library.v1')!));
  expect(library.entries).toHaveLength(2);
  expect(library.entries.find((e:any)=>e.data.autoskill_name==='原始配置').data.autoskill_cmd).toBe(originalCommand);
  expect(library.entries.find((e:any)=>e.data.autoskill_name.includes('模拟导入')).data.autoskill_cmd).toBe(originalCommand+'0');
});
}
