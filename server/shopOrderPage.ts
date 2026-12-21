/*
 * The shop's order page (/o/<token>): one small self-contained HTML file, no framework, so it opens
 * fast on a basic phone over mobile data. It reads /o/<token>/data and posts to /o/<token>/order.
 */

const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f4f5f7;color:#1f2933;font-size:15px;padding-bottom:96px}
header{background:#0E5530;color:#fff;padding:16px 16px 14px}
header .brand{font-size:12px;opacity:.8;letter-spacing:.04em}
header h1{font-size:19px;font-weight:700;margin-top:2px}
header .sub{font-size:12.5px;opacity:.85;margin-top:3px}
.wrap{max-width:640px;margin:0 auto;padding:12px}
.notice{background:#fff7e6;border:1px solid #f5d48a;color:#7a5300;border-radius:10px;padding:10px 12px;font-size:13px;margin-bottom:10px}
.quick{display:flex;gap:8px;margin-bottom:10px}
.btn{border:0;border-radius:10px;padding:11px 14px;font-size:14.5px;font-weight:600;cursor:pointer}
.btn.primary{background:#0E5530;color:#fff}
.btn.light{background:#fff;color:#0E5530;border:1px solid #cfd8d3}
.btn:disabled{opacity:.5}
.tabs{display:flex;background:#e4e8ec;border-radius:10px;padding:3px;margin-bottom:10px}
.tabs button{flex:1;border:0;background:none;padding:9px;border-radius:8px;font-weight:600;font-size:14px;color:#52606d}
.tabs button.on{background:#fff;color:#0E5530;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.search{width:100%;border:1px solid #cfd8d3;border-radius:10px;padding:11px 12px;font-size:15px;margin-bottom:10px;background:#fff}
.item{background:#fff;border-radius:12px;padding:12px;margin-bottom:8px;display:flex;align-items:center;gap:10px;border:1px solid #e6e9ec}
.item.in{border-color:#0E5530;box-shadow:inset 3px 0 0 #0E5530}
.item .info{flex:1;min-width:0}
.item .name{font-weight:600;line-height:1.25}
.item .meta{font-size:12.5px;color:#616e7c;margin-top:3px}
.item .meta b{color:#1f2933}
.item .tier{font-size:12px;color:#0E5530;margin-top:2px}
.item .out{color:#b42318;font-weight:600}
.step{display:flex;align-items:center;gap:4px}
.step button{width:36px;height:36px;border-radius:9px;border:1px solid #cfd8d3;background:#fff;font-size:20px;line-height:1;color:#0E5530}
.step input{width:52px;height:36px;text-align:center;border:1px solid #cfd8d3;border-radius:9px;font-size:15px;font-weight:600}
.empty{text-align:center;color:#616e7c;padding:30px 10px;font-size:14px}
h2{font-size:14px;color:#52606d;margin:18px 2px 8px;text-transform:uppercase;letter-spacing:.04em}
.recent{background:#fff;border-radius:12px;border:1px solid #e6e9ec}
.recent div{padding:10px 12px;border-bottom:1px solid #eef0f2;font-size:13.5px;display:flex;justify-content:space-between;gap:8px}
.recent div:last-child{border:0}
.recent small{color:#616e7c;display:block;margin-top:2px}
.bar{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #dde2e6;padding:10px 12px;box-shadow:0 -2px 10px rgba(0,0,0,.06)}
.bar .in{max-width:640px;margin:0 auto;display:flex;align-items:center;gap:10px}
.bar .tot{flex:1;font-size:13px;color:#616e7c}
.bar .tot b{display:block;font-size:18px;color:#1f2933}
.sheet{position:fixed;inset:0;background:rgba(15,23,42,.45);display:none;align-items:flex-end;justify-content:center;z-index:5}
.sheet.open{display:flex}
.sheet .box{background:#fff;width:100%;max-width:640px;border-radius:16px 16px 0 0;max-height:92vh;overflow:auto;padding:16px}
.sheet h3{font-size:17px;margin-bottom:10px}
.line{display:flex;justify-content:space-between;gap:8px;padding:7px 0;border-bottom:1px solid #eef0f2;font-size:14px}
.sum{display:flex;justify-content:space-between;padding:4px 0;font-size:14px}
.sum.big{font-size:17px;font-weight:700;padding-top:8px}
.pay{display:flex;gap:6px;margin:12px 0 8px}
.pay label{flex:1;border:1px solid #cfd8d3;border-radius:10px;padding:10px 6px;text-align:center;font-size:13.5px;font-weight:600}
.pay input{display:none}
.pay label.on{border-color:#0E5530;background:#eaf4ee;color:#0E5530}
textarea{width:100%;border:1px solid #cfd8d3;border-radius:10px;padding:10px;font:inherit;font-size:14px;min-height:60px}
.err{color:#b42318;font-size:13.5px;margin:8px 0}
.done{text-align:center;padding:40px 16px}
.done .tick{width:64px;height:64px;border-radius:50%;background:#0E5530;color:#fff;font-size:36px;line-height:64px;margin:0 auto 14px}
.done h2{text-transform:none;letter-spacing:0;font-size:20px;color:#1f2933}
.done p{color:#52606d;margin:8px 0 20px;line-height:1.45}
`;

const JS = `
(function(){
var base = location.pathname.replace(/\\/+$/,'');
var key = 'wc-cart:' + base;
var ml = document.createElement('link'); ml.rel = 'manifest'; ml.href = base + '/manifest.webmanifest'; document.head.appendChild(ml);
var D = null, cart = {}, tab = 'usual', q = '', pay = 'CASH';
try { cart = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch(e) { cart = {}; }
var $ = function(id){ return document.getElementById(id); };
var esc = function(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); };
var rs = function(n){ return 'Rs. ' + Number(n || 0).toLocaleString('en-LK', {minimumFractionDigits: 2, maximumFractionDigits: 2}); };
var day = function(d){ return new Date(d).toLocaleDateString('en-GB', {day:'numeric', month:'short'}); };
function save(){ try { localStorage.setItem(key, JSON.stringify(cart)); } catch(e){} }
function product(id){ for (var i=0;i<D.products.length;i++) if (D.products[i].id===id) return D.products[i]; return null; }
function priceFor(p, qty){ var best = p.price, bestMin = 0; (p.tiers||[]).forEach(function(t){ if (qty >= t.minQty && t.minQty > bestMin){ best = t.unitPrice; bestMin = t.minQty; } }); return best; }
function lines(){ return Object.keys(cart).map(function(id){ var p = product(id); return p && cart[id] > 0 ? {p:p, qty:cart[id], price:priceFor(p, cart[id])} : null; }).filter(Boolean); }
function totals(){ var sub = 0, units = 0; lines().forEach(function(l){ sub += l.price*l.qty; units += l.qty; }); var disc = sub * (D.shop.discountPercentage||0) / 100; return {sub:sub, disc:disc, total:sub-disc, units:units, count:lines().length}; }

function load(){
  fetch(base + '/data', {cache:'no-store'}).then(function(r){ return r.json().then(function(j){ return {ok:r.ok, j:j}; }); }).then(function(res){
    if (!res.ok) return fail(res.j.error || 'This link does not work.');
    D = res.j;
    $('brand').textContent = D.brand + (D.distributor.name ? ' · ' + D.distributor.name : '');
    $('shop').textContent = D.shop.name;
    $('sub').textContent = (D.shop.route ? D.shop.route + ' · ' : '') + 'Order online, delivered by our lorry';
    document.title = 'Order · ' + D.shop.name;
    Object.keys(cart).forEach(function(id){ if (!product(id)) delete cart[id]; });
    if (!D.usual.length) tab = 'all';
    render();
  }).catch(function(){ fail('No connection. Check your mobile data and try again.'); });
}
function fail(msg){ $('app').innerHTML = '<div class="done"><h2>Cannot open the order page</h2><p>' + esc(msg) + '</p><button class="btn primary" onclick="location.reload()">Try again</button></div>'; $('bar').style.display='none'; }

function itemRow(p, hint){
  var qty = cart[p.id] || 0, price = priceFor(p, Math.max(qty,1));
  var tiers = (p.tiers||[]).map(function(t){ return t.minQty + '+ ' + rs(t.unitPrice); }).join(' · ');
  var stock = p.available > 0 ? p.available + ' ' + esc(p.unit) + ' available' : '<span class="out">Out of stock</span>';
  return '<div class="item' + (qty ? ' in' : '') + '">' +
    '<div class="info"><div class="name">' + esc(p.name) + '</div>' +
    '<div class="meta"><b>' + rs(price) + '</b> / ' + esc(p.unit) + ' · ' + stock + '</div>' +
    (tiers ? '<div class="tier">Bulk price: ' + tiers + '</div>' : '') +
    (hint ? '<div class="meta">' + hint + '</div>' : '') + '</div>' +
    '<div class="step"><button data-dec="' + p.id + '" aria-label="Less">−</button>' +
    '<input inputmode="numeric" data-qty="' + p.id + '" value="' + (qty || '') + '" placeholder="0" aria-label="Quantity">' +
    '<button data-inc="' + p.id + '" aria-label="More">+</button></div></div>';
}

function render(){
  var h = '';
  if (D.shop.cashOnly) h += '<div class="notice">Your account is on cash only for now. Orders are paid in cash on delivery.</div>';
  var lastOk = D.lastOrder && D.lastOrder.items.length;
  h += '<div class="quick">' + (lastOk ? '<button class="btn light" id="repeat" style="flex:1">↻ Repeat last order <small style="font-weight:400">(' + day(D.lastOrder.at) + ')</small></button>' : '') +
       (Object.keys(cart).length ? '<button class="btn light" id="clear">Clear</button>' : '') + '</div>';
  h += '<div class="tabs"><button data-tab="usual" class="' + (tab==='usual'?'on':'') + '">My usual items</button><button data-tab="all" class="' + (tab==='all'?'on':'') + '">All items</button></div>';
  if (tab === 'all') h += '<input class="search" id="q" placeholder="Search items" value="' + esc(q) + '">';
  h += '<div id="list">' + listHtml() + '</div>';
  if (D.recent.length) {
    h += '<h2>Your recent orders</h2><div class="recent">' + D.recent.map(function(r){
      return '<div><span>' + esc(r.number) + '<small>' + day(r.at) + ' · ' + r.units + ' units' + (r.lorry ? ' · ' + esc(r.lorry) : '') + '</small></span><span style="text-align:right">' + rs(r.total) + '<small>' + esc(r.statusText) + '</small></span></div>';
    }).join('') + '</div>';
  }
  if (D.distributor.phone) h += '<p style="text-align:center;color:#616e7c;font-size:13px;margin:18px 0 4px">Questions? Call <a href="tel:' + esc(D.distributor.phone) + '" style="color:#0E5530;font-weight:600">' + esc(D.distributor.phone) + '</a></p>';
  $('app').innerHTML = h;
  bar();
}

function listHtml(){
  var list = '';
  if (tab === 'usual') {
    D.usual.forEach(function(u){ var p = product(u.productId); if (p) list += itemRow(p, 'Last time: ' + u.lastQty + ' ' + esc(p.unit) + ' · on ' + u.bills + ' of your bills'); });
    if (!list) list = '<div class="empty">No usual items yet. Pick from All items.</div>';
  } else {
    var s = q.trim().toLowerCase();
    D.products.filter(function(p){ return !s || (p.name + ' ' + p.sku + ' ' + p.category).toLowerCase().indexOf(s) >= 0; }).forEach(function(p){ list += itemRow(p); });
    if (!list) list = '<div class="empty">No items match.</div>';
  }
  return list;
}

function bar(){
  var t = totals();
  $('bar').style.display = 'block';
  $('tot').innerHTML = t.count ? t.count + ' item' + (t.count>1?'s':'') + ', ' + t.units + ' units<b>' + rs(t.total) + '</b>' : 'Nothing added yet<b>' + rs(0) + '</b>';
  $('review').disabled = !t.count;
}

function setQty(id, n){
  n = Math.max(0, Math.min(10000, Math.floor(Number(n) || 0)));
  if (n) cart[id] = n; else delete cart[id];
  save();
}

document.addEventListener('click', function(e){
  var t = e.target.closest('button'); if (!t || !D) return;
  if (t.dataset.inc) { setQty(t.dataset.inc, (cart[t.dataset.inc]||0) + 1); render(); }
  else if (t.dataset.dec) { setQty(t.dataset.dec, (cart[t.dataset.dec]||0) - 1); render(); }
  else if (t.dataset.tab) { tab = t.dataset.tab; render(); }
  else if (t.id === 'repeat') { cart = {}; D.lastOrder.items.forEach(function(i){ cart[i.productId] = (cart[i.productId]||0) + i.quantity; }); save(); tab = 'usual'; render(); review(); }
  else if (t.id === 'clear') { cart = {}; save(); render(); }
  else if (t.id === 'review') review();
  else if (t.id === 'close') $('sheet').classList.remove('open');
  else if (t.id === 'place') place();
});
document.addEventListener('change', function(e){
  if (e.target.dataset && e.target.dataset.qty) { setQty(e.target.dataset.qty, e.target.value); render(); }
  if (e.target.name === 'pay') { pay = e.target.value; review(); }
});
document.addEventListener('input', function(e){
  if (e.target.id === 'q') { q = e.target.value; $('list').innerHTML = listHtml(); }
});

function review(){
  var t = totals(), ls = lines();
  if (!ls.length) return;
  var opts = D.shop.cashOnly ? [['CASH','Cash on delivery']] : [['CASH','Cash'],['CREDIT','Credit'],['CHEQUE','Cheque']];
  if (D.shop.cashOnly) pay = 'CASH';
  var h = '<h3>Check your order</h3>' + ls.map(function(l){
    return '<div class="line"><span>' + esc(l.p.name) + '<br><small style="color:#616e7c">' + l.qty + ' ' + esc(l.p.unit) + ' × ' + rs(l.price) + (l.qty > l.p.available ? ' · <span class="out">only ' + l.p.available + ' available</span>' : '') + '</small></span><b>' + rs(l.price*l.qty) + '</b></div>';
  }).join('');
  h += '<div style="margin-top:8px">';
  if (t.disc > 0) h += '<div class="sum"><span>Subtotal</span><span>' + rs(t.sub) + '</span></div><div class="sum"><span>Your discount (' + D.shop.discountPercentage + '%)</span><span>− ' + rs(t.disc) + '</span></div>';
  h += '<div class="sum big"><span>Total</span><span>' + rs(t.total) + '</span></div></div>';
  h += '<div class="pay">' + opts.map(function(o){ return '<label class="' + (pay===o[0]?'on':'') + '"><input type="radio" name="pay" value="' + o[0] + '"' + (pay===o[0]?' checked':'') + '>' + o[1] + '</label>'; }).join('') + '</div>';
  h += '<textarea id="note" maxlength="300" placeholder="Note for the office (optional)">' + esc(($('note')||{}).value || '') + '</textarea>';
  h += '<div class="err" id="err"></div>';
  h += '<p style="font-size:12.5px;color:#616e7c;margin:6px 0 12px">Prices are final when the lorry delivers. We keep the stock for you once you place the order.</p>';
  h += '<div style="display:flex;gap:8px"><button class="btn light" id="close">Back</button><button class="btn primary" id="place" style="flex:1">Place order · ' + rs(t.total) + '</button></div>';
  $('sheetBox').innerHTML = h;
  $('sheet').classList.add('open');
}

function place(){
  var b = $('place'); b.disabled = true; b.textContent = 'Sending…';
  var body = { items: lines().map(function(l){ return {productId:l.p.id, quantity:l.qty}; }), paymentMethod: pay, notes: ($('note')||{}).value || '' };
  fetch(base + '/order', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)})
  .then(function(r){ return r.json().then(function(j){ return {ok:r.ok, j:j}; }); })
  .then(function(res){
    if (!res.ok) {
      var msg = esc(res.j.error || 'Could not place the order.');
      if (res.j.shortfalls) msg += ' ' + res.j.shortfalls.map(function(s){ return esc(s.name) + ': ' + s.available + ' available'; }).join(', ') + '.';
      $('err').innerHTML = msg; b.disabled = false; b.textContent = 'Try again';
      return;
    }
    cart = {}; save();
    $('sheet').classList.remove('open'); $('bar').style.display = 'none';
    $('app').innerHTML = '<div class="done"><div class="tick">✓</div><h2>Order received</h2><p>Order <b>' + esc(res.j.number) + '</b><br>' + res.j.units + ' units · ' + rs(res.j.total) + '<br>' +
      (res.j.lorry ? 'It will come on lorry ' + esc(res.j.lorry) + '.' : 'The office will put it on a lorry.') + '</p><button class="btn primary" onclick="location.reload()">Back to items</button></div>';
    window.scrollTo(0,0);
  }).catch(function(){ $('err').textContent = 'No connection. Your items are kept; try again.'; b.disabled = false; b.textContent = 'Try again'; });
}

load();
})();
`;

export function shopOrderPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#0E5530">
<title>Order</title>
<link rel="icon" href="/wasthra-emblem.png">
<link rel="apple-touch-icon" href="/wasthra-emblem.png">
<style>${CSS}</style>
</head>
<body>
<header><div class="brand" id="brand"></div><h1 id="shop">Loading…</h1><div class="sub" id="sub"></div></header>
<div class="wrap" id="app"><div class="empty">Loading items…</div></div>
<div class="bar" id="bar" style="display:none"><div class="in"><div class="tot" id="tot"></div><button class="btn primary" id="review">Review order</button></div></div>
<div class="sheet" id="sheet"><div class="box" id="sheetBox"></div></div>
<script>${JS}</script>
</body>
</html>`;
}
