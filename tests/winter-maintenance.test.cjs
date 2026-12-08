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
