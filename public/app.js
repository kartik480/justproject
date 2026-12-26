const $ = s => document.querySelector(s);
const money = n => '₹' + Number(n || 0).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
let withdrawals = [];
let auditRows = [];
function toast(message){const el=$('#toast');el.textContent=message;el.classList.add('show');setTimeout(()=>el.classList.remove('show'),2600)}
async function api(url, options={}) {
  const res=await fetch(url,{...options,headers:{'Content-Type':'application/json',...(options.headers||{})}});
  const data=await res.json().catch(()=>({}));
  if(!res.ok) throw new Error(data.error||'Request failed');
  return data;
}
function showApp(username){$('#loginView').classList.add('hidden');$('#appView').classList.remove('hidden');$('#ownerName').textContent=username;$('#today').textContent=new Date().toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'});$('#qrImage').src='/api/withdrawal-qr';loadAll();}
function showPage(page){document.querySelectorAll('.page').forEach(p=>p.classList.add('hidden'));$('#'+page+'Page').classList.remove('hidden');document.querySelectorAll('.nav').forEach(n=>n.classList.toggle('active',n.dataset.page===page));$('#pageTitle').textContent=({overview:'Overview',withdrawals:'Withdrawals',activity:'Activity log'})[page];if(page==='activity')loadAudit();}
function statusTag(s){return `<span class="status ${s}">${s}</span>`}
function table(rows, compact=false){
 if(!rows.length)return '<div class="empty">No withdrawal records yet.</div>';
 return `<table><thead><tr><th>REFERENCE</th><th>RECIPIENT</th><th>AMOUNT</th><th>STATUS</th>${compact?'':'<th>CREATED</th><th>ACTIONS</th>'}</tr></thead><tbody>${rows.map(r=>`<tr><td class="id-cell">${r.withdrawal_number}</td><td>${esc(r.recipient_label)}</td><td>${money(r.amount)}</td><td>${statusTag(r.status)}</td>${compact?'':`<td>${new Date(r.created_at).toLocaleDateString('en-IN')}</td><td>${actions(r)}</td>`}</tr>`).join('')}</tbody></table>`;
}
function actions(r){
 if(['PAID','REJECTED'].includes(r.status))return '<span class="muted">Finalized</span>';
 let html='';
 if(r.status==='PENDING')html+=`<button class="action-btn" onclick="updateStatus(${r.id},'APPROVED')">Approve</button>`;
 if(r.status==='APPROVED')html+=`<button class="action-btn" onclick="markPaid(${r.id})">Mark paid</button>`;
 html+=`<button class="action-btn danger" onclick="updateStatus(${r.id},'REJECTED')">Reject</button>`;
 return html;
}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
async function loadAll(){
 try{
  const [summary, rows]=await Promise.all([api('/api/dashboard'),api('/api/withdrawals')]);withdrawals=rows;
  $('#statTotal').textContent=summary.total||0;$('#statPending').textContent=summary.pending||0;$('#statApproved').textContent=summary.approved||0;$('#statPaid').textContent=money(summary.paid_total);
  $('#recentList').innerHTML=table(rows.slice(0,5),true);renderAll();
 }catch(e){toast(e.message)}
}
function renderAll(){
 const q=$('#searchInput').value.toLowerCase(), st=$('#statusFilter').value;
 const filtered=withdrawals.filter(r=>(!st||r.status===st)&&(`${r.withdrawal_number} ${r.recipient_label}`.toLowerCase().includes(q)));
 $('#allList').innerHTML=table(filtered);
}
async function updateStatus(id,status){
 if(!confirm(`Set this withdrawal to ${status}?`))return;
 try{await api(`/api/withdrawals/${id}/status`,{method:'PATCH',body:JSON.stringify({status})});toast('Withdrawal updated.');await loadAll();}
 catch(e){toast(e.message)}
}
async function markPaid(id){
 const ref=prompt('Enter the verified bank / UPI transaction reference:');
 if(!ref||!ref.trim())return;
 try{await api(`/api/withdrawals/${id}/status`,{method:'PATCH',body:JSON.stringify({status:'PAID',payment_reference:ref.trim()})});toast('Marked paid and reference saved.');await loadAll();}
 catch(e){toast(e.message)}
}
window.updateStatus=updateStatus;window.markPaid=markPaid;
async function loadAudit(){
 try{auditRows=await api('/api/audit');$('#auditList').innerHTML=auditRows.length?auditRows.map(a=>`<div class="activity-item"><div><b>${esc(a.action.replaceAll('_',' '))}</b><small>${a.withdrawal_id?'Withdrawal #'+a.withdrawal_id:'Owner account'} · ${esc(a.username||'System')}</small></div><span class="muted">${new Date(a.created_at).toLocaleString('en-IN')}</span></div>`).join(''):'<div class="empty">No activity recorded.</div>';}
 catch(e){toast(e.message)}
}
function openModal(){$('#modal').classList.remove('hidden');$('#formError').textContent='';}
function closeModal(){$('#modal').classList.add('hidden');$('#withdrawalForm').reset();}
$('#loginForm').addEventListener('submit',async e=>{e.preventDefault();$('#loginError').textContent='';const f=new FormData(e.target);try{const d=await api('/api/login',{method:'POST',body:JSON.stringify({username:f.get('username'),password:f.get('password')})});showApp(d.username);}catch(err){$('#loginError').textContent=err.message;}});
$('#logoutBtn').addEventListener('click',async()=>{try{await api('/api/logout',{method:'POST'});}catch{}location.reload();});
document.querySelectorAll('.nav').forEach(n=>n.addEventListener('click',()=>showPage(n.dataset.page)));
document.querySelectorAll('[data-goto]').forEach(n=>n.addEventListener('click',()=>showPage(n.dataset.goto)));
$('#newWithdrawalBtn').onclick=$('#newWithdrawalBtn2').onclick=openModal;$('#closeModal').onclick=closeModal;
$('#modal').addEventListener('click',e=>{if(e.target.id==='modal')closeModal()});
$('#withdrawalForm').addEventListener('submit',async e=>{e.preventDefault();$('#formError').textContent='';const f=new FormData(e.target);try{const d=await api('/api/withdrawals',{method:'POST',body:JSON.stringify({amount:f.get('amount'),recipient_label:f.get('recipient_label'),notes:f.get('notes')})});closeModal();toast(`Created ${d.withdrawal_number}`);await loadAll();showPage('withdrawals');}catch(err){$('#formError').textContent=err.message;}});
$('#searchInput').addEventListener('input',renderAll);$('#statusFilter').addEventListener('change',renderAll);
(async()=>{try{const d=await api('/api/me');showApp(d.username);}catch{}})();
