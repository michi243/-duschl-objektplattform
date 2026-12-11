const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {stripTypeScriptTypes}=require('node:module');
const weather=fs.readFileSync('edge-functions/winter-weather/index.ts','utf8');
const processor=fs.readFileSync('edge-functions/process-notification-outbox/index.ts','utf8');
const ctx=vm.createContext({Response, console, Date, Intl});
vm.runInContext(stripTypeScriptTypes(weather.slice(weather.indexOf('type RiskLevel'),weather.indexOf('function conditionGerman'))),ctx);
const assess=x=>ctx.riskForHour(x);
test('reported positive-temperature snow/sleet signals require control, not red',()=>{
 for(const condition of ['snow','sleet','hail']) assert.equal(assess({temperature:1.4,condition,precipitation:0.3,precipitation_probability:58}).level,'yellow');
 assert.equal(assess({temperature:1,condition:'snow',precipitation:0,precipitation_probability:95}).level,'yellow');
});
test('explicit freezing rain and freezing precipitation remain red',()=>{
 assert.equal(assess({temperature:-1,condition:'rain',precipitation:0.2}).level,'red');
 assert.equal(assess({temperature:0,condition:'snow',precipitation:0.5}).level,'red');
 assert.equal(assess({temperature:1,condition:'freezing-rain',precipitation:0.2}).level,'red');
 assert.equal(assess({temperature:-2,condition:'dry',precipitation:0}).level,'green');
});
const start=Date.parse('2026-12-11T20:00:00+01:00'), end=start+24*3600000;
const warning=(event,severity='Minor',onset='2026-12-11T20:00:00+01:00',expires='2026-12-12T10:00:00+01:00')=>({event,headline:event,severity,onset,expires});
test('general glätte/frost never becomes a Glatteis warning',()=>{
 assert.equal(ctx.alertRisk([warning('GLÄTTE')],start,end).level,'yellow');
 assert.equal(ctx.alertRisk([warning('FROST','Severe')],start,end).level,'yellow');
 assert.equal(ctx.alertRisk([warning('GLATTEIS')],start,end).level,'red');
 assert.equal(ctx.alertRisk([warning('GLATTEIS','Minor','2026-12-10T00:00:00Z','2026-12-10T12:00:00Z')],start,end).level,'green');
 assert.equal(ctx.alertRisk([warning('GLATTEIS','Minor','2026-12-14T00:00:00Z','2026-12-15T00:00:00Z')],start,end).level,'green');
 assert.equal(ctx.alertRisk([{event:'GLATTEIS'}],start,end).level,'yellow');
});
test('warning deduplication retains source metadata',()=>{
 const a={...warning('GLÄTTE','Minor',new Date(Date.now()+3600000).toISOString(),new Date(Date.now()+7200000).toISOString()),id:'warning-1',sent:'2026-12-11T12:43:00Z',description:'test',region_id:123};
 const result=ctx.normalizeWinterAlerts([a,a,a,a,a]);
 assert.equal(result.length,1); assert.equal(result[0].identifier,'warning-1'); assert.equal(result[0].sent,a.sent);
});
test('all TypeScript sources parse without running network or Deno handlers',()=>{
 new vm.Script(stripTypeScriptTypes(weather.replace(/^import .*;$/m,'')));
 new vm.Script(stripTypeScriptTypes(processor));
});
test('test tenant cannot enqueue employee weather messages or update state',async()=>{
 let reads=0;
 const sandbox=vm.createContext({console,berlinDateIso:()=> '2026-12-11',rest:async(url,options)=>{
  assert.equal(options,undefined); reads++;
  return [{id:'test-run',organization_id:'8260f0ba-cda8-4854-a453-f29904edf76b',assigned_user_id:'test',status:'planned'}];
 }});
 const source=processor.slice(processor.indexOf('async function enqueueWinterWeatherUpdates'),processor.indexOf('async function processSingleNotification'));
 vm.runInContext(stripTypeScriptTypes(source),sandbox);
 await sandbox.enqueueWinterWeatherUpdates(); assert.equal(reads,1);
});
