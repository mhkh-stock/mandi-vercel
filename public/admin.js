const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function post(u,b,headers){const r=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json',...(headers||{})},body:JSON.stringify(b)});return r.json().catch(()=>({error:'HTTP '+r.status}));}
async function me(){const d=await (await fetch('/api/officer/me')).json();
 $('me').textContent=d.logged_in?`Logged in: ${d.username} (${d.role}, ${d.district})`:'Not logged in.';
 if(d.logged_in)$('pDistrict').value=d.district;}
$('login').onclick=async()=>{const d=await post('/api/officer/login',{username:$('u').value,password:$('pw').value});
 $('me').textContent=d.error||'Logged in.';me();};
$('logout').onclick=async()=>{await post('/api/officer/logout',{});me();};
$('propose').onclick=async()=>{const d=await post('/api/review/propose',{item:$('pItem').value,district:$('pDistrict').value,
 price:Number($('pPrice').value),kind:$('pKind').value,date:$('pDate').value,source:$('pSource').value,place:$('pPlace').value,
 code:$('code').value||undefined});
 $('pOut').textContent=d.error||`Queued #${d.id} (${d.status||'pending'})${d.duplicate?' — duplicate of existing pending proposal':''}`;};
$('register').onclick=async()=>{const d=await post('/api/register/officer',{username:$('rUser').value,password:$('rPw').value,
 district:$('rDistrict').value,role:$('rRole').value,officer_name:$('rName').value,designation:$('rDesig').value,
 documents:[{doc_type:$('rDocType').value,doc_number:$('rDocNum').value,issuing_authority:$('rAuth').value,issue_date:$('rIssue').value}]});
 $('rOut').textContent=d.error||d.note;};
const auth=()=>({Authorization:'Bearer '+$('code').value});
$('queue').onclick=async()=>{const r=await fetch('/api/review/queue?status=pending',{headers:auth()});const d=await r.json();
 if(d.error){$('aOut').textContent=d.error;return;}
 d.rows=Array.isArray(d.rows)?d.rows:[];$('aList').innerHTML=d.rows.length?d.rows.map(x=>`<p>#${x.id} ${esc(x.item)} Rs ${x.price}/${esc(x.unit)} (${esc(x.kind)}) ${esc(x.district)} ${esc(x.date)} — ${esc(x.source)} by ${esc(x.proposed_by)}
 <button data-decide="approve" data-id="${x.id}">Approve</button> <button class="ghost" data-decide="reject" data-id="${x.id}">Reject</button></p>`).join(''):'<p class="note">Queue empty.</p>';
 document.querySelectorAll('[data-decide]').forEach(b=>b.onclick=async()=>{
  const res=await post('/api/review/decide',{id:Number(b.dataset.id),decision:b.dataset.decide,code:$('code').value});
  $('aOut').textContent=res.error||('#'+res.id+' '+res.decision);$('queue').click();});};
$('officers').onclick=async()=>{const r=await fetch('/api/admin/officers',{headers:auth()});const d=await r.json();
 if(d.error){$('aOut').textContent=d.error;return;}
 d.rows=Array.isArray(d.rows)?d.rows:[];$('aList').innerHTML=d.rows.length?d.rows.map(o=>`<p><b>${esc(o.username)}</b> ${esc(o.role)} ${esc(o.district)} — ${esc(o.officer_name)}, ${esc(o.designation)} [${esc(o.status)}]<br>
 <span class="note">${(Array.isArray(o.documents)?o.documents:[]).map(x=>esc(x.ref)+' · '+esc(x.issuing_authority)).join('; ')}</span>
 <button data-off="active" data-u="${esc(o.username)}">Approve</button> <button class="ghost" data-off="suspended" data-u="${esc(o.username)}">Suspend</button></p>`).join(''):'<p class="note">No officers yet.</p>';
 document.querySelectorAll('[data-off]').forEach(b=>b.onclick=async()=>{
  const res=await post('/api/admin/officer/decide',{username:b.dataset.u,status:b.dataset.off,code:$('code').value});
  $('aOut').textContent=res.error||(res.username+' → '+res.status);$('officers').click();});};
$('refresh').onclick=async()=>{$('aOut').textContent='Refreshing AMIS…';
 const d=await post('/api/admin/refresh',{code:$('code').value});
 $('aOut').textContent=d.error||JSON.stringify(d);};
me();
