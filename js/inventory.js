/* PicklePOS - Inventory: items counted per piece.
   The owner switches "Count per piece" on for an item in Menu > Edit. From then on every saved order
   takes its pieces off the count (a saved tab or a sale); removing items from a tab or voiding puts them
   back. At 0 the item cannot be sold. This screen is for whoever does the restocking (logistics):
   what is running low, deliveries received, shelf counts, and a restock list to print or export. */
(function (POS) {
  'use strict';
  const U = POS.util, P = POS.print, S = POS.state;
  let el = null, filter = 'all', search = '';

  const onHand = (i) => +i.onHand || 0;
  const counted = () => S.items.filter((i) => i.perPiece && i.active !== false);
  // 'out' (0 or less), 'low' (at or below the restock level), 'ok'
  POS.stockLevel = (i) => (onHand(i) <= 0 ? 'out' : onHand(i) <= (+i.reorderAt || 0) ? 'low' : 'ok');
  POS.needsRestock = (i) => !!(i.perPiece && i.active !== false && POS.stockLevel(i) !== 'ok');

  // Every change to a count is written to the stock history (Menu > Stock History, Inventory > Stock History)
  POS.logStock = (item, delta, reason) => POS.db.put('stocklog', {
    id: U.uid(), itemId: item.id, name: item.name, delta: delta, after: onHand(item), reason: reason || '',
    ts: Date.now(), user: S.user ? S.user.name : ''
  });

  // Pieces per item on an order: saved tabs and paid sales hold pieces, voided orders do not
  function pieces(o) {
    const m = {};
    if (o && (o.status === 'open' || o.status === 'paid')) {
      o.lines.forEach((l) => { if (l.kind === 'item') m[l.itemId] = (m[l.itemId] || 0) + l.qty; });
    }
    return m;
  }
  const qtyOn = (o, itemId) => (o ? o.lines.reduce((a, l) => a + (l.kind === 'item' && l.itemId === itemId ? l.qty : 0), 0) : 0);

  // Pieces still free for the order on screen: the count, plus what this order already took when it was saved
  POS.stockLeft = function (item, cart) {
    if (!item || item.soldOut) return 0;
    if (!item.perPiece) return Infinity;
    const saved = cart && S.open.find((x) => x.id === cart.id);
    return onHand(item) + (saved ? qtyOn(saved, item.id) : 0) - (cart ? qtyOn(cart, item.id) : 0);
  };

  // Called by POS.saveOrder: takes the difference between the saved order before and after off the counts
  POS.inventoryAfterSave = async function (prev, o) {
    const before = pieces(prev), after = pieces(o);
    const low = [];
    for (const id of Object.keys(Object.assign({}, before, after))) {
      const item = POS.itemById(id);
      if (!item || !item.perPiece) continue;
      const d = (after[id] || 0) - (before[id] || 0);
      if (!d) continue;
      const wasOk = POS.stockLevel(item) === 'ok';
      item.onHand = onHand(item) - d;
      await POS.db.put('items', item);
      await POS.logStock(item, -d, (o.status === 'void' ? 'Void' : d < 0 ? 'Taken off' : o.status === 'paid' ? 'Sale' : 'Tab') + ' #' + o.no);
      if (wasOk && POS.stockLevel(item) !== 'ok') low.push(item);
    }
    if (low.length) {
      U.toast('Running low: ' + low.map((i) => i.name + ' (' + Math.max(0, onHand(i)) + ' left)').join(', ') + '. See Inventory.', 'warn');
    }
    if (el && S.view === 'inventory') draw();
  };

  /* ---------- the screen ---------- */
  POS.views.inventory = {
    render: function (root) {
      el = U.h('<div class="page"><div class="page-head"><h2>Inventory</h2><span class="k-counts" id="iv-counts"></span>' +
        '<button class="btn" id="iv-log">Stock History</button><button class="btn" id="iv-csv">Export (CSV)</button>' +
        '<button class="btn primary" id="iv-list">Restock List</button></div>' +
        '<div class="iv-bar"><div class="seg" id="iv-filter"><button type="button" data-f="all">All counted items</button>' +
        '<button type="button" data-f="low">To restock</button></div>' +
        '<div class="search-wrap sk-search"><svg class="search-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
        '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4-4"/></svg><input type="text" class="search" id="iv-q" placeholder="Search items..."></div></div>' +
        '<div id="iv-body"></div></div>');
      root.appendChild(el);
      const q = U.$('#iv-q', el);
      q.value = search;
      q.oninput = () => { search = q.value; draw(); };
      U.$$('#iv-filter button', el).forEach((b) => { b.onclick = () => { filter = b.getAttribute('data-f'); draw(); }; });
      U.$('#iv-log', el).onclick = () => POS.stockLogModal();
      U.$('#iv-csv', el).onclick = exportCsv;
      U.$('#iv-list', el).onclick = restockList;
      U.$('#iv-body', el).onclick = (e) => {
        const b = e.target.closest('[data-a]');
        if (!b) return;
        const a = b.getAttribute('data-a');
        if (a === 'menu') return POS.go('menu');
        const item = POS.itemById(b.closest('[data-id]').getAttribute('data-id'));
        if (!item) return;
        if (a === 'recv') receive(item);
        if (a === 'count') countItem(item);
      };
      draw();
    },
    refresh: function () { if (el) draw(); },
    destroy: function () { el = null; }
  };

  const TAG = { ok: '<span class="tag paid">OK</span>', low: '<span class="tag open">LOW</span>', out: '<span class="tag void">OUT</span>' };

  function draw() {
    const all = counted();
    const nLow = all.filter((i) => POS.stockLevel(i) === 'low').length, nOut = all.filter((i) => POS.stockLevel(i) === 'out').length;
    U.$('#iv-counts', el).innerHTML = '<span class="k-count ready"><b>' + (all.length - nLow - nOut) + '</b> OK</span>' +
      '<span class="k-count preparing"><b>' + nLow + '</b> low</span><span class="k-count out"><b>' + nOut + '</b> out</span>';
    U.$$('#iv-filter button', el).forEach((b) => b.classList.toggle('on', b.getAttribute('data-f') === filter));
    const order = {};
    S.categories.forEach((c, i) => { order[c.id] = i; });
    const rank = { out: 0, low: 1, ok: 2 };
    const qq = search.trim().toLowerCase();
    const list = all.filter((i) => (filter !== 'low' || POS.needsRestock(i)) && (!qq || i.name.toLowerCase().indexOf(qq) >= 0))
      .sort((a, b) => (filter === 'low' ? rank[POS.stockLevel(a)] - rank[POS.stockLevel(b)] : 0) ||
        (order[a.categoryId] - order[b.categoryId]) || a.name.localeCompare(b.name));
    const body = U.$('#iv-body', el);
    if (!all.length) {
      body.innerHTML = '<div class="empty big-empty"><span class="logo-ball float"></span><b>No items are counted yet</b><span>' +
        (POS.can('menu') ? 'Open <b>Menu</b>, press <b>Edit</b> on an item (bottled drinks, balls...) and switch on <b>Count per piece</b>.' +
          '<br><button class="btn primary" data-a="menu" style="margin-top:12px">Go to Menu</button>' :
          'Ask the owner to switch on <b>Count per piece</b> for items in Menu.') + '</span></div>';
      return;
    }
    if (!list.length) {
      body.innerHTML = '<div class="empty">' + (filter === 'low' && !qq ? 'Nothing to restock. Everything is above its restock level.' : 'No items found.') + '</div>';
      return;
    }
    body.innerHTML = '<table class="tbl iv-tbl"><thead><tr><th>Item</th><th class="right">On hand</th><th class="right">Restock at</th>' +
      '<th>Status</th><th></th></tr></thead><tbody>' + list.map((i) => {
      const lv = POS.stockLevel(i), cat = POS.catById(i.categoryId);
      return '<tr data-id="' + i.id + '"' + (lv !== 'ok' ? ' class="low-row"' : '') + '><td><div class="iv-item"><span class="iv-ph ph">' + POS.photoHTML(i) +
        '</span><span><b>' + U.esc(i.name) + '</b><small>' + U.esc(cat ? cat.name : '') + (i.soldOut ? ' &middot; marked out of stock' : '') + '</small></span></div></td>' +
        '<td class="right iv-n ' + lv + '">' + onHand(i) + '</td><td class="right">' + (+i.reorderAt || 0) + '</td><td>' + TAG[lv] + '</td>' +
        '<td class="right iv-btns"><button class="btn sm primary" data-a="recv">+ Receive</button> <button class="btn sm" data-a="count">Count</button></td></tr>';
    }).join('') + '</tbody></table>';
  }

  async function changed(item) {
    await POS.db.put('items', item);
    POS.updateBadges();
    draw();
  }

  // A delivery arrived: add pieces
  function receive(item) {
    const body = U.h('<div><p><b></b> &middot; on hand now: <b>' + onHand(item) + ' pcs</b></p>' +
      '<label class="f">Pieces received<input id="rc-n" type="number" min="1" step="1" inputmode="numeric" autofocus></label>' +
      '<label class="f">Note (optional)<input id="rc-note" type="text" placeholder="e.g. supplier, delivery receipt no."></label></div>');
    U.$('b', body).textContent = item.name;
    U.modal({
      title: 'Receive stock', body: body, cls: 'small', enterButton: 'rc-ok',
      buttons: [{ label: 'Cancel' }, {
        id: 'rc-ok', label: 'Add to Stock', cls: 'primary', onClick: async () => {
          const n = Math.floor(+U.$('#rc-n', body).value);
          if (!(n >= 1)) { U.toast('Enter how many pieces arrived', 'error'); return false; }
          const note = U.$('#rc-note', body).value.trim();
          item.onHand = onHand(item) + n;
          await POS.logStock(item, n, 'Received' + (note ? ': ' + note : ''));
          await changed(item);
          U.toast(item.name + ': +' + n + ', now ' + item.onHand + ' pcs', 'ok');
        }
      }]
    });
  }

  // Shelf count: set the real number (and the restock level)
  function countItem(item) {
    const body = U.h('<div><p><b></b> &middot; PicklePOS count: <b>' + onHand(item) + ' pcs</b>. Count what is really on the shelf and enter it.</p>' +
      '<div class="row2"><label class="f">Pieces counted<input id="ct-n" type="number" min="0" step="1" inputmode="numeric" autofocus></label>' +
      '<label class="f">Restock when down to<input id="ct-re" type="number" min="0" step="1" inputmode="numeric"></label></div>' +
      '<label class="f">Reason if the count is different<input id="ct-why" type="text" placeholder="e.g. weekly count, damaged, expired, given free"></label></div>');
    U.$('b', body).textContent = item.name;
    U.$('#ct-n', body).value = onHand(item);
    U.$('#ct-re', body).value = +item.reorderAt || 0;
    U.modal({
      title: 'Count stock', body: body, cls: 'small', enterButton: 'ct-ok',
      buttons: [{ label: 'Cancel' }, {
        id: 'ct-ok', label: 'Save Count', cls: 'primary', onClick: async () => {
          const n = Math.floor(+U.$('#ct-n', body).value), re = Math.floor(+U.$('#ct-re', body).value);
          if (U.$('#ct-n', body).value === '' || !(n >= 0)) { U.toast('Enter the number of pieces counted', 'error'); return false; }
          if (!(re >= 0)) { U.toast('Enter when to restock (0 or more)', 'error'); return false; }
          const why = U.$('#ct-why', body).value.trim();
          const d = n - onHand(item);
          item.onHand = n;
          item.reorderAt = re;
          if (d) await POS.logStock(item, d, 'Count' + (why ? ': ' + why : ''));
          await changed(item);
          U.toast(item.name + ': ' + n + ' pcs' + (d ? ' (' + (d > 0 ? '+' : '') + d + ')' : ', count matches'), 'ok');
        }
      }]
    });
  }

  // What to buy: everything at or below its restock level
  function restockList() {
    const rank = { out: 0, low: 1 };
    const items = counted().filter(POS.needsRestock)
      .sort((a, b) => (rank[POS.stockLevel(a)] - rank[POS.stockLevel(b)]) || a.name.localeCompare(b.name));
    const body = items.length ? '<table class="tbl"><thead><tr><th>Item</th><th>Category</th><th class="right">On hand</th><th class="right">Restock at</th></tr></thead><tbody>' +
      items.map((i) => '<tr><td>' + U.esc(i.name) + '</td><td>' + U.esc((POS.catById(i.categoryId) || {}).name || '') + '</td><td class="right iv-n ' +
        POS.stockLevel(i) + '">' + onHand(i) + '</td><td class="right">' + (+i.reorderAt || 0) + '</td></tr>').join('') + '</tbody></table>' :
      '<p class="muted">Nothing to restock. Everything is above its restock level.</p>';
    U.modal({
      title: 'Restock List', body: body, cls: 'wide',
      buttons: [{
        label: 'Print', onClick: () => {
          const row = (a, b) => '<div class="row"><span>' + a + '</span><span>' + b + '</span></div>';
          P.send(P.header(S.settings) + '<div class="c b">RESTOCK LIST</div><div class="c sm">' + U.fmtDT(Date.now()) + '</div><hr>' +
            (items.length ? items.map((i) => row('[ ] ' + U.esc(i.name), onHand(i) + ' left')).join('') +
              '<hr><div class="sm">Restock level per item is set in Inventory &gt; Count.</div>' : '<div>Nothing to restock.</div>'), 'restock list');
          return false;
        }
      }, { label: 'Close', cls: 'primary' }]
    });
  }

  function exportCsv() {
    const rows = [['Item', 'Category', 'On hand', 'Restock at', 'Status', 'Price']];
    counted().sort((a, b) => a.name.localeCompare(b.name)).forEach((i) => {
      rows.push([i.name, (POS.catById(i.categoryId) || {}).name || '', onHand(i), +i.reorderAt || 0,
        { ok: 'OK', low: 'Low', out: 'Out' }[POS.stockLevel(i)], i.price]);
    });
    U.download('PicklePOS-inventory-' + U.dayKey() + '.csv', '\uFEFF' + U.csv(rows), 'text/csv');
    U.toast('Saved to your Downloads folder (opens in Excel)', 'ok');
  }
})(window.POS);
