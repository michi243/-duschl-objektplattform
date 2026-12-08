const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync('index.html','utf8');
test('archive and overdue buckets remain distinct',()=>{
 const status=html.slice(html.indexOf('function wsRunStatus(r){'),html.indexOf('function wsRunFallbackIds(run){'));
 const buckets=html.slice(html.indexOf('function wsRunSortKey(r){'),html.indexOf('function wsExecutionsForRunOrdered(runId){'));
 const c={wsToday:()=> '2026-12-08',wsState:{executions:[]}};
 vm.createContext(c);vm.runInContext(status+buckets,c);
 const old={id:'old',status:'cancelled',archived_at:'2026-12-08',service_date:'2026-12-01'};
 const overdue={id:'late',status:'planned',dispatched_at:'2026-11-01',service_date:'2026-11-01'};
 const today={id:'today',status:'planned',service_date:'2026-12-08'};
 const future={id:'future',status:'planned',service_date:'2026-12-11'};
 const result=c.wsRunBuckets([old,overdue,today,future]);
 assert.equal(result.archive[0].id,'old');assert.equal(result.overdue[0].id,'late');
 assert.equal(result.todayOpen[0].id,'today');assert.equal(result.future[0].id,'future');
 assert.equal(c.wsRunDisplayLabel(old),'Nicht ausgelöst – abgelaufen');
 assert.equal(c.wsRunDisplayLabel(overdue),'Überfällig – ausgelöst');
});
test('manual preparation is explicitly a special run and archived details are read-only',()=>{
 assert.ok(html.includes('Sondereinsatz vorbereiten'));
 assert.ok(html.includes('Wirklich einen zusätzlichen Sondereinsatz anlegen?'));
 assert.ok(html.includes('Dieser vorbereitete Einsatz wurde automatisch archiviert.'));
});

test('winter quick completion works with zero photos and keeps explicit confirmation',async()=>{
 const code=html.slice(html.indexOf('async function wsSaveQuickFinding(id,done){'),html.indexOf('function openFindingModal(',html.indexOf('async function wsSaveQuickFinding(id,done){')));
 const root={dataset:{},querySelectorAll:()=>[]};
 const status={value:''},completion={value:''};let saved=null;
 const c={document:{getElementById:id=>({wsQuickFinding:root,fStatus:status,fCompletionType:completion})[id]},photoDraft:{before:[],after:[]},wsQuickWriteRecovery:()=>true,saveFinding:async id=>{saved=id},alert:msg=>{throw Error(msg)}};
 vm.createContext(c);vm.runInContext(code,c);await c.wsSaveQuickFinding('finding',true);
 assert.equal(saved,'finding');assert.equal(status.value,'Erledigt');assert.equal(completion.value,'Leistung durchgeführt');
 assert.doesNotMatch(html,/Für den Winterdienstabschluss fehlt ein Nachherfoto|Für den Abschluss bitte mindestens ein Nachherfoto/);
 assert.ok(html.includes('Fotos hinzufügen (optional)'));
 assert.ok(html.includes("if(finalWinterStatus)"));
});

test('object history includes completed winter proof even without photos and excludes other objects and open runs',()=>{
 const code=html.slice(html.indexOf('function objectWinterCompletedProofs(objectId){'),html.indexOf('function findingCard(f){'));
 const f={id:'a',objectId:'own',winterExecutionId:'stop',status:'Erledigt',activity:'Räumen + Streuen',completedAt:'2026-12-08T06:00:00Z',beforePhotos:[],afterPhotos:[]};
 const c={db:{findings:[f,{...f,id:'b',objectId:'foreign'},{...f,id:'c',status:'Offen'},{...f,id:'d',winterExecutionId:''},{...f,id:'e',visible:false}]},isAccessibleObjectUI:id=>id==='own',findingVisibleInCurrentTenantUI:f=>f.visible!==false,esc:x=>String(x),fmt:x=>String(x),findingActivityLabel:x=>x,customerPhotoHtml:()=>''};
 vm.createContext(c);vm.runInContext(code,c);
 const proofs=c.objectWinterCompletedProofs('own');
 assert.equal(proofs.length,1);assert.equal(proofs[0].id,'a');assert.equal(c.objectWinterCompletedProofs('foreign').length,0);
 const card=c.objectWinterProofCard(proofs[0]);assert.match(card,/Winterdienst durchgeführt/);assert.match(card,/Bestätigt am/);assert.match(card,/Leistungsnachweis anzeigen/);assert.match(card,/openFindingReadOnly\('a',true\)/);
 assert.ok(html.includes('source_resident_report_id,winter_execution_id,completed_at'));
});
