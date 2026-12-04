/* Duschl Service · wöchentliche Mitarbeitenden-Verfügbarkeit v3.57.41
 * Eigene Tagesmeldung; keine Abwesenheitsart oder Gesundheitsangaben.
 */
(function(){
'use strict';
const byId=id=>document.getElementById(id);
const validDay=v=>/^\d{4}-\d{2}-\d{2}$/.test(String(v||''));
const localDate=d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
function weekMonday(value){
 const d=value?new Date(value+'T12:00:00'):new Date();
 if(Number.isNaN(d.getTime()))return '';
 d.setDate(d.getDate()-((d.getDay()+6)%7));
 return localDate(d);
}
function defaultWeek(){
 const today=new Date(),start=weekMonday(localDate(today));
 return start<localDate(today)?addDays(start,7):start;
}
function addDays(day,n){
 const d=new Date(day+'T12:00:00');d.setDate(d.getDate()+n);return localDate(d);
}
function org(){try{return String(currentOrganizationId()||'')}catch(_){return ''}}
function user(){try{return String(currentUserId()||'')}catch(_){return ''}}
function h(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
const labels=['Montag','Dienstag','Mittwoch','Donnerstag','Freitag','Samstag','Sonntag'];
let requestSeq=0;
function mount(){
 const section=byId('dstPersonnel');
 if(!section||byId('dsMyWeeklyAvailability'))return;
 const card=document.createElement('div');
 card.id='dsMyWeeklyAvailability';card.className='dst-box';
 card.style.cssText='margin:16px 0;border:1px solid #37566d;border-radius:14px;padding:18px;background:#0e2635';
 card.innerHTML='<h3 style="margin-top:0">Meine Verfügbarkeit</h3>'+
  '<p class="dst-muted">Melde je Tag, ob du in der ausgewählten Woche für Einsätze zur Verfügung stehst. Genehmigter Urlaub und erfasste Abwesenheiten werden zusätzlich berücksichtigt.</p>'+
  '<label>Woche ab Montag <input id="dsAvailWeek" type="date"></label>'+
  '<div id="dsAvailDays" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px;margin:12px 0"></div>'+
  '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button id="dsAvailSave" type="button" style="min-height:44px">Woche speichern</button><span id="dsAvailMessage" class="dst-muted" role="status" aria-live="polite"></span></div>'+
  '<p class="dst-muted" style="margin-bottom:0">„Noch offen“ ist keine Verfügbarkeitszusage. Eine ausdrückliche Nichtverfügbarkeit verhindert eine Einsatzzuweisung.</p>';
 const head=section.querySelector('h2');
 if(head)head.insertAdjacentElement('afterend',card);else section.prepend(card);
 const input=byId('dsAvailWeek');input.value=defaultWeek();
 input.addEventListener('change',()=>{const monday=weekMonday(input.value);if(!monday){status('Ungültiges Datum.');return}input.value=monday;void load()});
 byId('dsAvailSave').addEventListener('click',()=>void save());
 void load();
}
function status(message){const box=byId('dsAvailMessage');if(box)box.textContent=message}
function draw(week,byDay){
 const host=byId('dsAvailDays');if(!host)return;host.replaceChildren();
 for(let i=0;i<7;i++){
  const day=addDays(week,i),label=document.createElement('label');
  label.style.cssText='display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;border:1px solid #345166;border-radius:10px;margin:0';
  const date=new Date(day+'T12:00:00').toLocaleDateString('de-DE',{day:'2-digit',month:'2-digit'});
  const strong=document.createElement('strong');strong.textContent=labels[i]+' · '+date;
  const select=document.createElement('select');select.dataset.day=day;select.setAttribute('aria-label',labels[i]+' Verfügbarkeit');
  [['not_reported','Noch offen'],['available','Verfügbar'],['unavailable','Nicht verfügbar']].forEach(([v,t])=>{const o=document.createElement('option');o.value=v;o.textContent=t;select.append(o)});
  select.value=byDay.get(day)||'not_reported';
  label.append(strong,select);host.append(label);
 }
}
async function load(){
 const orgId=org(),userId=user(),week=weekMonday(byId('dsAvailWeek')?.value);
 if(!orgId||!userId||!week){status('Anmeldung oder Mandant nicht verfügbar.');return}
 const seq=++requestSeq;status('Wochendaten werden geladen …');
 try{
  const until=addDays(week,7);
  const rows=await cloudRequest('employee_weekly_availability?select=availability_date,availability_status&organization_id=eq.'+
   encodeURIComponent(orgId)+'&user_id=eq.'+encodeURIComponent(userId)+'&availability_date=gte.'+week+'&availability_date=lt.'+until+'&limit=7');
  if(seq!==requestSeq||orgId!==org()||userId!==user())return;
  const values=new Map((rows||[]).map(r=>[String(r.availability_date),String(r.availability_status)]));
  draw(week,values);status('Änderungen für die Woche ab '+new Date(week+'T12:00:00').toLocaleDateString('de-DE')+' können bis zum Einsatzbeginn angepasst werden.');
 }catch(e){if(seq===requestSeq)status('Verfügbarkeit konnte nicht geladen werden: '+(e.message||e))}
}
async function save(){
 const button=byId('dsAvailSave'),orgId=org(),userId=user(),week=weekMonday(byId('dsAvailWeek')?.value);
 if(!button||button.disabled)return;
 if(!orgId||!userId||!week){status('Anmeldung oder Mandant nicht verfügbar.');return}
 const context={orgId,userId};button.disabled=true;status('Woche wird gespeichert …');
 try{
  const rows=[...document.querySelectorAll('#dsAvailDays select[data-day]')].map(select=>({
   organization_id:orgId,user_id:userId,availability_date:select.dataset.day,
   availability_status:select.value,created_by:userId,updated_at:new Date().toISOString()
  }));
  if(rows.length!==7||rows.some(r=>!validDay(r.availability_date)||r.availability_date<week||r.availability_date>=addDays(week,7)))
   throw Error('Die sieben Wochentage konnten nicht vollständig vorbereitet werden.');
  await cloudRequest('employee_weekly_availability?on_conflict=organization_id,user_id,availability_date',{
   method:'POST',headers:{'Content-Type':'application/json','Prefer':'resolution=merge-duplicates,return=minimal'},
   body:JSON.stringify(rows)
  });
  if(context.orgId!==org()||context.userId!==user())throw Error('Mandant oder Anmeldung wurde während des Speicherns gewechselt.');
  status('Verfügbarkeit gespeichert. Die Einsatzplanung wird aktualisiert.');
  window.dispatchEvent(new CustomEvent('ds:weekly-availability-saved',{detail:{week}}));
 }catch(e){status('Speichern fehlgeschlagen: '+(e.message||e))}
 finally{button.disabled=false}
}
function init(){mount()}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();
