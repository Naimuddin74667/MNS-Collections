function ledgerTotals(rows) {
  const paid = [0,0], net = [0,0];
  let purchases = 0, expenses = 0;
  for (const {kind,payer,paise,voided} of rows) {
    if (voided) continue;
    net[payer] += paise;
    if (kind === 'Repayment') net[1-payer] -= paise;
    else {
      paid[payer] += paise;
      if (kind === 'Purchase') purchases += paise;
      else expenses += paise;
    }
  }
  const total = purchases + expenses;
  const share = [Math.ceil(total/2), Math.floor(total/2)];
  return {paid,net,purchases,expenses,total,share,due:share[0]-net[0]};
}

let ledgerRequest = 0;
async function loadLedger() {
  const root = $('ledger'), request = ++ledgerRequest, session = token;
  const current = () => session === token && isAdmin() && request === ledgerRequest;
  root.textContent = 'Loading purchases and expenses…';
  let data;
  try { data = await api('ledgerList'); }
  catch (e) {
    if (current()) {
      root.innerHTML = `<p>${esc(e.message)}</p><button class="btn">Retry</button>`;
      root.querySelector('button').onclick = loadLedger;
    }
    return;
  }
  if (!current()) return;
  const {names,rows} = data;
  const heading = '<div class="page-h"><h1>Purchases &amp; Expenses</h1><span class="grow"></span>';
  function save(btn, action, body) {
    return busy(btn,'Saving…',async()=>{
      await api(action,body);
      if (current()) { toast('Ledger updated'); await loadLedger(); }
    });
  }
  if (!names) {
    root.innerHTML = heading + `</div><form class="panel" id="partnerSetup">
      <h2>Set up your 50:50 partnership</h2>
      <p>These names will identify every payment in this ledger.</p>
      <div class="ledger-grid"><label>Partner 1<input maxlength="50" required></label>
      <label>Partner 2<input maxlength="50" required></label></div><br>
      <button class="btn primary">Save partners</button></form>`;
    $('partnerSetup').onsubmit = e => {
      e.preventDefault();
      const names = Array.from(e.target.querySelectorAll('input'), i => i.value.trim());
      if (confirm(`Use ${names.join(' and ')} for this 50:50 ledger?`)) save(e.submitter,'ledgerSetup',{names});
    };
    return;
  }
  const money = n => '₹' + (n/100).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
  const [a,b] = names.map(esc), t = ledgerTotals(rows);
  const due = t.due > 0 ? [a,b] : [b,a];
  const card = (title,value,note) => `<div class="kpi"><div class="l">${title}</div><div class="v">${money(value)}</div><div class="s">${note}</div></div>`;
  const types = '<option>Purchase</option><option>Expense</option><option>Repayment</option>';
  const partners = `<option value="0">${a}</option><option value="1">${b}</option>`;
  root.innerHTML = heading + `<button class="btn" id="ledgerReload">Refresh</button>
    <button class="btn primary" id="ledgerAdd"><i class="ti ti-plus"></i> New entry</button></div>
    <div class="kpis">
      ${card('Purchases',t.purchases,'All time')}${card('Expenses',t.expenses,'All time')}
      ${card(a+' paid',t.paid[0],money(t.net[0])+' after repayments')}
      ${card(b+' paid',t.paid[1],money(t.net[1])+' after repayments')}
    </div>
    <div class="panel ledger-balance">
      <b>${t.due ? `${due[0]} owes ${due[1]} ${money(Math.abs(t.due))}` : 'Both partners are even'}</b>
      ${t.due ? '<button class="btn sm" id="ledgerRepay">Record repayment</button>' : ''}
      <div>${money(t.total)} total spent · 50:50 split · ${t.share[0]===t.share[1] ? money(t.share[0])+' each' : `${a} ${money(t.share[0])} · ${b} ${money(t.share[1])}`}</div>
    </div>
    <form class="panel hidden" id="ledgerForm">
      <h2 id="ledgerTitle"></h2>
      <div class="ledger-grid">
        <label>Date<input id="ldDay" type="date" required></label>
        <label>Type<select id="ldKind">${types}</select></label>
        <label><span id="ldWho">Paid by</span><select id="ldPayer" required><option value="">Select partner</option>${partners}</select></label>
        <label>Amount (₹)<input id="ldAmount" type="number" step="0.01" min="0.01" max="100000000" required placeholder="0.00"></label>
        <label id="ldCategoryLabel">Category<input id="ldCategory" list="ldOptions" maxlength="60" required></label>
        <datalist id="ldOptions">${['Inventory','Packaging','Shipping','Advertising','Travel','Equipment','Rent','Other'].map(x=>`<option>${x}</option>`).join('')}</datalist>
      </div><br>
      <label>Description or bill reference<input id="ldDetail" required maxlength="300" placeholder="Supplier, items, invoice number or purpose"></label>
      <p class="hint" id="ldHint"></p>
      <button class="btn primary">Save entry</button> <button type="button" class="btn" id="ldCancel">Cancel</button>
    </form>
    <div class="toolbar">
      <input class="grow" id="ldFind" placeholder="Search description or category…" aria-label="Search ledger">
      <input type="month" id="ldMonth" aria-label="Month">
      <select id="ldType" aria-label="Entry type"><option value="">All types</option>${types}</select>
      <select id="ldPartner" aria-label="Paid by"><option value="">Both partners</option>${partners}</select>
      <select id="ldStatus" aria-label="Entry status"><option value="0">Active</option><option value="1">Voided</option></select>
      <button class="btn" id="ldClear">Reset</button><button class="btn" id="ldExport">Export CSV</button>
    </div>
    <div class="panel" id="ldHistory"></div>`;
  const form = $('ledgerForm');
  let editing, filtered;
  function hint() {
    const transfer = $('ldKind').value === 'Repayment';
    $('ldCategoryLabel').classList.toggle('hidden',transfer);
    $('ldCategory').disabled = transfer;
    $('ldWho').textContent = transfer ? 'Sent by' : 'Paid by';
    $('ldHint').textContent = transfer ?
      `Payment to ${$('ldPayer').value === '' ? 'the other partner' : names[1-Number($('ldPayer').value)]}. This changes the balance without adding shop spending.` :
      'Money only. Use Stock to record inventory separately. For a shared bill, enter each partner’s payment separately.';
  }
  function openEntry(row, repay=false) {
    editing = row || {id:crypto.randomUUID(),version:0};
    $('ledgerTitle').textContent = row ? 'Edit entry' : 'New entry';
    $('ldDay').value = row?.day || todayStr();
    $('ldKind').value = row?.kind || (repay?'Repayment':'Purchase');
    $('ldPayer').value = row?.payer ?? (repay ? (t.due>0?0:1) : '');
    $('ldAmount').value = row ? row.paise/100 : repay ? Math.abs(t.due)/100 : '';
    $('ldCategory').value = row?.category || (repay?'':'Inventory');
    $('ldDetail').value = row?.detail || (repay?'Partner repayment':'');
    hint();
    form.classList.remove('hidden');
    form.scrollIntoView({block:'nearest'});
    $('ldDay').focus();
  }
  $('ldKind').onchange = () => {
    if (['Inventory','Partner transfer',''].includes($('ldCategory').value))
      $('ldCategory').value = $('ldKind').value==='Purchase'?'Inventory':'';
    hint();
  };
  $('ldPayer').onchange = hint;
  $('ledgerAdd').onclick = () => openEntry();
  if (t.due) $('ledgerRepay').onclick = () => openEntry(null,true);
  $('ledgerReload').onclick = loadLedger;
  $('ldCancel').onclick = () => form.classList.add('hidden');
  form.onsubmit = e => {
    e.preventDefault();
    const kind = $('ldKind').value;
    save(e.submitter,'ledgerSave',{id:editing.id,version:editing.version,kind,day:$('ldDay').value,
      payer:Number($('ldPayer').value),paise:Math.round(Number($('ldAmount').value)*100),
      category:kind==='Repayment'?'Partner transfer':$('ldCategory').value,detail:$('ldDetail').value});
  };
  function history() {
    const term = $('ldFind').value.trim().toLowerCase();
    filtered = rows.filter(r=>String(r.voided)===$('ldStatus').value && r.day.startsWith($('ldMonth').value) &&
      (!$('ldType').value || r.kind===$('ldType').value) &&
      (!$('ldPartner').value || String(r.payer)===$('ldPartner').value) &&
      (r.category+' '+r.detail).toLowerCase().includes(term));
    const subtotal = ledgerTotals(filtered);
    $('ldExport').disabled = !filtered.length;
    $('ldHistory').innerHTML = !filtered.length ? `<p>${rows.length?'No matching entries.':'No entries yet. Add your first purchase or expense to see the split.'}</p>` :
      `<p>${filtered.length} entries ${$('ldStatus').value==='0'?'· Spending shown '+money(subtotal.total):'· Excluded from balances'}</p>
       <table><thead><tr><th>Date</th><th>Type</th><th>Details</th><th>Paid by</th><th class="num">Amount</th><th>Actions</th></tr></thead><tbody>
       ${filtered.map((r,i)=>`<tr><td>${esc(r.day)}</td><td>${esc(r.kind)}</td><td class="ledger-note"><b>${esc(r.category)}</b><br>${esc(r.detail)}</td>
       <td>${esc(names[r.payer])}${r.kind==='Repayment'?' → '+esc(names[1-r.payer]):''}</td><td class="num">${money(r.paise)}</td>
       <td>${r.voided?'Voided':`<button class="btn sm" data-edit="${i}">Edit</button> <button class="btn sm" data-void="${i}">Void</button>`}</td></tr>`).join('')}</tbody></table>`;
  }
  $('ldHistory').onclick = e => {
    const {edit,void:index} = e.target.dataset;
    if (edit !== undefined) openEntry(filtered[edit]);
    if (index !== undefined) {
      const {id,version,paise,detail} = filtered[index];
      if (confirm(`Void ${money(paise)} for ${detail}? It will be excluded from balances.`))
        save(e.target,'ledgerVoid',{id,version});
    }
  };
  const filters = root.querySelectorAll('.toolbar input,.toolbar select');
  filters.forEach(el=>el.oninput=history);
  $('ldClear').onclick = () => {
    filters.forEach(el=>el.value=el.id==='ldStatus'?'0':'');
    history();
  };
  $('ldExport').onclick = () => {
    const safe = v => /^[\s]*[=+@-]/.test(v) ? "'"+v : v;
    downloadCsv('shop-ledger.csv',[['Date','Type','Category','Details','Paid by','Recipient','INR','Status'],
      ...filtered.map(r=>[r.day,r.kind,safe(r.category),safe(r.detail),safe(names[r.payer]),
        r.kind==='Repayment'?safe(names[1-r.payer]):'',(r.paise/100).toFixed(2),r.voided?'Void':'Active'])]);
  };
  history();
}
