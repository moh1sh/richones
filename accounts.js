// Accounts, loans, net worth and the Home dashboard. Loads after app.js and
// reuses globals from app.js and chat.js (store, saveStore, fmtMoney, monthEnd, ...).

const ACCOUNT_TYPES = {
  bank: { label: "Bank account", group: "Cash", kind: "asset" },
  cash: { label: "Cash / wallet", group: "Cash", kind: "asset" },
  investment: { label: "Investments", group: "Investments", kind: "asset" },
  crypto: { label: "Crypto", group: "Crypto", kind: "asset" },
  property: { label: "Property", group: "Properties", kind: "asset" },
  vehicle: { label: "Vehicle", group: "Vehicles", kind: "asset" },
  other_asset: { label: "Other asset", group: "Other Assets", kind: "asset" },
  credit_card: { label: "Credit card", group: "Credit Cards", kind: "liability" },
  loan: { label: "Loan", group: "Loans", kind: "liability" },
  other_liability: { label: "Other liability", group: "Other Liabilities", kind: "liability" },
};
const ACCOUNT_GROUPS = ["Cash", "Investments", "Crypto", "Properties", "Vehicles", "Other Assets", "Credit Cards", "Loans", "Other Liabilities"];
const GROUP_COLORS = {
  Cash: "#16a34a", Investments: "#4361ee", Crypto: "#f59e0b", Properties: "#0ea5e9", Vehicles: "#8b5cf6",
  "Other Assets": "#64748b", "Credit Cards": "#e11d48", Loans: "#f97316", "Other Liabilities": "#9ca3af",
};

function ensureAccountStore() {
  store.accounts = store.accounts || [];
  store.valuations = store.valuations || [];
  store.transfers = store.transfers || [];
}
ensureAccountStore();

function accountTypeInfo(a) { return ACCOUNT_TYPES[a.type] || ACCOUNT_TYPES.other_asset; }
function accountKind(a) { return accountTypeInfo(a).kind; }
function accountGroup(a) { return accountTypeInfo(a).group; }
function isLiability(a) { return accountKind(a) === "liability"; }
function activeAccounts() { return store.accounts.filter((a) => !a.archived); }
function accountById(id) { return store.accounts.find((a) => a.id === id); }

function addMonths(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12), nm = (total % 12) + 1;
  const dd = Math.min(d, daysInMonth(ny, nm));
  return `${ny}-${String(nm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
}

// ---------- loans ----------

function loanEmi(principal, annualRate, months) {
  if (!principal || !months) return 0;
  const r = annualRate / 1200;
  if (!r) return principal / months;
  return (principal * r * Math.pow(1 + r, months)) / (Math.pow(1 + r, months) - 1);
}

function loanPrepayments(account, opts = {}) {
  const list = store.transfers.filter((t) => t.toId === account.id).map((t) => ({ date: t.date, amount: Number(t.amount) || 0 }));
  if (opts.lumpSum && opts.lumpSumDate) list.push({ date: opts.lumpSumDate, amount: Number(opts.lumpSum) });
  return list;
}

// A missing or non-positive EMI falls back to the computed one.
function loanEmiOf(loan) {
  return Number(loan.emi) > 0 ? Number(loan.emi) : loanEmi(loan.principal, loan.rate, loan.tenureMonths);
}

// Month-by-month simulation so prepayments shorten the tenure at the same EMI.
// Prepayments made during a period reduce the balance before that period's EMI.
function loanSchedule(account, opts = {}) {
  const loan = account.loan;
  if (!loan || !loan.principal) return [];
  const r = (Number(loan.rate) || 0) / 1200;
  const emi = loanEmiOf(loan);
  const extraMonthly = Number(opts.extraMonthly) || 0;
  const prepay = loanPrepayments(account, opts);
  const today = todayStr();
  const rows = [];
  let bal = Number(loan.principal);
  let prev = dateAdd(loan.startDate, -1);
  for (let i = 1; i <= 600 && bal > 0.5; i++) {
    const date = addMonths(loan.startDate, i);
    const pre = Math.min(bal, prepay.filter((p) => p.date > prev && p.date <= date).reduce((s, p) => s + p.amount, 0));
    bal -= pre;
    prev = date;
    if (bal <= 0.5) {
      rows.push({ n: i, date, payment: 0, interest: 0, principal: 0, prepayment: pre, balance: 0 });
      break;
    }
    if (emi <= 0) break;
    // An EMI that doesn't cover interest pays interest only; the balance stays put.
    const interest = Math.min(bal * r, emi);
    const principalPart = Math.min(bal, emi - interest);
    bal -= principalPart;
    const extra = date > today ? Math.min(bal, extraMonthly) : 0;
    bal -= extra;
    rows.push({ n: i, date, payment: principalPart + interest, interest, principal: principalPart, prepayment: pre + extra, balance: Math.max(0, bal) });
  }
  return rows;
}

// Schedule balance on `date`, less prepayments made since the last EMI.
function loanBalanceOn(account, date, rows = loanSchedule(account)) {
  if (date < account.loan.startDate) return 0;
  const past = rows.filter((x) => x.date <= date);
  const last = past.length ? past[past.length - 1] : null;
  const from = last ? last.date : dateAdd(account.loan.startDate, -1);
  const pending = loanPrepayments(account).filter((p) => p.date > from && p.date <= date).reduce((s, p) => s + p.amount, 0);
  return Math.max(0, (last ? last.balance : Number(account.loan.principal)) - pending);
}

function loanSummary(account, opts) {
  const rows = loanSchedule(account, opts);
  const today = todayStr();
  const past = rows.filter((x) => x.date <= today);
  const outstanding = rows.length ? loanBalanceOn(account, today, rows) : 0;
  const sum = (list, k) => list.reduce((s, x) => s + x[k], 0);
  // An EMI that never reduces principal hits the 600-month cap without paying off.
  const paysOff = rows.length > 0 && rows[rows.length - 1].balance <= 0.5;
  return {
    emi: loanEmiOf(account.loan),
    outstanding,
    principal: Number(account.loan.principal),
    paidCount: past.filter((x) => x.payment > 0).length,
    remainingCount: rows.filter((x) => x.date > today && x.payment > 0).length,
    interestPaid: sum(past, "interest"),
    interestRemaining: sum(rows.filter((x) => x.date > today), "interest"),
    totalInterest: sum(rows, "interest"),
    paysOff,
    payoffDate: paysOff ? rows[rows.length - 1].date : null,
    lastEmi: paysOff ? rows.filter((x) => x.payment > 0).pop() || null : null,
    nextDue: (rows.find((x) => x.date > today && x.payment > 0) || {}).date || null,
    rows,
  };
}

// ---------- balances ----------

// Balance on `date`: the latest manual valuation on or before it, rolled forward
// with linked income/expenses and transfers. Liabilities are amounts owed.
function accountBalance(account, date = todayStr()) {
  if (account.type === "loan" && account.loan && account.loan.principal) {
    return loanBalanceOn(account, date);
  }
  const vals = store.valuations.filter((v) => v.accountId === account.id).sort((a, b) => (a.date < b.date ? -1 : 1));
  const anchor = [...vals].reverse().find((v) => v.date <= date);
  if (!anchor && vals.length && date < vals[0].date) return 0;
  const from = anchor ? anchor.date : "0000-01-01";
  let bal = anchor ? Number(anchor.balance) : 0;
  // Same-day entries count only if they were added after the balance was set.
  const inWindow = (x) => x.date <= date && (x.date > from ||
    (anchor && x.date === from && anchor.at && x.createdAt && x.createdAt > anchor.at));
  const sign = isLiability(account) ? -1 : 1;
  store.income.forEach((x) => { if (x.accountId === account.id && inWindow(x)) bal += sign * x.amount; });
  store.expenses.forEach((x) => { if (x.accountId === account.id && inWindow(x)) bal -= sign * x.amount; });
  store.emiPayments.forEach((x) => { if (inWindow(x) && emiSourceAccountId(x) === account.id) bal -= sign * x.amount; });
  store.transfers.forEach((t) => {
    if (!inWindow(t)) return;
    if (t.toId === account.id) bal += sign * t.amount;
    if (t.fromId === account.id) bal -= sign * t.amount;
  });
  return bal;
}

function netWorthOn(date = todayStr()) {
  let assets = 0, liabilities = 0;
  const groups = {};
  activeAccounts().forEach((a) => {
    const b = accountBalance(a, date);
    if (isLiability(a)) liabilities += b; else assets += b;
    const g = accountGroup(a);
    groups[g] = (groups[g] || 0) + b;
  });
  return { date, assets, liabilities, netWorth: assets - liabilities, groups };
}

function monthEndPoints(months) {
  const today = todayStr();
  const pts = [];
  for (let i = months - 1; i >= 1; i--) {
    const p = shiftPeriod(periodOf(today), -i);
    pts.push(monthEnd(p));
  }
  pts.push(today);
  return pts;
}

function netWorthSeries(months = 12) {
  return monthEndPoints(months).map((d) => netWorthOn(d));
}

function accountSeries(account, months = 6) {
  return monthEndPoints(months).map((d) => accountBalance(account, d));
}

// ---------- charts ----------

function sparklineSvg(values, { width = 64, height = 22, color } = {}) {
  if (!values.length) return "";
  const min = Math.min(...values), max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => `${((i / Math.max(1, values.length - 1)) * width).toFixed(1)},${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`);
  const up = values[values.length - 1] >= values[0];
  const stroke = color || (up ? "var(--positive)" : "var(--negative)");
  return `<svg class="sparkline" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" preserveAspectRatio="none"><polyline points="${pts.join(" ")}" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

function pctChange(cur, prev) {
  if (!prev) return null;
  return ((cur - prev) / Math.abs(prev)) * 100;
}

function areaChartSvg(series, { width = 340, height = 120 } = {}) {
  const vals = series.map((p) => p.value);
  const min = Math.min(0, ...vals), max = Math.max(...vals, 1);
  const span = max - min || 1;
  const x = (i) => (i / Math.max(1, vals.length - 1)) * width;
  const y = (v) => height - 18 - ((v - min) / span) * (height - 28);
  const line = vals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const area = `0,${height - 18} ${line} ${width},${height - 18}`;
  const labels = series.map((p, i) => (i % Math.ceil(series.length / 6) === 0 || i === series.length - 1)
    ? `<text x="${x(i).toFixed(1)}" y="${height - 3}" text-anchor="${i === 0 ? "start" : i === series.length - 1 ? "end" : "middle"}">${p.label}</text>` : "").join("");
  return `<svg class="area-chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
    <defs><linearGradient id="nwfill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var(--accent)" stop-opacity=".25"/><stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>
    <polygon points="${area}" fill="url(#nwfill)"/>
    <polyline points="${line}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round"/>
    ${labels}</svg>`;
}

// Income sources → cash flow → spending categories, EMIs and surplus.
function cashflowData(start, end) {
  const inRange = (x) => x.date >= start && x.date <= end;
  const income = {};
  store.income.filter(inRange).forEach((x) => {
    const k = (x.type || "other").replace(/^\w/, (c) => c.toUpperCase());
    income[k] = (income[k] || 0) + x.amount;
  });
  const out = {};
  store.expenses.filter(inRange).forEach((x) => { out[x.category] = (out[x.category] || 0) + x.amount; });
  const emi = store.emiPayments.filter(inRange).reduce((s, x) => s + x.amount, 0);
  if (emi) out["EMIs"] = (out["EMIs"] || 0) + emi;
  const totalIn = Object.values(income).reduce((s, v) => s + v, 0);
  const totalOut = Object.values(out).reduce((s, v) => s + v, 0);
  if (totalIn > totalOut) out["Surplus"] = totalIn - totalOut;
  else if (totalOut > totalIn) income["From savings"] = totalOut - totalIn;
  const sorted = (o) => Object.entries(o).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  return { left: sorted(income), right: sorted(out), totalIn, totalOut, total: Math.max(totalIn, totalOut) };
}

function nodeColor(name) {
  if (name === "Surplus") return "var(--positive)";
  if (name === "From savings") return "var(--negative)";
  if (name === "EMIs") return "#f97316";
  return (CATEGORY_COLORS[name] || store.customCategoryColors[name]) || "#94a3b8";
}

function sankeySvg(data, { width = 340 } = {}) {
  if (!data.total) return "";
  const gap = 6, nodeW = 8, slotMin = 28;
  const scale = 200 / data.total;
  // Small nodes get a minimum slot so their labels never overlap.
  const layout = (items, x) => {
    let yy = 0;
    return items.map(([name, v]) => {
      const h = Math.max(3, v * scale);
      const node = { name, v, x, y: yy, h, slot: Math.max(h, slotMin) };
      yy += node.slot + gap;
      return node;
    });
  };
  const midX = width / 2 - nodeW / 2;
  const left = layout(data.left, 0);
  const right = layout(data.right, width - nodeW);
  const colH = (nodes) => nodes.reduce((s, n) => s + n.slot + gap, -gap);
  const midH = data.total * scale;
  const height = Math.max(colH(left), colH(right), midH);
  const midY = (height - midH) / 2;
  const band = (x0, y0, x1, y1, h, color) => {
    const c = (x0 + x1) / 2;
    return `<path d="M${x0},${y0} C${c},${y0} ${c},${y1} ${x1},${y1} L${x1},${y1 + h} C${c},${y1 + h} ${c},${y0 + h} ${x0},${y0 + h} Z" fill="${color}" opacity=".22"/>`;
  };
  const parts = [];
  let my = midY;
  left.forEach((n) => { const h = n.v * scale; parts.push(band(nodeW, n.y, midX, my, h, nodeColor(n.name))); my += h; });
  my = midY;
  right.forEach((n) => { const h = n.v * scale; parts.push(band(midX + nodeW, my, n.x, n.y, h, nodeColor(n.name))); my += h; });
  const nodeRect = (n) => `<rect x="${n.x}" y="${n.y}" width="${nodeW}" height="${n.h}" rx="2" fill="${nodeColor(n.name)}"/>`;
  const label = (n, side) => {
    const tx = side === "left" ? n.x + nodeW + 5 : n.x - 5;
    const ty = n.y + n.slot / 2;
    const anchor = side === "left" ? "start" : "end";
    return `<text x="${tx}" y="${ty - 1}" text-anchor="${anchor}" class="sk-name">${escapeHtml(n.name)}</text>` +
      `<text x="${tx}" y="${ty + 11}" text-anchor="${anchor}" class="sk-val">${fmtMoney(n.v)}</text>`;
  };
  return `<svg class="sankey" viewBox="0 0 ${width} ${height + 4}" width="100%">
    ${parts.join("")}
    ${left.map(nodeRect).join("")}${right.map(nodeRect).join("")}
    <rect x="${midX}" y="${midY}" width="${nodeW}" height="${midH}" rx="2" fill="var(--accent)"/>
    ${left.map((n) => label(n, "left")).join("")}${right.map((n) => label(n, "right")).join("")}
  </svg>`;
}

// ---------- shared list UI ----------

const ICONS = {
  chevron: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>',
  plus: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
};

function fmtPct(p) {
  if (p == null || !isFinite(p)) return "";
  return `${p >= 0 ? "+" : ""}${p.toFixed(1)}%`;
}

function accountGroupsHtml(filter) {
  const accts = activeAccounts().filter((a) => filter === "all" || (filter === "assets") !== isLiability(a));
  if (!accts.length) return "";
  return ACCOUNT_GROUPS.map((g) => {
    const list = accts.filter((a) => accountGroup(a) === g);
    if (!list.length) return "";
    const liability = isLiability(list[0]);
    const series = monthEndPoints(6).map((d) => list.reduce((s, a) => s + accountBalance(a, d), 0));
    const total = series[series.length - 1];
    const change = pctChange(total, series[0]);
    // For debts, a falling balance is good.
    const good = change == null ? true : liability ? change <= 0 : change >= 0;
    const rows = list.map((a) => {
      const s = accountSeries(a, 6);
      const b = s[s.length - 1];
      const sub = a.type === "loan" && a.loan ? `${Number(a.loan.rate) || 0}% · EMI <span class="pm">${fmtMoney(loanSummary(a).emi)}</span>` : accountTypeInfo(a).label;
      return `<button type="button" class="acct-row" data-account="${escapeHtml(a.id)}">
        <span class="acct-dot" style="background:${GROUP_COLORS[g]}"></span>
        <span class="acct-name"><span>${escapeHtml(a.name)}</span><small>${a.type === "loan" && a.loan ? sub : escapeHtml(sub)}</small></span>
        <span class="acct-val"><span class="acct-money">${fmtMoney(b)}</span>${sparklineSvg(s, { width: 48, height: 16, color: "var(--text-dim)" })}</span>
      </button>`;
    }).join("");
    return `<details class="acct-group">
      <summary>
        <span class="acct-group-chevron">${ICONS.chevron}</span>
        <span class="acct-group-name">${g}<small>${list.length}</small></span>
        <span class="acct-val"><span class="acct-money">${fmtMoney(total)}</span>
          <span class="acct-trend ${good ? "positive" : "negative"}">${sparklineSvg(series, { width: 48, height: 14, color: good ? "var(--positive)" : "var(--negative)" })}<small>${fmtPct(change)}</small></span>
        </span>
      </summary>
      <div class="acct-group-rows">${rows}</div>
    </details>`;
  }).join("");
}

function bindAccountRows(root) {
  root.querySelectorAll("[data-account]").forEach((el) => el.addEventListener("click", () => openAccountDetail(el.dataset.account)));
}

function bindSegment(root, onChange) {
  root.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    root.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    onChange(b.dataset.value);
  }));
}

// ---------- Home dashboard ----------

let homeFilter = "all";
let homePeriod = "mtd";

function periodRange(key) {
  const today = todayStr();
  const cur = periodOf(today);
  if (key === "last") { const p = shiftPeriod(cur, -1); return { start: monthStart(p), end: monthEnd(p), label: "Last month" }; }
  if (key === "ytd") return { start: `${today.slice(0, 4)}-01-01`, end: today, label: "This year" };
  if (key === "12m") return { start: monthStart(shiftPeriod(cur, -11)), end: today, label: "Last 12 months" };
  return { start: monthStart(cur), end: today, label: "This month" };
}

function upcomingPayments(days = 31) {
  const today = todayStr();
  const limit = dateAdd(today, days);
  const items = [];
  store.recurring.filter((r) => r.kind === "emi").forEach((r) => {
    const d = getNextOccurrence(r);
    if (r.endMonth && periodOf(d) > r.endMonth) return;
    if (d >= today && d <= limit) items.push({ name: r.name, date: d, amount: recurringAmountFor(r, periodOf(d)) });
  });
  activeAccounts().filter((a) => a.type === "loan" && a.loan && !a.loan.recurringId).forEach((a) => {
    const s = loanSummary(a);
    if (s.nextDue && s.nextDue <= limit) items.push({ name: `${a.name} EMI`, date: s.nextDue, amount: s.emi });
  });
  return items.sort((a, b) => (a.date < b.date ? -1 : 1));
}

function shortDate(d) {
  return new Date(d + "T00:00:00").toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function renderHome() {
  const root = document.getElementById("view-home");
  if (!root) return;
  const hasAccounts = activeAccounts().length > 0;
  const series = netWorthSeries(12);
  const nw = series[series.length - 1];
  const prev = series[series.length - 2];
  const change = nw.netWorth - prev.netWorth;
  document.getElementById("home-nw-value").textContent = fmtMoney(nw.netWorth);
  const chEl = document.getElementById("home-nw-change");
  chEl.textContent = hasAccounts ? `${change >= 0 ? "▲" : "▼"} ${fmtMoney(Math.abs(change))} ${fmtPct(pctChange(nw.netWorth, prev.netWorth))} vs last month` : "Add accounts to track your net worth";
  chEl.className = "home-nw-change " + (hasAccounts ? (change >= 0 ? "positive" : "negative") : "");
  document.getElementById("home-nw-assets").textContent = fmtMoney(nw.assets);
  document.getElementById("home-nw-debts").textContent = fmtMoney(nw.liabilities);
  document.getElementById("home-nw-chart").innerHTML = hasAccounts
    ? areaChartSvg(series.map((p) => ({ value: p.netWorth, label: new Date(p.date + "T00:00:00").toLocaleDateString(undefined, { month: "short" }) })))
    : "";

  const groups = document.getElementById("home-acct-groups");
  groups.innerHTML = accountGroupsHtml(homeFilter) || `<div class="empty-state">No ${homeFilter === "all" ? "accounts" : homeFilter} yet.</div>`;
  bindAccountRows(groups);

  const range = periodRange(homePeriod);
  const cf = cashflowData(range.start, range.end);
  document.getElementById("home-cf-in").textContent = fmtMoney(cf.totalIn);
  document.getElementById("home-cf-out").textContent = fmtMoney(cf.totalOut);
  const net = cf.totalIn - cf.totalOut;
  const netEl = document.getElementById("home-cf-net");
  netEl.textContent = fmtMoney(net);
  netEl.className = "cf-stat-value " + (net >= 0 ? "positive" : "negative");
  const width = Math.max(300, Math.min(448, document.getElementById("home-sankey").clientWidth || 340));
  document.getElementById("home-sankey").innerHTML = sankeySvg(cf, { width }) || `<div class="empty-state">No income or spending in this period.</div>`;

  const up = upcomingPayments();
  document.getElementById("home-upcoming").innerHTML = up.length
    ? up.map((x) => `<div class="up-row"><span class="up-date">${shortDate(x.date)}</span><span class="up-name">${escapeHtml(x.name)}</span><span class="up-amt acct-money">${fmtMoney(x.amount)}</span></div>`).join("")
    : `<div class="empty-state">Nothing due in the next 30 days.</div>`;

  let insights = [];
  try { const r = getInsights(); insights = Array.isArray(r) ? r : (r.insights || []); } catch (e) { insights = []; }
  document.getElementById("home-insights").innerHTML = insights.length
    ? insights.slice(0, 3).map((i) => `<div class="insight-row ${i.severity === "warning" ? "warn" : ""}"><strong>${escapeHtml(i.title)}</strong><span class="markdown-money">${escapeHtml(i.detail)}</span></div>`).join("")
    : `<div class="empty-state">Add some expenses and income to see insights.</div>`;
}

// ---------- Accounts view ----------

let accountsFilter = "all";

function renderAccountsView() {
  const nw = netWorthOn();
  document.getElementById("acc-assets").textContent = fmtMoney(nw.assets);
  document.getElementById("acc-debts").textContent = fmtMoney(nw.liabilities);
  const nwEl = document.getElementById("acc-networth");
  nwEl.textContent = fmtMoney(nw.netWorth);
  nwEl.className = "card-value " + (nw.netWorth >= 0 ? "positive" : "negative");
  const groups = document.getElementById("acc-groups");
  groups.innerHTML = accountGroupsHtml(accountsFilter) || `<div class="empty-state">No accounts yet. Add your bank accounts, cards, investments, property and loans to see your net worth.</div>`;
  groups.querySelectorAll("details").forEach((d) => { d.open = true; });
  bindAccountRows(groups);
}

function accountOptions(list, selected, emptyLabel) {
  return (emptyLabel != null ? `<option value="">${emptyLabel}</option>` : "") +
    list.map((a) => `<option value="${escapeHtml(a.id)}" ${a.id === selected ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("");
}

function populateAccountSelects() {
  const spendable = activeAccounts().filter((a) => ["bank", "cash", "credit_card", "other_asset"].includes(a.type));
  const receivable = activeAccounts().filter((a) => ["bank", "cash", "investment", "other_asset"].includes(a.type));
  [["exp-account", spendable, "No account"], ["inc-account", receivable, "No account"]].forEach(([id, list, empty]) => {
    const el = document.getElementById(id);
    if (!el) return;
    const keep = el.value;
    el.innerHTML = accountOptions(list, keep, empty);
    el.value = list.some((a) => a.id === keep) ? keep : "";
    const wrap = el.closest("[data-account-wrap]") || el;
    wrap.hidden = list.length === 0;
  });
}

// ---------- bottom sheet ----------

const sheet = document.getElementById("acct-sheet");
const sheetBody = document.getElementById("acct-sheet-body");

function openSheet(html) {
  sheetBody.innerHTML = html;
  if (!sheet.open) sheet.showModal();
  sheetBody.scrollTop = 0;
  sheetBody.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeSheet));
}
function closeSheet() { if (sheet.open) sheet.close(); }
sheet.addEventListener("click", (e) => { if (e.target === sheet) closeSheet(); });

// Prepayments move the payoff month, so tracked EMI rules follow the schedule.
// A loan with no EMI left (e.g. prepaid in full) ends its rule before any period;
// one that never pays off keeps posting with no cutoff.
function setLoanRuleCutoff(acct, rule) {
  const { lastEmi, paysOff } = loanSummary(acct);
  rule.endMonth = !paysOff ? undefined : lastEmi ? periodOf(lastEmi.date) : "0000-00";
  rule.lastAmount = lastEmi ? Math.round(lastEmi.payment) : undefined;
}

function syncAllLoanRules() {
  store.accounts.forEach((a) => {
    const rule = a.loan && a.loan.recurringId && store.recurring.find((r) => r.id === a.loan.recurringId);
    if (!rule) return;
    setLoanRuleCutoff(a, rule);
  });
}

function refreshAfterChange(msg) {
  syncAllLoanRules();
  saveStore();
  runRecurringEngine();
  renderAll();
  if (msg) showToast(msg);
}

function emiSourceAccountId(emiPayment) {
  const loan = store.accounts.find((a) => a.loan && a.loan.recurringId && a.loan.recurringId === emiPayment.recurringId);
  return loan ? loan.loan.payFromId : null;
}

// ---------- account form ----------

function openAccountForm(id, presetType) {
  const a = id ? accountById(id) : null;
  const type = a ? a.type : presetType || "bank";
  const loan = (a && a.loan) || {};
  const today = todayStr();
  const payFrom = activeAccounts().filter((x) => ["bank", "cash"].includes(x.type));
  openSheet(`
    <form class="form sheet-form" id="acct-form">
      <h2>${a ? "Edit account" : "New account"}</h2>
      <div class="form-row"><label>Type</label>
        <select id="af-type">${Object.entries(ACCOUNT_TYPES).map(([k, t]) => `<option value="${k}" ${k === type ? "selected" : ""}>${t.label}</option>`).join("")}</select></div>
      <div class="form-row"><label>Name</label><input id="af-name" required placeholder="e.g. HDFC Savings" value="${a ? escapeHtml(a.name) : ""}"></div>
      <div id="af-balance-fields">
        <div class="form-row"><label id="af-balance-label">Current balance</label><input type="number" id="af-balance" inputmode="decimal" step="any" placeholder="0" value="${a && a.type !== "loan" ? Math.round(accountBalance(a)) : ""}"></div>
        <div class="form-row"><label>As of</label><input type="date" id="af-date" value="${today}" max="${today}"></div>
      </div>
      <div id="af-loan-fields">
        <div class="form-row"><label>Loan amount</label><input type="number" id="af-principal" inputmode="decimal" step="any" placeholder="e.g. 2500000" value="${Number(loan.principal) || ""}"></div>
        <div class="form-2col">
          <div class="form-row"><label>Interest % / yr</label><input type="number" id="af-rate" inputmode="decimal" step="any" placeholder="8.5" value="${loan.rate == null ? "" : Number(loan.rate)}"></div>
          <div class="form-row"><label>Tenure (months)</label><input type="number" id="af-tenure" inputmode="numeric" step="1" placeholder="240" value="${Number(loan.tenureMonths) || ""}"></div>
        </div>
        <div class="form-2col">
          <div class="form-row"><label>Start date</label><input type="date" id="af-start" value="${escapeHtml(loan.startDate || today)}"></div>
          <div class="form-row"><label>EMI</label><input type="number" id="af-emi" inputmode="decimal" step="any" min="1" placeholder="auto" value="${Number(loan.emi) || ""}"></div>
        </div>
        <div class="form-row"><label>EMI paid from</label><select id="af-payfrom">${accountOptions(payFrom, loan.payFromId, "Not tracked")}</select></div>
        <label class="check-row"><input type="checkbox" id="af-track" ${!a || loan.recurringId ? "checked" : ""}> Add EMI to monthly EMIs in Ledger</label>
        <div class="form-hint" id="af-emi-hint"></div>
      </div>
      <div class="form-actions">
        <button type="button" class="btn-secondary" data-close>Cancel</button>
        <button type="submit" class="btn-primary">Save</button>
      </div>
    </form>`);
  const typeSel = document.getElementById("af-type");
  const sync = () => {
    const t = typeSel.value;
    document.getElementById("af-loan-fields").hidden = t !== "loan";
    document.getElementById("af-balance-fields").hidden = t === "loan";
    document.getElementById("af-balance-label").textContent = ACCOUNT_TYPES[t].kind === "liability" ? "Amount owed" : "Current balance";
    const p = Number(document.getElementById("af-principal").value), r = Number(document.getElementById("af-rate").value), n = Number(document.getElementById("af-tenure").value);
    const emi = loanEmi(p, r, n);
    document.getElementById("af-emi-hint").textContent = emi ? `Calculated EMI: ${fmtMoney(emi)} · total interest ${fmtMoney(emi * n - p)}` : "";
  };
  ["af-type", "af-principal", "af-rate", "af-tenure"].forEach((x) => document.getElementById(x).addEventListener("input", sync));
  sync();
  document.getElementById("acct-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const t = typeSel.value;
    const name = document.getElementById("af-name").value.trim();
    if (!name) return;
    const acct = a || { id: uid(), createdAt: today };
    acct.name = name;
    acct.type = t;
    if (t === "loan") {
      const principal = Number(document.getElementById("af-principal").value);
      const rate = Number(document.getElementById("af-rate").value) || 0;
      const tenureMonths = Math.round(Number(document.getElementById("af-tenure").value));
      const startDate = document.getElementById("af-start").value || today;
      if (!(principal > 0) || !(tenureMonths > 0)) { showToast("Enter the loan amount and tenure"); return; }
      const emi = Math.round(loanEmiOf({ emi: document.getElementById("af-emi").value, principal, rate, tenureMonths }));
      const payFromId = document.getElementById("af-payfrom").value || null;
      acct.loan = { ...(acct.loan || {}), principal, rate, tenureMonths, startDate, emi, payFromId };
      syncLoanRecurring(acct, document.getElementById("af-track").checked);
    } else {
      if (acct.loan) { syncLoanRecurring(acct, false); delete acct.loan; }
      const raw = document.getElementById("af-balance").value;
      const date = document.getElementById("af-date").value || today;
      if (raw !== "" && (!a || Math.round(Number(raw)) !== Math.round(accountBalance(acct, date)))) {
        store.valuations = store.valuations.filter((v) => !(v.accountId === acct.id && v.date === date));
        store.valuations.push({ id: uid(), accountId: acct.id, date, balance: Number(raw), at: Date.now() });
      }
    }
    if (!a) store.accounts.push(acct);
    closeSheet();
    refreshAfterChange(a ? "Account updated" : "Account added");
  });
}

function syncLoanRecurring(acct, track) {
  const existing = acct.loan && acct.loan.recurringId && store.recurring.find((r) => r.id === acct.loan.recurringId);
  if (!track) {
    if (existing) store.recurring = store.recurring.filter((r) => r.id !== existing.id);
    if (acct.loan) delete acct.loan.recurringId;
    return;
  }
  const firstDue = periodOf(addMonths(acct.loan.startDate, 1));
  const cur = periodOf(todayStr());
  const rule = existing || { id: uid(), kind: "emi", postedPeriods: [] };
  rule.day = String(Number(acct.loan.startDate.slice(8, 10)) || 1);
  rule.name = `${acct.name} EMI`;
  rule.amount = acct.loan.emi;
  // Don't back-post EMIs for loans that started long before they were added.
  if (!existing) rule.startMonth = firstDue > cur ? firstDue : cur;
  setLoanRuleCutoff(acct, rule);
  if (!existing) store.recurring.push(rule);
  acct.loan.recurringId = rule.id;
}

// ---------- account detail ----------

function accountActivity(account, limit = 12) {
  const items = [];
  store.expenses.forEach((x) => { if (x.accountId === account.id) items.push({ date: x.date, label: x.note || x.category, amount: -x.amount }); });
  store.income.forEach((x) => { if (x.accountId === account.id) items.push({ date: x.date, label: x.note || "Income", amount: x.amount }); });
  store.transfers.forEach((t) => {
    if (t.fromId === account.id) items.push({ date: t.date, label: `Transfer to ${(accountById(t.toId) || {}).name || "external"}${t.note ? " · " + t.note : ""}`, amount: -t.amount });
    if (t.toId === account.id) items.push({ date: t.date, label: `${account.type === "loan" ? "Prepayment" : "Transfer"} from ${(accountById(t.fromId) || {}).name || "external"}${t.note ? " · " + t.note : ""}`, amount: t.amount });
  });
  store.emiPayments.forEach((x) => { if (emiSourceAccountId(x) === account.id) items.push({ date: x.date, label: x.name, amount: -x.amount }); });
  store.valuations.forEach((v) => { if (v.accountId === account.id) items.push({ date: v.date, label: "Balance set", amount: v.balance, valuation: true }); });
  return items.sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, limit);
}

function loanDetailHtml(a) {
  const s = loanSummary(a);
  const pct = s.principal ? Math.min(100, ((s.principal - s.outstanding) / s.principal) * 100) : 0;
  const stat = (label, value, money = true) => `<div class="loan-stat"><span>${label}</span><strong class="${money ? "acct-money" : ""}">${value}</strong></div>`;
  const years = {};
  s.rows.forEach((r) => {
    const y = r.date.slice(0, 4);
    years[y] = years[y] || { principal: 0, interest: 0, prepayment: 0, balance: 0 };
    years[y].principal += r.principal; years[y].interest += r.interest; years[y].prepayment += r.prepayment; years[y].balance = r.balance;
  });
  return `
    <div class="loan-progress"><div style="width:${pct.toFixed(1)}%"></div></div>
    <div class="loan-progress-label">${pct.toFixed(0)}% repaid · ${s.paidCount} of ${s.paidCount + s.remainingCount} EMIs</div>
    <div class="loan-stats">
      ${stat("EMI", fmtMoney(s.emi))}
      ${stat("Interest rate", `${Number(a.loan.rate) || 0}%`, false)}
      ${stat("Interest paid", fmtMoney(s.interestPaid))}
      ${stat("Interest left", fmtMoney(s.interestRemaining))}
      ${stat("Next EMI", s.nextDue ? shortDate(s.nextDue) : "—", false)}
      ${stat("Payoff", s.payoffDate ? new Date(s.payoffDate + "T00:00:00").toLocaleDateString(undefined, { month: "short", year: "numeric" }) : "—", false)}
    </div>
    <section class="sheet-section">
      <h3>Prepayment calculator</h3>
      <div class="form-2col">
        <div class="form-row"><label>One-time amount</label><input type="number" id="ls-lump" inputmode="decimal" placeholder="0"></div>
        <div class="form-row"><label>Extra every month</label><input type="number" id="ls-extra" inputmode="decimal" placeholder="0"></div>
      </div>
      <div class="sim-result" id="ls-result">Enter an amount to see how much interest and time you'd save.</div>
    </section>
    <details class="sheet-section amort">
      <summary><h3>Repayment schedule</h3></summary>
      <table class="amort-table"><thead><tr><th>Year</th><th>Principal</th><th>Interest</th><th>Balance</th></tr></thead>
      <tbody>${Object.entries(years).map(([y, v]) => `<tr><td>${y}</td><td class="acct-money">${fmtMoney(v.principal + v.prepayment)}</td><td class="acct-money">${fmtMoney(v.interest)}</td><td class="acct-money">${fmtMoney(v.balance)}</td></tr>`).join("")}</tbody></table>
    </details>`;
}

function bindLoanSimulator(a) {
  const lump = document.getElementById("ls-lump"), extra = document.getElementById("ls-extra"), out = document.getElementById("ls-result");
  if (!lump) return;
  const base = loanSummary(a);
  const run = () => {
    const l = Number(lump.value) || 0, x = Number(extra.value) || 0;
    if (!l && !x) { out.textContent = "Enter an amount to see how much interest and time you'd save."; return; }
    const sim = loanSummary(a, { lumpSum: l, lumpSumDate: dateAdd(todayStr(), 1), extraMonthly: x });
    const monthsSaved = base.rows.length - sim.rows.length;
    const saved = base.totalInterest - sim.totalInterest;
    out.innerHTML = `Saves <strong class="acct-money">${fmtMoney(saved)}</strong> in interest and closes the loan <strong>${monthsSaved} month${monthsSaved === 1 ? "" : "s"}</strong> earlier` +
      (sim.payoffDate ? ` (${new Date(sim.payoffDate + "T00:00:00").toLocaleDateString(undefined, { month: "short", year: "numeric" })}).` : ".");
  };
  lump.addEventListener("input", run);
  extra.addEventListener("input", run);
}

function openAccountDetail(id) {
  const a = accountById(id);
  if (!a) return;
  const liability = isLiability(a);
  const series = accountSeries(a, 12);
  const bal = series[series.length - 1];
  const change = bal - series[series.length - 2];
  const good = liability ? change <= 0 : change >= 0;
  const activity = accountActivity(a);
  openSheet(`
    <div class="sheet-head">
      <div><div class="sheet-kicker">${accountTypeInfo(a).label}</div><h2>${escapeHtml(a.name)}</h2></div>
      <button type="button" class="icon-btn" data-close aria-label="Close">✕</button>
    </div>
    <div class="sheet-balance acct-money">${fmtMoney(bal)}</div>
    <div class="sheet-change ${change ? (good ? "positive" : "negative") : ""}">${change ? `${change > 0 ? "▲" : "▼"} ${fmtMoney(Math.abs(change))} this month` : "No change this month"}${liability ? " · owed" : ""}</div>
    <div class="sheet-chart">${areaChartSvg(series.map((v, i) => ({ value: v, label: new Date(monthEndPoints(12)[i] + "T00:00:00").toLocaleDateString(undefined, { month: "short" }) })))}</div>
    <div class="sheet-actions">
      ${a.type === "loan" ? "" : `<button type="button" class="btn-secondary" id="ad-balance">Update balance</button>`}
      <button type="button" class="btn-secondary" id="ad-transfer">${liability ? (a.type === "loan" ? "Prepay" : "Pay") : "Transfer"}</button>
      <button type="button" class="btn-secondary" id="ad-edit">Edit</button>
    </div>
    ${a.type === "loan" && a.loan ? loanDetailHtml(a) : ""}
    <section class="sheet-section">
      <h3>Activity</h3>
      ${activity.length ? activity.map((x) => `<div class="act-row"><span class="act-date">${shortDate(x.date)}</span><span class="act-label">${escapeHtml(x.label)}</span><span class="act-amt acct-money ${x.valuation ? "" : x.amount >= 0 ? "positive" : ""}">${x.valuation ? fmtMoney(x.amount) : (x.amount >= 0 ? "+" : "−") + fmtMoney(Math.abs(x.amount))}</span></div>`).join("")
        : `<div class="empty-state">${a.type === "loan" ? "EMIs are applied automatically from the schedule." : "Pick this account when adding expenses or income, or record a transfer."}</div>`}
    </section>
    <button type="button" class="btn-danger-link" id="ad-delete">Delete account</button>`);
  bindLoanSimulator(a);
  const bBtn = document.getElementById("ad-balance");
  if (bBtn) bBtn.addEventListener("click", () => openBalanceForm(a.id));
  document.getElementById("ad-transfer").addEventListener("click", () => openTransferForm(liability ? { toId: a.id } : { fromId: a.id }));
  document.getElementById("ad-edit").addEventListener("click", () => openAccountForm(a.id));
  document.getElementById("ad-delete").addEventListener("click", () => {
    if (!confirm(`Delete "${a.name}"? Its balance history and transfers are removed; linked expenses and income are kept.`)) return;
    if (a.loan) syncLoanRecurring(a, false);
    store.accounts = store.accounts.filter((x) => x.id !== a.id);
    store.valuations = store.valuations.filter((v) => v.accountId !== a.id);
    store.transfers = store.transfers.filter((t) => t.fromId !== a.id && t.toId !== a.id);
    [...store.expenses, ...store.income].forEach((x) => { if (x.accountId === a.id) delete x.accountId; });
    store.accounts.forEach((x) => { if (x.loan && x.loan.payFromId === a.id) x.loan.payFromId = null; });
    closeSheet();
    refreshAfterChange("Account deleted");
  });
}

function openBalanceForm(id) {
  const a = accountById(id);
  const today = todayStr();
  openSheet(`
    <form class="form sheet-form" id="bal-form">
      <h2>Update balance</h2>
      <p class="form-hint">${escapeHtml(a.name)} · use this when your ${isLiability(a) ? "statement" : "bank or app"} shows a different number.</p>
      <div class="form-row"><label>${isLiability(a) ? "Amount owed" : "Balance"}</label><input type="number" id="bf-balance" inputmode="decimal" step="any" required value="${Math.round(accountBalance(a))}"></div>
      <div class="form-row"><label>As of</label><input type="date" id="bf-date" value="${today}" max="${today}"></div>
      <div class="form-actions"><button type="button" class="btn-secondary" id="bf-back">Back</button><button type="submit" class="btn-primary">Save</button></div>
    </form>`);
  document.getElementById("bf-back").addEventListener("click", () => openAccountDetail(id));
  document.getElementById("bal-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const date = document.getElementById("bf-date").value || today;
    store.valuations = store.valuations.filter((v) => !(v.accountId === id && v.date === date));
    store.valuations.push({ id: uid(), accountId: id, date, balance: Number(document.getElementById("bf-balance").value), at: Date.now() });
    refreshAfterChange("Balance updated");
    openAccountDetail(id);
  });
}

function openTransferForm(prefill = {}) {
  const accts = activeAccounts();
  if (!accts.length) { showToast("Add an account first"); return; }
  const today = todayStr();
  openSheet(`
    <form class="form sheet-form" id="tr-form">
      <h2>Transfer</h2>
      <p class="form-hint">Move money between accounts, pay a card bill, or prepay a loan.</p>
      <div class="form-row"><label>From</label><select id="tr-from">${accountOptions(accts, prefill.fromId, "Outside (not tracked)")}</select></div>
      <div class="form-row"><label>To</label><select id="tr-to">${accountOptions(accts, prefill.toId, "Outside (not tracked)")}</select></div>
      <div class="form-2col">
        <div class="form-row"><label>Amount</label><input type="number" id="tr-amount" inputmode="decimal" step="any" min="1" required></div>
        <div class="form-row"><label>Date</label><input type="date" id="tr-date" value="${today}"></div>
      </div>
      <div class="form-row"><label>Note</label><input id="tr-note" placeholder="optional"></div>
      <div class="form-actions"><button type="button" class="btn-secondary" data-close>Cancel</button><button type="submit" class="btn-primary">Save</button></div>
    </form>`);
  document.getElementById("tr-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const fromId = document.getElementById("tr-from").value || null;
    const toId = document.getElementById("tr-to").value || null;
    const amount = Number(document.getElementById("tr-amount").value);
    if ((!fromId && !toId) || fromId === toId) { showToast("Pick two different accounts"); return; }
    if (!(amount > 0)) return;
    store.transfers.push({ id: uid(), date: document.getElementById("tr-date").value || today, fromId, toId, amount, note: document.getElementById("tr-note").value.trim(), createdAt: Date.now() });
    closeSheet();
    refreshAfterChange("Transfer saved");
  });
}

// ---------- wiring ----------

function goToView(view) {
  const nav = document.querySelector(`.nav-item[data-view="${view}"]`);
  if (nav) { nav.click(); window.scrollTo(0, 0); return; }
  document.querySelectorAll(".nav-item").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  document.getElementById("view-" + view).classList.add("active");
  window.scrollTo(0, 0);
  fitAllValueText();
}

document.querySelectorAll("[data-goto]").forEach((b) => b.addEventListener("click", () => goToView(b.dataset.goto)));
bindSegment(document.getElementById("home-acct-seg"), (v) => { homeFilter = v; renderHome(); });
bindSegment(document.getElementById("acc-seg"), (v) => { accountsFilter = v; renderAccountsView(); });
document.getElementById("home-cf-period").addEventListener("change", (e) => { homePeriod = e.target.value; renderHome(); });
["home-add-account", "acc-new"].forEach((id) => document.getElementById(id).addEventListener("click", () => openAccountForm()));
document.getElementById("acc-transfer").addEventListener("click", () => openTransferForm());

function renderAccountsAll() {
  ensureAccountStore();
  populateAccountSelects();
  renderHome();
  renderAccountsView();
  fitAllValueText();
}

document.addEventListener("datachange", renderAccountsAll);
document.addEventListener("viewchange", (e) => { if (e.detail === "home" || e.detail === "accounts") renderAccountsAll(); });
let resizeTimer;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderHome, 200); });
renderAccountsAll();
