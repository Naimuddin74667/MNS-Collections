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
  const current = () => session === token && canViewLedger() && request === ledgerRequest;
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
    if (!isAdmin()) { root.textContent='Ledger not set up yet.'; return; }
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
      <label>Bill photos (optional, up to 5)<input type="file" multiple accept="image/*" id="ldFiles"></label>
      <div id="ldPics" class="toolbar"></div>
      <div id="ldScanPanel">
        <p class="hint">Upload all pages of one bill together. Cloudflare AI reads new purchases for review. Nothing is saved until you select Save entry.</p>
        <button type="button" class="btn sm hidden" id="ldScan">Read bill again</button>
        <button type="button" class="btn sm hidden" id="ldSkip">Skip autofill</button>
        <p id="ldScanStatus" role="status"></p>
      </div>
      <div class="ledger-grid">
        <label>Date<input id="ldDay" type="date" required></label>
        <label>Type<select id="ldKind">${types}</select></label>
        <label><span id="ldWho">Paid by</span><select id="ldPayer" required><option value="">Select partner</option>${partners}</select></label>
        <label>Amount (₹)<input id="ldAmount" type="number" step="0.01" min="0.01" max="100000000" required placeholder="0.00"></label>
        <label id="ldCategoryLabel">Category<input id="ldCategory" list="ldOptions" maxlength="60" required></label>
        <datalist id="ldOptions">${['Inventory','Packaging','Shipping','Advertising','Travel','Equipment','Rent','Other'].map(x=>`<option>${x}</option>`).join('')}</datalist>
      </div><br>
      <label>Description or bill reference<input id="ldDetail" required maxlength="300" placeholder="Supplier, items, invoice number or purpose"></label>
      <section id="ldModels">
        <div class="page-h"><b>Model prices (optional)</b><span class="grow"></span><button type="button" class="btn sm" id="ldAddLine">+ Add model</button></div>
        <datalist id="ldProducts">${products.map(p=>`<option value="${esc(p.sku)}">${esc(p.name)}</option>`).join('')}</datalist>
        <div id="ldLines"></div>
        <div class="toolbar hidden" id="ldSubtotal"><b id="ldSum"></b><button type="button" class="btn sm" id="ldUse">Use subtotal</button><span id="ldDiff"></span></div>
      </section>
      <p class="hint" id="ldHint"></p>
      <button class="btn primary">Save entry</button> <button type="button" class="btn" id="ldCancel">Cancel</button>
    </form>
    <div class="toolbar">
      <input class="grow" id="ldFind" placeholder="Search model, description or category…" aria-label="Search ledger">
      <input type="month" id="ldMonth" aria-label="Month">
      <select id="ldType" aria-label="Entry type"><option value="">All types</option>${types}</select>
      <select id="ldPartner" aria-label="Paid by"><option value="">Both partners</option>${partners}</select>
      <select id="ldStatus" aria-label="Entry status"><option value="0">Active</option><option value="1">Voided</option></select>
      <button class="btn" id="ldClear">Reset</button><button class="btn" id="ldExport">Export CSV</button>
    </div>
    <div class="panel" id="ldHistory"></div>
    <dialog id="ldViewer" aria-label="Bill photo"><form method="dialog"><button class="btn">Close</button></form><img alt="Bill photo"></dialog>`;
  const form = $('ledgerForm');
  let editing, filtered;
  const bills = ledgerBills(form, money, current);
  function hint() {
    const transfer = $('ldKind').value === 'Repayment';
    $('ldScanPanel').classList.toggle('hidden',$('ldKind').value!=='Purchase');
    $('ldModels').classList.toggle('hidden',transfer);
    $('ldLines').querySelectorAll('input').forEach(i=>i.disabled=transfer);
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
    bills.reset(row);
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
    if (bills.loading()) return toast('Wait for the photos to finish processing',true);
    const kind = $('ldKind').value;
    save(e.submitter,'ledgerSave',{...bills.values(),id:editing.id,version:editing.version,kind,day:$('ldDay').value,
      payer:Number($('ldPayer').value),paise:Math.round(Number($('ldAmount').value)*100),
      category:kind==='Repayment'?'Partner transfer':$('ldCategory').value,detail:$('ldDetail').value});
  };
  function history() {
    const term = $('ldFind').value.trim().toLowerCase();
    filtered = rows.filter(r=>String(r.voided)===$('ldStatus').value && r.day.startsWith($('ldMonth').value) &&
      (!$('ldType').value || r.kind===$('ldType').value) &&
      (!$('ldPartner').value || String(r.payer)===$('ldPartner').value) &&
      (r.category+' '+r.detail+' '+(r.lines||[]).map(l=>l.model).join(' ')).toLowerCase().includes(term));
    const subtotal = ledgerTotals(filtered);
    $('ldExport').disabled = !filtered.length;
    $('ldHistory').innerHTML = !filtered.length ? `<p>${rows.length?'No matching entries.':'No entries yet. Add your first purchase or expense to see the split.'}</p>` :
      `<p>${filtered.length} entries ${$('ldStatus').value==='0'?'· Spending shown '+money(subtotal.total):'· Excluded from balances'}</p>
       <table><thead><tr><th>Date</th><th>Type</th><th>Details</th><th>Paid by</th><th class="num">Amount</th><th>Actions</th></tr></thead><tbody>
       ${filtered.map((r,i)=>`<tr><td>${esc(r.day)}</td><td>${esc(r.kind)}</td><td class="ledger-note"><b>${esc(r.category)}</b><br>${esc(r.detail)}
       ${(r.lines||[]).map(l=>`<div>${esc(l.model)} · ${l.qty} × ${money(l.unit)} = ${money(l.qty*l.unit)}</div>`).join('')}
       ${(r.photos||[]).map((slot,n)=>`<button class="btn sm" data-bill="${i}" data-slot="${slot}">Bill ${n+1}</button>`).join('')}</td>
       <td>${esc(names[r.payer])}${r.kind==='Repayment'?' → '+esc(names[1-r.payer]):''}</td><td class="num">${money(r.paise)}</td>
       <td>${r.voided?'Voided':!isAdmin()?'—':`<button class="btn sm" data-edit="${i}">Edit</button> <button class="btn sm" data-void="${i}">Void</button>`}</td></tr>`).join('')}</tbody></table>`;
  }
  $('ldHistory').onclick = e => {
    const {edit,void:index} = e.target.dataset;
    if (e.target.dataset.bill !== undefined) bills.view(e.target,filtered[e.target.dataset.bill].id,Number(e.target.dataset.slot));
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
    downloadCsv('shop-ledger.csv',[['Date','Type','Category','Details','Paid by','Recipient','INR','Status','Models (qty x unit INR)','Bill photos'],
      ...filtered.map(r=>[r.day,r.kind,safe(r.category),safe(r.detail),safe(names[r.payer]),
        r.kind==='Repayment'?safe(names[1-r.payer]):'',(r.paise/100).toFixed(2),r.voided?'Void':'Active',
        safe((r.lines||[]).map(l=>l.model+' '+l.qty+' x '+(l.unit/100).toFixed(2)).join(' | ')),(r.photos||[]).length])]);
  };
  if (!isAdmin()) {
    $('ledgerAdd').replaceWith(document.createTextNode('View only'));
    $('ledgerRepay')?.remove();
    $('ldExport').classList.add('hidden');
    form.remove();
  }
  history();
}

async function ledgerJpeg(file) {
  const bitmap = await createImageBitmap(file).catch(()=>null);
  if (!bitmap) throw new Error('Cannot read this photo. Try a JPEG or PNG.');
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1,2400/Math.max(bitmap.width,bitmap.height));
    canvas.width = Math.max(1,Math.round(bitmap.width*scale));
    canvas.height = Math.max(1,Math.round(bitmap.height*scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle='white';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
    for (const q of [.92,.82,.72,.6,.48]) {
      const jpeg = canvas.toDataURL('image/jpeg',q).split(',')[1];
      if (jpeg && jpeg.length<=1700000) return jpeg;
    }
    throw new Error('Photo too large. Try a closer crop.');
  } finally { bitmap.close(); }
}

function ledgerBills(form,money,current) {
  const list=$('ldLines'), amount=$('ldAmount'), pics=$('ldPics'), input=$('ldFiles');
  const viewer=$('ldViewer'), img=viewer.querySelector('img');
  const status=$('ldScanStatus'),scanBtn=$('ldScan');
  let manual, subtotal, draft;
  function readLines() {
    return Array.from(list.children,row=>{
      const [model,qty,unit]=row.querySelectorAll('input');
      return {model:model.value.trim(),qty:Number(qty.value),unit:Math.round(Number(unit.value)*100)};
    });
  }
  function calculate() {
    subtotal=0;
    readLines().forEach(({qty,unit},i)=>{
      const value=qty*unit;
      list.children[i].querySelector('output').textContent=money(value);
      subtotal+=value;
    });
    $('ldSubtotal').classList.toggle('hidden',!list.children.length);
    $('ldSum').textContent='Models subtotal '+money(subtotal);
    if (!manual) amount.value=subtotal ? (subtotal/100).toFixed(2) : '';
    const delta=Math.round(Number(amount.value)*100)-subtotal;
    $('ldDiff').textContent=delta ? 'Bill adjustment '+money(delta) : '';
  }
  function add(l={model:'',qty:1}) {
    if (list.children.length>=100) return toast('Maximum 100 models per bill',true);
    const row=document.createElement('div');
    row.className='bill-line';
    row.innerHTML=`<label>Model or SKU<input required list="ldProducts" maxlength="120" placeholder="Type or select"></label>
      <label>Qty<input required type="number" min="1" max="1000000" step="1"></label>
      <label>Price per piece (₹)<input required type="number" min="0" max="100000000" step="0.01"></label>
      <output></output><button class="btn sm" type="button">Remove</button>`;
    const [model,qty,unit]=row.querySelectorAll('input');
    model.value=l.model; qty.value=l.qty; unit.value=l.unit==null?'':l.unit/100;
    row.querySelector('button').onclick=()=>{row.remove();calculate()};
    list.append(row);
    return model;
  }
  $('ldAddLine').onclick=()=>{const model=add();calculate();model?.focus()};
  list.oninput=calculate;
  amount.oninput=()=>{manual=true;calculate()};
  $('ldUse').onclick=()=>{manual=false;calculate()};
  viewer.onclose=()=>img.removeAttribute('src');
  function view(btn,id,slot,jpeg) {
    busy(btn,'Opening…',async()=>{
      const data=jpeg || (await api('ledgerPhoto',{id,slot})).jpeg;
      if (!current() || !viewer.isConnected) return;
      img.src='data:image/jpeg;base64,'+data;
      viewer.showModal();
    });
  }
  function render() {
    scanBtn.classList.toggle('hidden',!draft.photos.size || !!draft.loading);
    $('ldSkip').classList.toggle('hidden',!draft.scanning || !draft.loading);
    scanBtn.disabled=draft.loading;
    pics.replaceChildren();
    for (const [slot,jpeg] of draft.photos) {
      const wrap=document.createElement('div');
      wrap.innerHTML=`<button class="btn sm" type="button">View bill ${slot}</button> <button class="btn sm" type="button">Remove</button>`;
      wrap.firstChild.onclick=()=>view(wrap.firstChild,draft.id,slot,jpeg);
      wrap.lastChild.disabled=draft.loading;
      wrap.lastChild.onclick=()=>{
        if (!jpeg && !confirm('Remove this saved photo when you save the entry?')) return;
        draft.photos.delete(slot);
        status.textContent='Photo removed. Check the draft values before saving.';
        render();
      };
      pics.append(wrap);
    }
    input.disabled=draft.loading || draft.photos.size>=5;
    form.querySelector('.primary').disabled=draft.loading;
  }
  function snapshot() {
    return JSON.stringify([$('ldKind').value,$('ldDay').value,$('ldDetail').value,amount.value,readLines()]);
  }
  async function scan(d) {
    d.scanning=true;
    render();
    const before=snapshot();
    status.textContent='Reading your bill… You can still select who paid.';
    const photos=[];
    for (const [slot,jpeg] of d.photos) {
      photos.push(jpeg || (await api('ledgerPhoto',{id:d.id,slot})).jpeg);
    }
    if (draft!==d || !current()) return;
    const result=await api('ledgerScan',{photos});
    if (draft!==d || !current()) return;
    if (before!==snapshot()) {
      status.textContent='You changed the draft during the scan. Your changes were kept. Use Read bill again to retry.';
      return;
    }
    if (result.detail) $('ldDetail').value=result.detail;
    if (result.day) $('ldDay').value=result.day;
    else if (!d.id && $('ldDay').value===todayStr()) $('ldDay').value='';
    if (result.lines.length) {
      list.replaceChildren();
      result.lines.forEach(add);
    }
    if (result.total) amount.value=(result.total/100).toFixed(2);
    manual=!!amount.value;
    calculate();
    const mismatch=result.total && result.lines.length && result.total!==subtotal;
    status.textContent=['Review the scanned details before saving.',result.warning,
      mismatch?'The bill total differs from the model subtotal. Check discounts, taxes and delivery.':''].filter(Boolean).join(' ');
    d.last=snapshot();
  }
  function scanError(e) {
    status.textContent=e.message+' Your photos are still attached. Retry or fill in the details manually.';
  }
  $('ldSkip').onclick=()=>{
    draft={...draft,loading:false,scanning:false};
    status.textContent='Autofill skipped. Enter the details manually.';
    render();
  };
  scanBtn.onclick=async()=>{
    const d=draft;
    if (!confirm('Read all attached pages and replace the detected date, description, amount and model rows?')) return;
    d.loading=true;
    render();
    try { await scan(d); }
    catch(e) { if(draft===d) scanError(e); }
    finally { d.loading=false; d.scanning=false; if (draft===d) render(); }
  };
  input.onchange=async()=>{
    const files=Array.from(input.files), d=draft;
    if (!files.length) return;
    input.value='';
    if (files.length+d.photos.size>5) return toast('Up to five photos per entry',true);
    d.loading=true;
    render();
    try {
      for (const file of files) {
        const jpeg=await ledgerJpeg(file);
        if (draft!==d || !current()) return;
        let slot=1;
        while (d.photos.has(slot)) slot++;
        d.photos.set(slot,jpeg);
      }
      if ($('ldKind').value==='Purchase') {
        if (!d.id && ((!amount.value && !$('ldDetail').value && !list.children.length && $('ldDay').value===todayStr()) ||
            d.last===snapshot())) await scan(d);
        else status.textContent='Kept your existing details. Select Read bill again to replace them from the photos.';
      }
    } catch(e) { if (draft===d) scanError(e); }
    finally { d.loading=false; d.scanning=false; if (draft===d) render(); }
  };
  return {
    view,loading:()=>draft.loading,
    reset(row) {
      status.textContent='';
      draft={id:row?.id,original:row?.photos||[],photos:new Map((row?.photos||[]).map(n=>[n,null]))};
      manual=!!amount.value;
      list.replaceChildren();
      (row?.lines||[]).forEach(add);
      calculate();
      render();
    },
    values() {
      const photoChanges=[];
      for (const slot of draft.original) if (!draft.photos.has(slot)) photoChanges.push({slot,jpeg:null});
      for (const [slot,jpeg] of draft.photos) if (jpeg) photoChanges.push({slot,jpeg});
      return {lines:$('ldKind').value==='Repayment'?[]:readLines(),photoChanges};
    }
  };
}
