import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateCatalogResult } from '../src/fgaa/chaldeaCatalog.ts';

test('catalog responses retain entity metadata and reject mismatched request context', () => {
  const query = { kind: 'servant', region: 'cn' } as const;
  const result = {
    kind: 'servant', region: 'cn', dataVersion: 1792854400,
    entries: [{ id: 406000, collectionNo: 394, name: '从者', originalName: 'Servant', translated: true,
      aliases: ['Servant'], icon: null, rarity: 5, classId: 2,
      skillChoices: [{ id: 123, slot: 1, name: 'Skill', strengthStatus: 0 }],
      npChoices: [{ id: 456, slot: 1, name: 'NP', strengthStatus: 1 }] }],
    total: 1, offset: 0, nextOffset: null, facets: { rarity: [5], classId: [2] }, missingIds: [999999999],
  };
  const copy = validateCatalogResult(result, query);
  copy.entries[0].name = 'Changed';
  assert.equal(result.entries[0].name, '从者');
  assert.equal(copy.entries[0].id, 406000);
  assert.deepEqual(copy.missingIds, [999999999]);
  assert.equal(copy.entries[0].npChoices![0].id, 456);
  for (const patch of [
    { region: 'jp' }, { kind: 'item' }, { dataVersion: 0 },
    { entries: [...result.entries, ...result.entries] }, { missingIds: ['999999999'] },
    { entries: [{ ...result.entries[0], id: '406000' }] },
    { entries: [{ ...result.entries[0], skillChoices: [{ id: 0, slot: 1, name: 'bad', strengthStatus: 0 }] }] },
  ]) assert.throws(() => validateCatalogResult({ ...result, ...patch }, query));
});

test('class board metadata rejects malformed or duplicate squares',()=>{
 const query={kind:'servant',region:'jp'} as const;
 const board={id:4,name:'Rider',grand:false,squares:[{id:1,name:'Quick',level:1}]};
 const response=(classBoards:unknown)=>({kind:'servant',region:'jp',dataVersion:1,entries:[{id:406000,name:'Rider',originalName:'Rider',translated:true,aliases:[],icon:null,classBoards}],total:1,offset:0,nextOffset:null,facets:{},missingIds:[]});
 assert.deepEqual(validateCatalogResult(response([board]),query).entries[0].classBoards,[board]);
 for(const bad of [null,[board,board],[{...board,grand:1}],[{...board,squares:[board.squares[0],board.squares[0]]}],[{...board,squares:[{id:1,name:'x',level:-1}]}]])assert.throws(()=>validateCatalogResult(response(bad),query));
});

test('extra passive metadata validates hidden rules and unique entity IDs',()=>{
 const query={kind:'servant',region:'jp'} as const;
 const skill={id:940474,name:'Event passive',events:['Event'],minBond:0,hidden:false};
 const response=(extraPassives:unknown)=>({kind:'servant',region:'jp',dataVersion:1,entries:[{id:406000,name:'Rider',originalName:'Rider',translated:true,aliases:[],icon:null,extraPassives}],total:1,offset:0,nextOffset:null,facets:{},missingIds:[]});
 assert.deepEqual(validateCatalogResult(response([skill]),query).entries[0].extraPassives,[skill]);
 for(const bad of [null,[skill,skill],[{...skill,hidden:'false'}],[{...skill,minBond:-1}],[{...skill,events:[1]}]])assert.throws(()=>validateCatalogResult(response(bad),query));
});

test('event skill catalog validates event and group identity',()=>{
 const query={kind:'servant',region:'jp'} as const;
 const skill={id:940382,name:'Event choice',eventId:80514,eventName:'Event',groupId:1};
 const response=(allowedExtraSkills:unknown)=>({kind:'servant',region:'jp',dataVersion:1,entries:[{id:406000,name:'Rider',originalName:'Rider',translated:true,aliases:[],icon:null,allowedExtraSkills}],total:1,offset:0,nextOffset:null,facets:{},missingIds:[]});
 assert.deepEqual(validateCatalogResult(response([skill]),query).entries[0].allowedExtraSkills,[skill]);
 for(const bad of [null,[skill,skill],[{...skill,eventId:0}],[{...skill,groupId:-1}],[{...skill,eventName:1}]])assert.throws(()=>validateCatalogResult(response(bad),query));
});
