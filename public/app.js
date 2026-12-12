const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let provinces=[];
async function jget(u){const r=await fetch(u);const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error((d.error||('HTTP '+r.status))+(d.code?' ('+d.code+')':''));return d;}
function fillCities(){const g=provinces.find(x=>x.name===$('prov').value);
 $('city').innerHTML=(g&&Array.isArray(g.districts)?g.districts:[]).map(d=>`<option value="${esc(d.name)}">${esc(d.name)}${d.kind==='retail-city'?' (retail city)':''}${d.has_current_rates?'':' — no current rates'}</option>`).join('');}
async function load(){
 const live=await jget('/api/live');
 $('live').innerHTML=live.rates_date?`Latest rates date: <span class="badge${live.rates_stale?' warn':''}">${esc(live.rates_date)}${live.rates_stale?' (stale — older than 7 days)':''}</span> · ${live.locations_with_current_rates} of ${live.locations} locations have current rates · source: ${esc(live.source)}${live.last_refresh_error?' · last refresh error: '+esc(live.last_refresh_error):''}`:'No rates on file yet — the first AMIS refresh / approved entry will appear here, date-labelled.';
 const d=await jget('/api/districts');provinces=Array.isArray(d.provinces)?d.provinces:[];
 $('prov').innerHTML=provinces.map(p=>`<option>${esc(p.name)}</option>`).join('');fillCities();
 const meta=await jget('/api/meta');
 $('chkItem').innerHTML=(Array.isArray(meta.items)?meta.items:[]).map(i=>`<option>${esc(i)}</option>`).join('');
}
$('prov').onchange=fillCities;
$('go').onclick=async()=>{
 const city=$('city').value,cat=$('cat').value;
 const t=await jget('/api/today?city='+encodeURIComponent(city)+(cat?'&category='+cat:''));
 if(t.error){$('out').innerHTML='<p class="err">'+esc(t.error)+'</p>';return;}
 let h=`<h3>${esc(t.city)} ${t.date?`<span class="badge">Rates as of ${esc(t.date)}</span>`:'<span class="badge warn">No current rates</span>'}</h3>`;
 if(t.nearest_rates_from)h+=`<p class="note">Nearest rates from <b>${esc(t.nearest_rates_from)}</b> (${esc(t.nearest_rates_date)}) — not ${esc(t.city)}'s own rates.</p>`;
 if(t.note)h+=`<p class="note">${esc(t.note)}</p>`;
 t.rows=Array.isArray(t.rows)?t.rows:[];if(!t.rows.length){h+='<p class="note">Honestly empty — nothing within 7 days to show.</p>';}
 else h+='<table><tr><th>Item</th><th>Wholesale /unit</th><th>Retail bazaar</th><th>Change</th><th>Source</th></tr>'+
  t.rows.map(r=>`<tr><td>${esc(r.item)}${r.variant?' ('+esc(r.variant)+')':''} ${esc(r.ur||'')}</td><td>${r.wholesale_per_unit??'—'} /${esc(r.unit_ur)}</td><td>${r.retail_bazaar??'—'}</td><td>${r.change_pct===null?'—':r.change_pct+'%'}${r.flag?' ⚠ verify':''}</td><td class="note">${esc(r.source)}</td></tr>`).join('')+'</table>';
 $('out').innerHTML=h;
};
$('chkGo').onclick=async()=>{
 const r=await fetch('/api/check',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({item:$('chkItem').value,price_paid:Number($('chkPaid').value),city:$('city').value})});
 const d=await r.json();
 $('chkOut').textContent=d.error||(d.verdict==='no-official-rate'?d.note:
  `${d.verdict}: official bazaar rate Rs ${d.official_bazaar_rate}/${d.unit_ur} in ${d.city} on ${d.date}; you paid Rs ${d.price_paid} (${d.difference_pct}%).`);
};
load().catch(e=>{$('live').textContent='Could not load: '+e.message;});
