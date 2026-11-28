// ---------- Ask: spending insights chat ----------
// Runs on top of app.js globals (store, fmtMoney, todayStr, periodOf, ...).
// Two engines share the same data functions below:
//   - Built-in: offline, rule-based answers computed on this device.
//   - AI: the user's own API key; the model calls the data functions as tools.

const CHAT_KEY = "expenser-chat-v1";
const AI_SETTINGS_KEY = "expenser-ai-settings-v1";
const MAX_SAVED_MESSAGES = 100;
const MAX_TOOL_ROUNDS = 6;

const AI_PROVIDERS = {
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4.1-mini", style: "openai" },
  anthropic: { label: "Anthropic (Claude)", baseUrl: "https://api.anthropic.com/v1", model: "claude-haiku-4-5", style: "anthropic" },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-4.1-mini", style: "openai" },
  custom: { label: "OpenAI-compatible (custom URL)", baseUrl: "", model: "", style: "openai" },
};

const CHAT_SUGGESTIONS = [
  "What's my net worth?",
  "How am I doing this month?",
  "Where can I save money?",
  "Compare this month with last month",
  "Biggest expenses in the last 30 days",
  "Food spending trend",
  "Who owes me money?",
];

// ---------- date helpers ----------

function dateAdd(dateStr, days) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetweenInclusive(start, end) {
  return Math.round((new Date(end + "T00:00:00Z") - new Date(start + "T00:00:00Z")) / 86400000) + 1;
}

function monthStart(period) { return `${period}-01`; }

function monthEnd(period) {
  const [y, m] = period.split("-").map(Number);
  return `${period}-${String(daysInMonth(y, m)).padStart(2, "0")}`;
}

function shiftPeriod(period, delta) {
  let [y, m] = period.split("-").map(Number);
  m += delta;
  while (m < 1) { m += 12; y--; }
  while (m > 12) { m -= 12; y++; }
  return `${y}-${String(m).padStart(2, "0")}`;
}

function periodLabel(period) {
  return new Date(period + "-01T00:00:00").toLocaleDateString("en-IN", { month: "short", year: "numeric" });
}

function fmtDate(dateStr) {
  return new Date(dateStr + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

function rangeLabel(start, end) {
  if (start === end) return fmtDate(start);
  return `${fmtDate(start)} – ${fmtDate(end)}`;
}

function earliestDataDate() {
  const dates = [...store.expenses, ...store.income, ...store.emiPayments, ...store.ledger].map((x) => x.date).filter(Boolean);
  return dates.length ? dates.sort()[0] : todayStr();
}

function normalizeRange(args = {}) {
  const today = todayStr();
  let start = args.start_date || monthStart(periodOf(today));
  let end = args.end_date || today;
  if (start > end) [start, end] = [end, start];
  return { start, end };
}

function previousRange(start, end) {
  // Whole calendar months compare against the previous calendar month(s);
  // anything else compares against an equal-length window right before it.
  const isMonthAligned = start.endsWith("-01") && (end === monthEnd(periodOf(end)) || end === todayStr());
  if (isMonthAligned && periodOf(start) === periodOf(end)) {
    const prev = shiftPeriod(periodOf(start), -1);
    const dayCount = daysBetweenInclusive(start, end);
    const prevEndFull = monthEnd(prev);
    const prevEnd = end === todayStr() ? dateAdd(monthStart(prev), dayCount - 1) : prevEndFull;
    return { start: monthStart(prev), end: prevEnd < prevEndFull ? prevEnd : prevEndFull };
  }
  const len = daysBetweenInclusive(start, end);
  return { start: dateAdd(start, -len), end: dateAdd(start, -1) };
}

// ---------- data functions (shared by both engines) ----------

function expensesInRange(start, end, category) {
  const cat = category ? category.toLowerCase() : null;
  return store.expenses.filter((x) =>
    x.date >= start && x.date <= end && (!cat || (x.category || "").toLowerCase() === cat)
  );
}

function sumAmounts(list) { return list.reduce((s, x) => s + (Number(x.amount) || 0), 0); }

function groupByCategory(list) {
  const out = {};
  list.forEach((x) => { out[x.category] = (out[x.category] || 0) + x.amount; });
  return out;
}

function knownCategories() {
  return [...new Set([...Object.keys(CATEGORY_COLORS), ...store.expenses.map((x) => x.category)])].filter(Boolean);
}

function getSpendingSummary(args = {}) {
  const { start, end } = normalizeRange(args);
  const list = expensesInRange(start, end, args.category);
  const total = sumAmounts(list);
  const days = daysBetweenInclusive(start, end);
  const prev = args.compare_start_date && args.compare_end_date
    ? { start: args.compare_start_date, end: args.compare_end_date }
    : previousRange(start, end);
  const prevList = expensesInRange(prev.start, prev.end, args.category);
  const prevTotal = sumAmounts(prevList);
  const byCat = groupByCategory(list);
  const prevByCat = groupByCategory(prevList);
  const by_category = Object.entries(byCat).sort((a, b) => b[1] - a[1]).map(([category, amount]) => ({
    category,
    amount,
    share_pct: total ? Math.round((amount / total) * 100) : 0,
    previous_amount: prevByCat[category] || 0,
  }));
  const top_expenses = [...list].sort((a, b) => b.amount - a.amount).slice(0, 5)
    .map(({ date, amount, category, note }) => ({ date, amount, category, note: note || "" }));
  return {
    start_date: start,
    end_date: end,
    category: args.category || null,
    total,
    transaction_count: list.length,
    daily_average: Math.round(total / days),
    previous_period: { start_date: prev.start, end_date: prev.end, total: prevTotal },
    change_pct: prevTotal ? Math.round(((total - prevTotal) / prevTotal) * 100) : null,
    by_category,
    top_expenses,
  };
}

function getTransactions(args = {}) {
  const start = args.start_date || "0000-01-01";
  const end = args.end_date || "9999-12-31";
  const q = (args.search || "").toLowerCase().trim();
  let list = expensesInRange(start, end, args.category).filter((x) =>
    (!q || (x.note || "").toLowerCase().includes(q) || (x.category || "").toLowerCase().includes(q)) &&
    (args.min_amount == null || x.amount >= args.min_amount) &&
    (args.max_amount == null || x.amount <= args.max_amount)
  );
  list = args.sort === "amount_desc"
    ? list.sort((a, b) => b.amount - a.amount)
    : list.sort((a, b) => b.date.localeCompare(a.date));
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
  return {
    matched_count: list.length,
    matched_total: sumAmounts(list),
    transactions: list.slice(0, limit).map(({ date, amount, category, note }) => ({ date, amount, category, note: note || "" })),
  };
}

function getMonthlyTrend(args = {}) {
  const months = Math.min(Math.max(Number(args.months) || 6, 1), 24);
  const current = periodOf(todayStr());
  const rows = [];
  for (let i = months - 1; i >= 0; i--) {
    const p = shiftPeriod(current, -i);
    const list = expensesInRange(monthStart(p), monthEnd(p), args.category);
    rows.push({ month: p, label: periodLabel(p), total: sumAmounts(list), transaction_count: list.length, by_category: groupByCategory(list), partial: p === current });
  }
  const full = rows.filter((r) => !r.partial);
  const avg = full.length ? Math.round(sumAmounts(full.map((r) => ({ amount: r.total }))) / full.length) : null;
  return { category: args.category || null, months: rows, average_full_month: avg };
}

function getCashflow(args = {}) {
  const { start, end } = normalizeRange(args);
  const inRange = (x) => x.date >= start && x.date <= end;
  const income = store.income.filter(inRange);
  const emis = store.emiPayments.filter(inRange);
  const expenses = store.expenses.filter(inRange);
  const incomeTotal = sumAmounts(income);
  const emiTotal = sumAmounts(emis);
  const expenseTotal = sumAmounts(expenses);
  const net = incomeTotal - emiTotal - expenseTotal;
  const incomeByType = {};
  income.forEach((x) => { incomeByType[x.type || "other"] = (incomeByType[x.type || "other"] || 0) + x.amount; });
  return {
    start_date: start,
    end_date: end,
    income: incomeTotal,
    income_by_type: incomeByType,
    emi_outgo: emiTotal,
    expenses: expenseTotal,
    net,
    savings_rate_pct: incomeTotal ? Math.round((net / incomeTotal) * 100) : null,
  };
}

function getLoans() {
  const byPerson = {};
  store.ledger.forEach((x) => {
    const signed = x.direction === "i_paid" ? x.amount : -x.amount;
    if (!byPerson[x.person]) byPerson[x.person] = { person: x.person, balance: 0, last_date: x.date, entries: 0 };
    byPerson[x.person].balance += signed;
    byPerson[x.person].entries++;
    if (x.date > byPerson[x.person].last_date) byPerson[x.person].last_date = x.date;
  });
  const people = Object.values(byPerson).sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance));
  return {
    owed_to_me: sumAmounts(people.filter((p) => p.balance > 0).map((p) => ({ amount: p.balance }))),
    i_owe: sumAmounts(people.filter((p) => p.balance < 0).map((p) => ({ amount: -p.balance }))),
    people: people.map((p) => ({ ...p, status: p.balance > 0 ? "owes me" : p.balance < 0 ? "I owe" : "settled" })),
  };
}

function getRecurring() {
  return {
    items: store.recurring.map((r) => ({
      name: r.name, kind: r.kind, type: r.subtype || null, amount: r.amount,
      posts_on: r.day === "end" ? "end of month" : /^\d+$/.test(String(r.day)) ? `day ${r.day}` : "start of month", started: r.startMonth,
    })),
    monthly_recurring_income: sumAmounts(store.recurring.filter((r) => r.kind === "income")),
    monthly_emi: sumAmounts(store.recurring.filter((r) => r.kind === "emi")),
  };
}

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function getInsights() {
  const today = todayStr();
  const period = periodOf(today);
  const [y, m] = period.split("-").map(Number);
  const dayOfMonth = Number(today.slice(8, 10));
  const insights = [];

  // 1. Month pace vs the same days last month, and projected month-end.
  const mtd = sumAmounts(expensesInRange(monthStart(period), today));
  const prevPeriod = shiftPeriod(period, -1);
  const prevSameDaysEnd = dateAdd(monthStart(prevPeriod), dayOfMonth - 1);
  const prevWindowEnd = prevSameDaysEnd < monthEnd(prevPeriod) ? prevSameDaysEnd : monthEnd(prevPeriod);
  const prevSameDays = sumAmounts(expensesInRange(monthStart(prevPeriod), prevWindowEnd));
  const prevWindowDays = daysBetweenInclusive(monthStart(prevPeriod), prevWindowEnd);
  const prevFull = sumAmounts(expensesInRange(monthStart(prevPeriod), monthEnd(prevPeriod)));
  if (mtd > 0) {
    const projected = Math.round((mtd / dayOfMonth) * daysInMonth(y, m));
    const diffPct = prevSameDays ? Math.round(((mtd - prevSameDays) / prevSameDays) * 100) : null;
    insights.push({
      type: "month_pace",
      severity: diffPct != null && diffPct > 15 ? "warning" : "info",
      title: "This month's pace",
      detail: `Spent ${fmtMoney(mtd)} so far` +
        (diffPct != null ? `, ${Math.abs(diffPct)}% ${diffPct >= 0 ? "more" : "less"} than ${prevWindowDays === dayOfMonth ? `the same ${dayOfMonth} days` : `all ${prevWindowDays} days of`} last month (${fmtMoney(prevSameDays)})` : "") +
        `. On track for about ${fmtMoney(projected)} this month` + (prevFull ? ` vs ${fmtMoney(prevFull)} last month.` : "."),
      metadata: { month_to_date: mtd, previous_same_days: prevSameDays, projected_month_total: projected, previous_month_total: prevFull },
    });
  }

  // 2. Category movers: last 30 days vs the 30 days before.
  const curStart = dateAdd(today, -29);
  const cur = groupByCategory(expensesInRange(curStart, today));
  const prev = groupByCategory(expensesInRange(dateAdd(curStart, -30), dateAdd(curStart, -1)));
  const movers = knownCategories().map((c) => ({ category: c, now: cur[c] || 0, before: prev[c] || 0 }))
    .map((r) => ({ ...r, delta: r.now - r.before }))
    .filter((r) => Math.abs(r.delta) >= 500 && (r.before === 0 ? r.now >= 1000 : Math.abs(r.delta) / r.before >= 0.25))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  movers.slice(0, 3).forEach((r) => {
    const up = r.delta > 0;
    insights.push({
      type: up ? "category_up" : "category_down",
      severity: up ? "warning" : "good",
      title: `${r.category} ${up ? "up" : "down"}`,
      detail: `${r.category}: ${fmtMoney(r.now)} in the last 30 days vs ${fmtMoney(r.before)} the 30 days before (${up ? "+" : "-"}${fmtMoney(Math.abs(r.delta))}).`,
      metadata: r,
    });
  });

  // 3. Unusually large expenses in the last 30 days.
  const last30 = expensesInRange(curStart, today);
  const med = median(store.expenses.map((x) => x.amount));
  const big = last30.filter((x) => med > 0 && x.amount >= med * 5 && x.amount >= 2000).sort((a, b) => b.amount - a.amount);
  if (big.length) {
    const x = big[0];
    insights.push({
      type: "large_expense",
      severity: "info",
      title: "Large one-off spend",
      detail: `${fmtMoney(x.amount)} on ${x.category}${x.note ? ` (${x.note})` : ""} on ${fmtDate(x.date)} — about ${Math.round(x.amount / med)}× your typical expense.` +
        (big.length > 1 ? ` ${big.length - 1} more large spend${big.length > 2 ? "s" : ""} this month window.` : ""),
      metadata: { amount: x.amount, category: x.category, note: x.note, date: x.date, typical_expense: med },
    });
  }

  // 4. Small, frequent spends that add up (same note 4+ times in 30 days).
  const byNote = {};
  last30.forEach((x) => {
    const key = (x.note || "").trim().toLowerCase();
    if (!key) return;
    if (!byNote[key]) byNote[key] = { note: x.note.trim(), count: 0, total: 0, category: x.category };
    byNote[key].count++;
    byNote[key].total += x.amount;
  });
  const habits = Object.values(byNote).filter((h) => h.count >= 4).sort((a, b) => b.total - a.total);
  if (habits.length) {
    const h = habits[0];
    insights.push({
      type: "frequent_spend",
      severity: "info",
      title: "Small spends add up",
      detail: `"${h.note}" ${h.count} times in 30 days = ${fmtMoney(h.total)} (≈${fmtMoney(h.total * 12)}/year at this rate).`,
      metadata: h,
    });
  }

  // 5. Weekend vs weekday daily average over the last 8 weeks.
  const start56 = dateAdd(today, -55);
  let weekend = 0, weekday = 0, weekendDays = 0, weekdayDays = 0;
  for (let i = 0; i < 56; i++) {
    const d = dateAdd(start56, i);
    const dow = new Date(d + "T00:00:00Z").getUTCDay();
    const total = sumAmounts(store.expenses.filter((x) => x.date === d));
    if (dow === 0 || dow === 6) { weekend += total; weekendDays++; } else { weekday += total; weekdayDays++; }
  }
  const weAvg = weekend / weekendDays, wdAvg = weekday / weekdayDays;
  if (weAvg > 0 && wdAvg > 0 && (weAvg / wdAvg >= 1.4 || wdAvg / weAvg >= 1.4)) {
    const weekendHeavy = weAvg > wdAvg;
    insights.push({
      type: "weekday_pattern",
      severity: "info",
      title: weekendHeavy ? "Weekends cost more" : "Weekdays cost more",
      detail: `You average ${fmtMoney(weAvg)}/day on weekends vs ${fmtMoney(wdAvg)}/day on weekdays (last 8 weeks).`,
      metadata: { weekend_daily_avg: Math.round(weAvg), weekday_daily_avg: Math.round(wdAvg) },
    });
  }

  // 6. Cash flow this month.
  const cf = getCashflow({ start_date: monthStart(period), end_date: today });
  if (cf.income > 0) {
    insights.push({
      type: "cashflow",
      severity: cf.net < 0 ? "warning" : "good",
      title: cf.net < 0 ? "Spending more than you earn" : "Positive cash flow",
      detail: `This month: income ${fmtMoney(cf.income)}, EMIs ${fmtMoney(cf.emi_outgo)}, expenses ${fmtMoney(cf.expenses)} → net ${fmtMoney(cf.net)} (savings rate ${cf.savings_rate_pct}%).`,
      metadata: cf,
    });
  }

  // 7. Money people owe you.
  const loans = getLoans();
  if (loans.owed_to_me > 0) {
    const debtors = loans.people.filter((p) => p.balance > 0);
    insights.push({
      type: "receivables",
      severity: "info",
      title: "Money to collect",
      detail: `${debtors.length} ${debtors.length === 1 ? "person owes" : "people owe"} you ${fmtMoney(loans.owed_to_me)}` +
        ` — largest: ${debtors[0].person} (${fmtMoney(debtors[0].balance)}).`,
      metadata: { owed_to_me: loans.owed_to_me, people: debtors.slice(0, 5) },
    });
  }

  return { generated_on: today, insights };
}

// Accounts and loans live in accounts.js, which loads after this file.
function getAccounts() {
  if (typeof netWorthOn !== "function") return { accounts: [], loans: [] };
  const today = todayStr();
  const now = netWorthOn(today);
  const lastMonth = netWorthOn(monthEnd(shiftPeriod(periodOf(today), -1)));
  const accounts = activeAccounts().map((a) => ({
    name: a.name,
    type: accountTypeInfo(a).label,
    group: accountGroup(a),
    kind: accountKind(a),
    balance: Math.round(accountBalance(a, today)),
  }));
  const loans = activeAccounts().filter((a) => a.type === "loan" && a.loan && a.loan.principal).map((a) => {
    const s = loanSummary(a);
    return {
      name: a.name,
      principal: s.principal,
      outstanding: Math.round(s.outstanding),
      interest_rate_pct: Number(a.loan.rate),
      emi: Math.round(s.emi),
      emis_paid: s.paidCount,
      emis_left: s.remainingCount,
      interest_paid: Math.round(s.interestPaid),
      interest_remaining: Math.round(s.interestRemaining),
      next_emi_date: s.nextDue,
      payoff_date: s.payoffDate,
    };
  });
  return {
    net_worth: Math.round(now.netWorth),
    assets: Math.round(now.assets),
    liabilities: Math.round(now.liabilities),
    net_worth_change_since_last_month: Math.round(now.netWorth - lastMonth.netWorth),
    by_group: Object.fromEntries(Object.entries(now.groups).map(([k, v]) => [k, Math.round(v)])),
    accounts,
    loans,
  };
}

function getDataOverview() {
  return {
    today: todayStr(),
    currency: "INR (₹)",
    data_starts: earliestDataDate(),
    expense_count: store.expenses.length,
    income_entry_count: store.income.length,
    loan_entry_count: store.ledger.length,
    recurring_item_count: store.recurring.length,
    account_count: (store.accounts || []).filter((a) => !a.archived).length,
    categories: knownCategories(),
  };
}

// ---------- AI tool definitions ----------

const DATE_PROPS = {
  start_date: { type: "string", description: "Inclusive start date, YYYY-MM-DD" },
  end_date: { type: "string", description: "Inclusive end date, YYYY-MM-DD" },
};

const AI_TOOLS = [
  {
    name: "get_spending_summary",
    description: "Total spend for a date range with category breakdown, daily average, top 5 expenses and comparison to the previous period (previous calendar month for month ranges, otherwise the equal-length window before). Use for totals, 'how much did I spend', category share and period comparisons. Defaults to month-to-date.",
    parameters: { type: "object", properties: { ...DATE_PROPS, category: { type: "string", description: "Optional single category name to filter to" } } },
    run: getSpendingSummary,
  },
  {
    name: "get_transactions",
    description: "Find individual expenses. Filter by date range, category, note text search and amount bounds. Use to inspect or list specific expenses; prefer get_spending_summary for totals.",
    parameters: {
      type: "object",
      properties: {
        ...DATE_PROPS,
        category: { type: "string" },
        search: { type: "string", description: "Case-insensitive text to find in the expense note" },
        min_amount: { type: "number" },
        max_amount: { type: "number" },
        sort: { type: "string", enum: ["date_desc", "amount_desc"] },
        limit: { type: "integer", description: "Max rows, default 20, max 100" },
      },
    },
    run: getTransactions,
  },
  {
    name: "get_monthly_trend",
    description: "Month-by-month spend totals (with per-category split) for the last N calendar months, optionally for one category. The current month is partial.",
    parameters: { type: "object", properties: { months: { type: "integer", description: "1-24, default 6" }, category: { type: "string" } } },
    run: getMonthlyTrend,
  },
  {
    name: "get_cashflow",
    description: "Income (by type), EMI/loan payments, expenses, net and savings rate for a date range. Defaults to month-to-date.",
    parameters: { type: "object", properties: { ...DATE_PROPS } },
    run: getCashflow,
  },
  {
    name: "get_accounts",
    description: "Net worth, assets and liabilities, change since last month, balance per account and account group (bank, cash, investments, property, credit cards, loans), and bank/home/car loan details: outstanding, EMI, rate, EMIs left, interest paid and remaining, payoff date.",
    parameters: { type: "object", properties: {} },
    run: getAccounts,
  },
  {
    name: "get_loans",
    description: "Personal lending ledger (money lent to or borrowed from people, not bank loans): who owes the user money and whom the user owes, with net balance per person.",
    parameters: { type: "object", properties: {} },
    run: getLoans,
  },
  {
    name: "get_recurring_items",
    description: "Recurring monthly income (salary, interest, business) and loan EMIs the user has set up.",
    parameters: { type: "object", properties: {} },
    run: getRecurring,
  },
  {
    name: "get_insights",
    description: "Pre-computed observations: month pace and projection, categories that rose or fell, unusually large expenses, small frequent spends that add up, weekend vs weekday pattern, cash flow and money to collect. Use for 'how am I doing', 'where can I save', 'anything I should know'.",
    parameters: { type: "object", properties: {} },
    run: getInsights,
  },
];

function runTool(name, args) {
  const tool = AI_TOOLS.find((t) => t.name === name);
  if (!tool) return { error: `Unknown tool ${name}` };
  try {
    return tool.run(args || {});
  } catch (e) {
    return { error: String(e && e.message || e) };
  }
}

function aiSystemPrompt() {
  const o = getDataOverview();
  return `You are the spending-insights assistant inside Expenser, a private personal finance app. You help the user understand their own spending, income, EMIs and personal loans, and find practical ways to save.

How to work:
- Greetings or general finance concepts: answer directly without tools.
- Questions about the user's data: call the most specific tool. Make independent tool calls in the same round. Never guess numbers — always ground them in tool results.
- Resolve relative dates ("this month", "last week", "in October") using today's date below.
- Never mention tool or function names; say what you looked at in plain words.
- If data is thin or the range has no records, say exactly what range/data you looked at.

Response style:
- Lead with the answer. Only the most important numbers and 1–3 insights. No intros, no sign-offs, no apologies.
- Markdown: short bullets, **bold** key numbers, a small table only when comparing several items.
- Money in Indian format with ₹ (e.g. ₹1,25,000).
- When useful, end with one short follow-up question the user might want to ask next.
- Educate and suggest concrete habits; do not recommend specific financial products or investments.

Session context:
- Today: ${o.today}
- Currency: ${o.currency}
- Data starts: ${o.data_starts}; ${o.expense_count} expenses, ${o.income_entry_count} income entries, ${o.loan_entry_count} loan entries, ${o.recurring_item_count} recurring items, ${o.account_count} accounts
- Expense categories: ${o.categories.join(", ")}`;
}

// ---------- AI providers ----------

function loadAiSettings() {
  try {
    return { mode: "builtin", provider: "openai", apiKey: "", model: "", baseUrl: "", ...JSON.parse(localStorage.getItem(AI_SETTINGS_KEY) || "{}") };
  } catch (e) {
    return { mode: "builtin", provider: "openai", apiKey: "", model: "", baseUrl: "" };
  }
}

function saveAiSettings(s) { localStorage.setItem(AI_SETTINGS_KEY, JSON.stringify(s)); }

let aiSettings = loadAiSettings();

function aiConfig() {
  const p = AI_PROVIDERS[aiSettings.provider] || AI_PROVIDERS.openai;
  return {
    style: p.style,
    baseUrl: (aiSettings.baseUrl || p.baseUrl).replace(/\/+$/, ""),
    model: aiSettings.model || p.model,
    apiKey: aiSettings.apiKey,
  };
}

function aiReady() {
  const c = aiConfig();
  return aiSettings.mode === "ai" && c.apiKey && c.baseUrl && c.model;
}

async function postJson(url, headers, body) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (!res.ok) {
    const msg = (data && (data.error && (data.error.message || data.error))) || text || res.statusText;
    throw new Error(`${res.status}: ${typeof msg === "string" ? msg : JSON.stringify(msg)}`);
  }
  return data;
}

async function askOpenAiCompatible(history, onStep) {
  const c = aiConfig();
  const messages = [{ role: "system", content: aiSystemPrompt() }, ...history.map((m) => ({ role: m.role, content: m.content }))];
  const tools = AI_TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const data = await postJson(`${c.baseUrl}/chat/completions`, { authorization: `Bearer ${c.apiKey}` }, { model: c.model, messages, tools });
    const msg = data.choices && data.choices[0] && data.choices[0].message;
    if (!msg) throw new Error("Empty response from model");
    if (!msg.tool_calls || !msg.tool_calls.length) return msg.content || "";
    messages.push({ role: "assistant", content: msg.content || null, tool_calls: msg.tool_calls });
    msg.tool_calls.forEach((call) => {
      let args = {};
      try { args = JSON.parse(call.function.arguments || "{}"); } catch (e) { /* use defaults */ }
      onStep(call.function.name);
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(runTool(call.function.name, args)) });
    });
  }
  throw new Error("The model used too many steps. Try a more specific question.");
}

async function askAnthropic(history, onStep) {
  const c = aiConfig();
  const messages = history.map((m) => ({ role: m.role, content: m.content }));
  const tools = AI_TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  const headers = {
    "x-api-key": c.apiKey,
    "anthropic-version": "2023-06-01",
    "anthropic-dangerous-direct-browser-access": "true",
  };
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const data = await postJson(`${c.baseUrl}/messages`, headers, { model: c.model, max_tokens: 1500, system: aiSystemPrompt(), tools, messages });
    const blocks = data.content || [];
    const toolUses = blocks.filter((b) => b.type === "tool_use");
    if (data.stop_reason !== "tool_use" || !toolUses.length) {
      return blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    }
    messages.push({ role: "assistant", content: blocks });
    messages.push({
      role: "user",
      content: toolUses.map((b) => {
        onStep(b.name);
        return { type: "tool_result", tool_use_id: b.id, content: JSON.stringify(runTool(b.name, b.input)) };
      }),
    });
  }
  throw new Error("The model used too many steps. Try a more specific question.");
}

function askAi(history, onStep) {
  return aiConfig().style === "anthropic" ? askAnthropic(history, onStep) : askOpenAiCompatible(history, onStep);
}

// ---------- built-in engine ----------

const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

const STOPWORDS = new Set(("a an the i me my mine we our you your it its is are was were be been am do did does doing done have has had " +
  "how much many what whats which who whom where when why will would should could can show tell give list find " +
  "spend spent spending spends expense expenses cost costs paid pay money total overall all ever time " +
  "on in at of for to from by with and or vs versus than compare compared comparison this that these those last past previous " +
  "today yesterday week weeks month months year years day days so far until till since between per average avg daily " +
  "biggest largest top highest most least lowest smallest trend trends over insight insights tips save saving savings " +
  "about any anything know should doing am going track please hey hi hello thanks thank").split(/\s+/));

function detectCategory(q, { exactOnly = false } = {}) {
  const cats = knownCategories().sort((a, b) => b.length - a.length);
  const hit = cats.find((c) => new RegExp(`\\b${c.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(q));
  if (hit || exactOnly) return hit || null;
  const aliases = {
    Food: ["eat", "eating", "groceries", "grocery", "restaurant", "restaurants", "dining", "meal", "meals", "swiggy", "zomato"],
    Transport: ["travel", "uber", "ola", "cab", "cabs", "fuel", "petrol", "commute", "auto"],
    Health: ["medical", "medicine", "medicines", "doctor", "pharmacy", "gym"],
    Utilities: ["bill", "bills", "electricity", "internet", "wifi", "phone", "recharge", "rent"],
    "Credit Card": ["card", "cc"],
    Habits: ["habit", "smoking", "cigarettes", "alcohol", "drinks"],
  };
  return Object.keys(aliases).find((c) => cats.includes(c) && aliases[c].some((w) => new RegExp(`\\b${w}\\b`).test(q))) || null;
}

function detectRange(q) {
  const today = todayStr();
  const cur = periodOf(today);
  const mk = (start, end, label) => ({ start, end: end > today && start <= today ? today : end, label });
  let m;
  if (/\btoday\b/.test(q)) return mk(today, today, "today");
  if (/\byesterday\b/.test(q)) { const d = dateAdd(today, -1); return mk(d, d, "yesterday"); }
  if ((m = q.match(/\b(?:last|past)\s+(\d+)\s+(day|week|month)s?\b/))) {
    const n = Number(m[1]);
    const days = m[2] === "day" ? n : m[2] === "week" ? n * 7 : n * 30;
    return mk(dateAdd(today, -(days - 1)), today, `the last ${n} ${m[2]}${n > 1 ? "s" : ""}`);
  }
  const dow = (new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7; // Monday = 0
  if (/\bthis week\b/.test(q)) return mk(dateAdd(today, -dow), today, "this week");
  if (/\blast week\b/.test(q)) return mk(dateAdd(today, -dow - 7), dateAdd(today, -dow - 1), "last week");
  if (/\blast month\b|\bprevious month\b/.test(q)) { const p = shiftPeriod(cur, -1); return mk(monthStart(p), monthEnd(p), periodLabel(p)); }
  if (/\bthis year\b|\bytd\b/.test(q)) return mk(`${cur.slice(0, 4)}-01-01`, today, "this year");
  if (/\blast year\b/.test(q)) { const y = Number(cur.slice(0, 4)) - 1; return mk(`${y}-01-01`, `${y}-12-31`, String(y)); }
  if (/\ball[- ]time\b|\bever\b|\boverall\b|\btill date\b/.test(q)) return mk(earliestDataDate(), today, "all time");
  const monthHit = MONTH_NAMES.findIndex((n) => new RegExp(`\\b(${n}|${n.slice(0, 3)})\\b`).test(q) && !(n === "may" && /\bmay i\b/.test(q)));
  if (monthHit >= 0) {
    const yearMatch = q.match(/\b(20\d{2})\b/);
    let year = yearMatch ? Number(yearMatch[1]) : Number(cur.slice(0, 4));
    if (!yearMatch && monthHit + 1 > Number(cur.slice(5, 7))) year--;
    const p = `${year}-${String(monthHit + 1).padStart(2, "0")}`;
    return mk(monthStart(p), monthEnd(p), periodLabel(p));
  }
  if (/\bthis month\b/.test(q)) return mk(monthStart(cur), today, "this month");
  return null;
}

function detectNoteSearch(q) {
  const vocab = new Set();
  store.expenses.forEach((x) => (x.note || "").toLowerCase().split(/[^a-z0-9]+/).forEach((w) => { if (w.length >= 3) vocab.add(w); }));
  const quoted = q.match(/["“']([^"”']{2,})["”']/);
  if (quoted) return quoted[1].trim();
  const words = q.split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !MONTH_NAMES.includes(w));
  return words.find((w) => vocab.has(w)) || null;
}

function rangePhrase(range) {
  return /^(today|yesterday|this )/.test(range.label) ? range.label : `in ${range.label}`;
}

function thisMonthRange() {
  const t = todayStr();
  return { start: monthStart(periodOf(t)), end: t, label: "this month" };
}

function pctText(cur, prev) {
  if (!prev) return cur ? "new this period" : "no change";
  const p = Math.round(((cur - prev) / prev) * 100);
  if (p === 0) return "same as before";
  return `${p > 0 ? "▲" : "▼"} ${Math.abs(p)}%`;
}

function txnLine(x) {
  return `- **${fmtMoney(x.amount)}** · ${x.category}${x.note ? ` — ${x.note}` : ""} · ${fmtDate(x.date)}`;
}

function answerSummary(range, category) {
  const s = getSpendingSummary({ start_date: range.start, end_date: range.end, category });
  const what = category ? `on **${category}**` : "";
  if (!s.transaction_count) {
    return `No expenses ${what} ${rangePhrase(range)} (${rangeLabel(s.start_date, s.end_date)}).`.replace(/\s+/g, " ");
  }
  const lines = [
    `You spent **${fmtMoney(s.total)}** ${what} ${rangePhrase(range)} across ${s.transaction_count} expense${s.transaction_count > 1 ? "s" : ""}.`.replace(/\s+/g, " "),
    "",
    ...(s.start_date !== s.end_date ? [`- Daily average: **${fmtMoney(s.daily_average)}**`] : []),
    `- vs ${rangeLabel(s.previous_period.start_date, s.previous_period.end_date)}: ${fmtMoney(s.previous_period.total)} (${pctText(s.total, s.previous_period.total)})`,
  ];
  if (!category && s.by_category.length) {
    lines.push("", "| Category | Spent | Share |", "|---|---:|---:|");
    s.by_category.slice(0, 6).forEach((c) => lines.push(`| ${c.category} | ${fmtMoney(c.amount)} | ${c.share_pct}% |`));
  }
  if (s.top_expenses.length) {
    lines.push("", "**Biggest:**", ...s.top_expenses.slice(0, 3).map(txnLine));
  }
  return lines.join("\n");
}

function detectMonthPair(q) {
  const hits = [];
  MONTH_NAMES.forEach((n, i) => {
    if (n === "may" && /\bmay i\b/.test(q)) return;
    for (const m of q.matchAll(new RegExp(`\\b(?:${n}|${n.slice(0, 3)})\\b(?:\\s*,?\\s*(?:of\\s+)?(20\\d{2}|this year|last year))?`, "g"))) {
      const thisYear = Number(todayStr().slice(0, 4));
      const year = m[1] === "this year" ? String(thisYear) : m[1] === "last year" ? String(thisYear - 1) : m[1];
      hits.push({ i, pos: m.index, year });
    }
  });
  if (hits.length < 2) return null;
  hits.sort((a, b) => a.pos - b.pos);
  const pair = hits.slice(0, 2);
  // "March and April 2025": a single stated year applies to both months.
  const sharedYear = pair.filter((h) => h.year).length === 1 ? pair.find((h) => h.year).year : null;
  return pair.map((h) => detectRange(`${MONTH_NAMES[h.i]} ${h.year || sharedYear || ""}`.trim()));
}

function answerCompare(range, category, prevRange) {
  const cur = range || thisMonthRange();
  const s = getSpendingSummary({
    start_date: cur.start, end_date: cur.end, category,
    ...(prevRange ? { compare_start_date: prevRange.start, compare_end_date: prevRange.end } : {}),
  });
  const prevLabel = rangeLabel(s.previous_period.start_date, s.previous_period.end_date);
  const lines = [
    `**${cur.label.charAt(0).toUpperCase() + cur.label.slice(1)}** (${rangeLabel(s.start_date, s.end_date)}): **${fmtMoney(s.total)}**`,
    `**${prevRange && prevRange.label ? prevRange.label : "Before"}** (${prevLabel}): **${fmtMoney(s.previous_period.total)}** → ${pctText(s.total, s.previous_period.total)}`,
  ];
  if (!category) {
    const rows = s.by_category.slice();
    const prev = groupByCategory(expensesInRange(s.previous_period.start_date, s.previous_period.end_date));
    Object.keys(prev).forEach((c) => { if (!rows.find((r) => r.category === c)) rows.push({ category: c, amount: 0, previous_amount: prev[c] }); });
    rows.sort((a, b) => Math.abs(b.amount - b.previous_amount) - Math.abs(a.amount - a.previous_amount));
    if (rows.length) {
      lines.push("", "| Category | Now | Before | Change |", "|---|---:|---:|---:|");
      rows.slice(0, 8).forEach((r) => lines.push(`| ${r.category} | ${fmtMoney(r.amount)} | ${fmtMoney(r.previous_amount)} | ${pctText(r.amount, r.previous_amount)} |`));
    }
  }
  return lines.join("\n");
}

function answerTop(range, category, note) {
  const r = range || { start: dateAdd(todayStr(), -29), end: todayStr(), label: "the last 30 days" };
  const t = getTransactions({ start_date: r.start, end_date: r.end, category, search: note || undefined, sort: "amount_desc", limit: 8 });
  const what = note ? `"${note}" ` : category ? category + " " : "";
  if (!t.matched_count) return `No ${what}expenses ${rangePhrase(r)}.`;
  const share = t.transactions.reduce((s, x) => s + x.amount, 0);
  return [
    `Biggest ${what}expenses ${rangePhrase(r)}:`,
    "",
    ...t.transactions.map(txnLine),
    "",
    `These ${t.transactions.length} make up **${Math.round((share / t.matched_total) * 100)}%** of ${fmtMoney(t.matched_total)} spent.`,
  ].join("\n");
}

function answerTrend(category) {
  const tr = getMonthlyTrend({ months: 6, category });
  if (!tr.months.some((mo) => mo.total > 0)) return `No ${category ? category + " " : ""}spending in the last 6 months.`;
  const lines = [`${category ? `**${category}**` : "Total"} spending, last 6 months:`, "", "| Month | Spent |", "|---|---:|"];
  tr.months.forEach((mo) => lines.push(`| ${mo.label}${mo.partial ? " (so far)" : ""} | ${fmtMoney(mo.total)} |`));
  if (tr.average_full_month != null) {
    const curMo = tr.months[tr.months.length - 1];
    const dayOfMonth = Number(todayStr().slice(8, 10));
    const [y, m] = curMo.month.split("-").map(Number);
    const projected = Math.round((curMo.total / dayOfMonth) * daysInMonth(y, m));
    lines.push("", `Average full month: **${fmtMoney(tr.average_full_month)}**. This month is on pace for **${fmtMoney(projected)}**.`);
  }
  return lines.join("\n");
}

function answerCashflow(range) {
  const r = range || { start: monthStart(periodOf(todayStr())), end: todayStr(), label: "this month" };
  const cf = getCashflow({ start_date: r.start, end_date: r.end });
  const lines = [
    `Cash flow ${rangePhrase(r).replace(/^in /, "for ")}:`,
    "",
    `- Income: **${fmtMoney(cf.income)}**`,
    `- EMIs: **${fmtMoney(cf.emi_outgo)}**`,
    `- Expenses: **${fmtMoney(cf.expenses)}**`,
    `- Net: **${fmtMoney(cf.net)}**${cf.savings_rate_pct != null ? ` (savings rate ${cf.savings_rate_pct}%)` : ""}`,
  ];
  if (!cf.income) lines.push("", "No income recorded for this range — add salary as a recurring item on the Ledger tab to see your savings rate.");
  return lines.join("\n");
}

function answerAccounts() {
  const a = getAccounts();
  if (!a.accounts.length) return "No accounts yet. Add your bank accounts, cards, investments and loans on the Accounts tab to track your net worth.";
  const ch = a.net_worth_change_since_last_month;
  const lines = [
    `Your net worth is **${fmtMoney(a.net_worth)}**: ${fmtMoney(a.assets)} in assets and ${fmtMoney(a.liabilities)} in debts.` +
      (ch ? ` That's ${ch > 0 ? "up" : "down"} ${fmtMoney(Math.abs(ch))} since the end of last month.` : ""),
    "",
  ];
  Object.entries(a.by_group).filter(([, v]) => v).sort((x, y) => y[1] - x[1]).forEach(([g, v]) => {
    const names = a.accounts.filter((x) => x.group === g).map((x) => `${x.name} ${fmtMoney(x.balance)}`).join(", ");
    lines.push(`- **${g}** ${fmtMoney(v)} · ${names}`);
  });
  return lines.join("\n");
}

function answerLoanAccounts(q = "") {
  const all = getAccounts().loans;
  const named = all.filter((l) => q.includes(l.name.toLowerCase()));
  const loans = named.length ? named : all;
  if (!loans.length) return "No loan accounts yet. Add a home, car or personal loan on the Accounts tab to see its schedule.";
  const lines = [`${loans.length === 1 ? `**${loans[0].name}**: you owe` : "You owe"} **${fmtMoney(loans.reduce((s, l) => s + l.outstanding, 0))}**${loans.length === 1 ? "" : ` across ${loans.length} loans`}.`, ""];
  loans.forEach((l) => lines.push(`- **${l.name}**: ${fmtMoney(l.outstanding)} left at ${l.interest_rate_pct}%, EMI ${fmtMoney(l.emi)}, ${l.emis_left} EMIs left, ` +
    `${fmtMoney(l.interest_remaining)} interest still to pay${l.payoff_date ? `, paid off by ${new Date(l.payoff_date + "T00:00:00").toLocaleDateString(undefined, { month: "short", year: "numeric" })}` : ""}.`));
  lines.push("", "Open a loan on the Accounts tab to see how much a prepayment would save.");
  return lines.join("\n");
}

function answerLoans() {
  const l = getLoans();
  if (!l.people.length) return "No loan entries yet. Add them on the Ledger tab.";
  const open = l.people.filter((p) => p.balance !== 0);
  const lines = [`You're owed **${fmtMoney(l.owed_to_me)}** and you owe **${fmtMoney(l.i_owe)}**.`, ""];
  open.slice(0, 10).forEach((p) => lines.push(p.balance > 0
    ? `- **${p.person}** owes you ${fmtMoney(p.balance)} · last entry ${fmtDate(p.last_date)}`
    : `- You owe **${p.person}** ${fmtMoney(-p.balance)} · last entry ${fmtDate(p.last_date)}`));
  if (!open.length) lines.push("Everyone is settled up.");
  return lines.join("\n");
}

function answerRecurring() {
  const r = getRecurring();
  if (!r.items.length) return "No recurring items yet. Add salary or EMIs on the Ledger tab.";
  return [
    `Recurring income **${fmtMoney(r.monthly_recurring_income)}**/month, EMIs **${fmtMoney(r.monthly_emi)}**/month.`,
    "",
    ...r.items.map((i) => `- ${i.name} (${i.kind === "emi" ? "EMI" : i.type}): ${fmtMoney(i.amount)} · ${i.posts_on}`),
  ].join("\n");
}

function answerInsights(focusSave, limit = 10) {
  const { insights } = getInsights();
  if (!insights.length) return "Not enough data for insights yet — keep logging expenses for a couple of weeks.";
  const order = { warning: 0, info: 1, good: 2 };
  const sorted = [...insights].sort((a, b) => order[a.severity] - order[b.severity]);
  const lines = sorted.slice(0, limit).map((i) => `- **${i.title}:** ${i.detail}`);
  if (focusSave) {
    const tips = [];
    sorted.filter((i) => i.type === "category_up").forEach((i) => tips.push(`Set a soft cap for **${i.metadata.category}** around ${fmtMoney(i.metadata.before)} for the next 30 days.`));
    const habit = sorted.find((i) => i.type === "frequent_spend");
    if (habit) tips.push(`Cutting "${habit.metadata.note}" in half would save about **${fmtMoney(habit.metadata.total * 6)}**/year.`);
    const weekend = sorted.find((i) => i.type === "weekday_pattern" && i.metadata.weekend_daily_avg > i.metadata.weekday_daily_avg);
    if (weekend) tips.push("Plan a weekend budget up front — that's where your daily spend peaks.");
    const top = getSpendingSummary({ start_date: dateAdd(todayStr(), -29), end_date: todayStr() }).by_category[0];
    if (top) tips.push(`**${top.category}** is ${top.share_pct}% of the last 30 days (${fmtMoney(top.amount)}); a 10% trim saves ${fmtMoney(top.amount * 0.1 * 12)}/year.`);
    if (tips.length) lines.push("", "**Ideas to save:**", ...tips.map((t) => `- ${t}`));
  }
  return lines.join("\n");
}

function answerHelp() {
  return [
    "I can answer questions about your spending, for example:",
    "",
    "- *How much did I spend on food last month?*",
    "- *Compare this month with last month*",
    "- *Biggest expenses this week*",
    "- *Transport trend* · *Where can I save?*",
    "- *What's my savings rate?* · *Who owes me money?*",
    "- *What's my net worth?* · *When will my home loan be paid off?*",
    "",
    "Turn on **AI mode** (⚙︎ above) with your own API key for open-ended questions.",
  ].join("\n");
}

function builtinAnswer(question) {
  const q = question.toLowerCase().replace(/[’]/g, "'").trim();
  if (!store.expenses.length && !store.income.length && !store.ledger.length && !(store.accounts || []).length) {
    return "There's no data yet. Add a few expenses on the Expenses tab and ask me again.";
  }
  if (/^(hi|hey|hello|yo|help|\?)\b|what can you do/.test(q)) return answerHelp();

  let range = detectRange(q);
  // A specific note match ("uber", "groceries") is more precise than the
  // category it aliases to; an explicit category name always wins.
  const note = detectNoteSearch(q);
  const category = detectCategory(q, { exactOnly: Boolean(note) });

  const hasLoanAccounts = (store.accounts || []).some((a) => a.type === "loan" && !a.archived);
  if (/\b(home|car|personal|education|bike|gold|bank) loans?\b|\bpay ?off\b|\bprepay|\binterest (left|remaining|paid)\b|\bloan accounts?\b|\bemis? left\b/.test(q) ||
    (hasLoanAccounts && /\bloans?\b/.test(q) && !/\bowe|\bowed|\blent\b|\blend\b|\bborrow|\bfriends?\b/.test(q))) return answerLoanAccounts(q);
  if (/\bnet ?worth\b|\bassets?\b|\baccounts?\b|\bbalances?\b|how much (money )?do i have|\bmy wealth\b/.test(q)) return answerAccounts();
  if (/\bowe|\bowed|\blent\b|\blend\b|\bborrow|\bloans?\b|\bdebt/.test(q)) return answerLoans();
  if (/\bemis?\b|\brecurring\b|\bsubscriptions?\b|\bsalary\b/.test(q) && !/savings? rate/.test(q)) return answerRecurring();
  if (/\bsav(e|ing)\b|\bcut\b|\breduce\b|\btips?\b|\badvice\b|\bwhere can i\b/.test(q) && !/savings? rate/.test(q)) return answerInsights(true);
  if (/\binsights?\b|how am i doing|how('?m| am) i\b|anything (i should|unusual)|\bsummary\b|\boverview\b|\bunusual\b|\bpattern/.test(q)) {
    return [answerInsights(false, 6), "", answerSummary(range || thisMonthRange(), category)].join("\n");
  }
  if (/\bincome\b|\bearn|\bnet\b|savings? rate|cash ?flow|\bsurplus\b|\bdeficit\b/.test(q)) return answerCashflow(range);
  if (/\bcompar|\bvs\.?\b|\bversus\b|more than last|less than last|\bchange/.test(q)) {
    const months = detectMonthPair(q);
    if (months) return answerCompare(months[0], category, months[1]);
    // "this month vs last month": the current period is the subject.
    if (/\bthis month\b/.test(q)) range = thisMonthRange();
    else if (/\bthis week\b/.test(q)) {
      range = detectRange("this week");
      const lastWeekStart = dateAdd(range.start, -7);
      return answerCompare(range, category, { start: lastWeekStart, end: dateAdd(range.end, -7) });
    }
    return answerCompare(range, category);
  }
  if (/\bbiggest\b|\blargest\b|\btop\b|\bhighest\b|\bmost expensive\b|\bbig\b/.test(q) && !/top categor/.test(q)) return answerTop(range, category, category ? null : note);
  if (/\btrend|\bmonthly\b|\bover time\b|\bmonth by month\b|\bhistory\b/.test(q)) return answerTrend(category);

  if (note && !category) {
    let r = range || thisMonthRange();
    let t = getTransactions({ start_date: r.start, end_date: r.end, search: note, limit: 6 });
    if (!t.matched_count && !range) {
      r = { start: earliestDataDate(), end: todayStr(), label: "all time" };
      t = getTransactions({ start_date: r.start, end_date: r.end, search: note, limit: 6 });
    }
    if (t.matched_count) {
      const prev = previousRange(r.start, r.end);
      const prevTotal = r.label === "all time" ? null : getTransactions({ start_date: prev.start, end_date: prev.end, search: note }).matched_total;
      return [
        `You spent **${fmtMoney(t.matched_total)}** on "${note}" ${r.label === "all time" ? "in total" : rangePhrase(r)} across ${t.matched_count} expense${t.matched_count > 1 ? "s" : ""}.`,
        ...(prevTotal != null ? ["", `- vs ${rangeLabel(prev.start, prev.end)}: ${fmtMoney(prevTotal)} (${pctText(t.matched_total, prevTotal)})`] : []),
        "",
        ...t.transactions.map(txnLine),
      ].join("\n");
    }
    return `No expenses matching "${note}" ${rangePhrase(r)}.`;
  }

  return answerSummary(range || thisMonthRange(), category);
}

// ---------- markdown (escaped, minimal) ----------

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function markMoney(html) {
  return html.replace(/-?₹\s?[\d,]+(?:\.\d+)?(?:\s?(?:k|K|L|lakh|lakhs|Cr|crore))?/g, (m) => `<span class="chat-money">${m}</span>`);
}

function inlineMd(s) {
  return markMoney(escapeHtml(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>"));
}

function renderMarkdown(text) {
  const lines = String(text || "").replace(/\r/g, "").split("\n");
  const out = [];
  let para = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${para.map(inlineMd).join("<br>")}</p>`); para = []; } };
  const splitRow = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      flushPara();
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map((c) => (/:$/.test(c) ? "right" : "left"));
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(splitRow(lines[i])); i++; }
      i--;
      out.push(`<div class="chat-table-wrap"><table><thead><tr>${head.map((h, j) => `<th style="text-align:${aligns[j] || "left"}">${inlineMd(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, j) => `<td style="text-align:${aligns[j] || "left"}">${inlineMd(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || numbered) {
      flushPara();
      const tag = bullet ? "ul" : "ol";
      const items = [];
      while (i < lines.length) {
        const mm = bullet ? lines[i].match(/^\s*[-*•]\s+(.*)$/) : lines[i].match(/^\s*\d+[.)]\s+(.*)$/);
        if (!mm) break;
        items.push(`<li>${inlineMd(mm[1])}</li>`);
        i++;
      }
      i--;
      out.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }
    const heading = line.match(/^\s*#{1,6}\s+(.*)$/);
    if (heading) { flushPara(); out.push(`<h4>${inlineMd(heading[1])}</h4>`); continue; }
    if (!line.trim()) { flushPara(); continue; }
    para.push(line);
  }
  flushPara();
  return out.join("");
}

// ---------- chat UI ----------

function loadChat() {
  try { return JSON.parse(localStorage.getItem(CHAT_KEY) || "[]"); } catch (e) { return []; }
}

let chatMessages = loadChat();
let chatBusy = false;
let chatGeneration = 0;

function saveChat() {
  localStorage.setItem(CHAT_KEY, JSON.stringify(chatMessages.slice(-MAX_SAVED_MESSAGES)));
}

const chatLog = document.getElementById("chat-log");
const chatForm = document.getElementById("chat-form");
const chatInput = document.getElementById("chat-input");
const chatSend = document.getElementById("chat-send");
const chatSuggestions = document.getElementById("chat-suggestions");
const chatModeLabel = document.getElementById("chat-mode-label");

function bubbleHtml(m) {
  const body = m.role === "user" ? `<p>${markMoney(escapeHtml(m.content))}</p>` : renderMarkdown(m.content);
  const tag = m.role === "assistant" && m.source ? `<div class="chat-source">${m.source === "ai" ? "AI" : "Built-in"}</div>` : "";
  return `<div class="chat-msg ${m.role}${m.error ? " error" : ""}"><div class="chat-bubble">${body}${tag}</div></div>`;
}

// Long answers start at their question rather than their last line.
function scrollChatToLatest() {
  requestAnimationFrame(() => {
    const users = chatLog.querySelectorAll(".chat-msg.user");
    const target = users[users.length - 1] || chatLog.lastElementChild;
    if (target) target.scrollIntoView({ block: "start", behavior: "smooth" });
  });
}

function renderChat() {
  chatLog.innerHTML = chatMessages.length
    ? chatMessages.map(bubbleHtml).join("")
    : `<div class="chat-empty">
        <div class="chat-empty-title">Ask about your money</div>
        <div class="chat-empty-sub">Answers are computed from the data on this device.</div>
      </div>`;
  chatSuggestions.innerHTML = CHAT_SUGGESTIONS.map((s) => `<button type="button" class="chat-chip">${escapeHtml(s)}</button>`).join("");
  chatSuggestions.querySelectorAll(".chat-chip").forEach((b) => b.addEventListener("click", () => sendChat(b.textContent)));
  chatSuggestions.hidden = chatMessages.length > 0 && chatBusy;
  chatModeLabel.textContent = aiReady() ? `AI · ${aiConfig().model}` : "Built-in · offline";
}

const TOOL_STATUS = {
  get_spending_summary: "Totting up your spending…",
  get_transactions: "Looking through expenses…",
  get_monthly_trend: "Checking monthly trend…",
  get_cashflow: "Checking income and EMIs…",
  get_accounts: "Checking accounts…",
  get_loans: "Checking loans…",
  get_recurring_items: "Checking recurring items…",
  get_insights: "Looking for patterns…",
};

// Only exchanges the AI already answered are resent; offline Q&A stays on the device.
function aiHistory() {
  const out = [];
  chatMessages.forEach((m, i) => {
    if (m.role === "assistant") { if (m.source === "ai" && !m.error) out.push({ role: m.role, content: m.content }); return; }
    const next = chatMessages[i + 1];
    if (i === chatMessages.length - 1 || (next && next.source === "ai" && !next.error)) out.push({ role: m.role, content: m.content });
  });
  return out;
}

async function sendChat(text) {
  const question = (text || "").trim();
  if (!question || chatBusy) return;
  chatBusy = true;
  const generation = chatGeneration;
  chatInput.value = "";
  autoGrowChatInput();
  chatMessages.push({ role: "user", content: question, ts: Date.now() });
  saveChat();
  renderChat();

  const typing = document.createElement("div");
  typing.className = "chat-msg assistant";
  typing.innerHTML = `<div class="chat-bubble chat-typing"><span></span><span></span><span></span><em class="chat-status"></em></div>`;
  chatLog.appendChild(typing);
  scrollChatToLatest();
  chatSend.disabled = true;

  let reply;
  if (aiReady()) {
    try {
      const history = aiHistory().slice(-12);
      while (history.length && history[0].role !== "user") history.shift();
      const content = await askAi(history, (tool) => { typing.querySelector(".chat-status").textContent = TOOL_STATUS[tool] || "Working…"; });
      reply = { role: "assistant", content: content || "(No answer)", source: "ai" };
    } catch (e) {
      reply = {
        role: "assistant",
        error: true,
        source: "builtin",
        content: `AI request failed (${e.message}). Check your key and model in ⚙︎ settings. Here's the built-in answer instead:\n\n${builtinAnswer(question)}`,
      };
    }
  } else {
    await new Promise((r) => setTimeout(r, 250));
    reply = { role: "assistant", content: builtinAnswer(question), source: "builtin" };
  }

  chatBusy = false;
  if (generation === chatGeneration) {
    reply.ts = Date.now();
    chatMessages.push(reply);
    saveChat();
  }
  chatSend.disabled = !chatInput.value.trim();
  renderChat();
  scrollChatToLatest();
}

function autoGrowChatInput() {
  chatInput.style.height = "auto";
  chatInput.style.height = Math.min(chatInput.scrollHeight, 120) + "px";
}

chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  sendChat(chatInput.value);
});

chatInput.addEventListener("input", () => {
  chatSend.disabled = chatBusy || !chatInput.value.trim();
  autoGrowChatInput();
});

chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendChat(chatInput.value);
  }
});

document.getElementById("chat-clear").addEventListener("click", () => {
  if (!chatMessages.length || !confirm("Clear this conversation?")) return;
  chatMessages = [];
  chatGeneration++;
  saveChat();
  renderChat();
});

// Keeps the composer above the iOS keyboard (same approach as the toast).
function updateComposerPosition() {
  const composer = document.getElementById("chat-composer");
  if (!window.visualViewport) return;
  const vv = window.visualViewport;
  const keyboardHeight = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
  composer.style.bottom = keyboardHeight > 60 ? keyboardHeight + "px" : "";
  composer.classList.toggle("keyboard-open", keyboardHeight > 60);
}

if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", updateComposerPosition);
  window.visualViewport.addEventListener("scroll", updateComposerPosition);
}

// ---------- AI settings sheet ----------

const aiSheet = document.getElementById("ai-settings");
const aiModeSelect = document.getElementById("ai-mode");
const aiProviderSelect = document.getElementById("ai-provider");
const aiKeyInput = document.getElementById("ai-key");
const aiModelInput = document.getElementById("ai-model");
const aiBaseUrlInput = document.getElementById("ai-base-url");

aiProviderSelect.innerHTML = Object.entries(AI_PROVIDERS).map(([k, p]) => `<option value="${k}">${p.label}</option>`).join("");

function syncAiSettingsForm() {
  aiModeSelect.value = aiSettings.mode;
  aiProviderSelect.value = aiSettings.provider;
  aiKeyInput.value = aiSettings.apiKey;
  aiModelInput.value = aiSettings.model;
  aiBaseUrlInput.value = aiSettings.baseUrl;
  updateAiFormState();
}

function updateAiFormState() {
  const p = AI_PROVIDERS[aiProviderSelect.value] || AI_PROVIDERS.openai;
  aiModelInput.placeholder = p.model || "model name";
  aiBaseUrlInput.placeholder = p.baseUrl || "https://your-endpoint/v1";
  document.getElementById("ai-fields").hidden = aiModeSelect.value !== "ai";
  document.getElementById("ai-base-url-row").hidden = aiProviderSelect.value !== "custom" && !aiBaseUrlInput.value;
}

aiModeSelect.addEventListener("change", updateAiFormState);
aiProviderSelect.addEventListener("change", () => {
  aiKeyInput.value = aiProviderSelect.value === aiSettings.provider ? aiSettings.apiKey : "";
  aiModelInput.value = "";
  aiBaseUrlInput.value = "";
  updateAiFormState();
});

document.getElementById("chat-settings-btn").addEventListener("click", () => {
  const opening = aiSheet.hidden;
  aiSheet.hidden = !opening;
  if (opening) syncAiSettingsForm();
});

document.getElementById("ai-cancel").addEventListener("click", () => { aiSheet.hidden = true; });

document.getElementById("ai-settings-form").addEventListener("submit", (e) => {
  e.preventDefault();
  aiSettings = {
    mode: aiModeSelect.value,
    provider: aiProviderSelect.value,
    apiKey: aiKeyInput.value.trim(),
    model: aiModelInput.value.trim(),
    baseUrl: aiBaseUrlInput.value.trim(),
  };
  if (aiSettings.mode === "ai" && !aiSettings.apiKey) {
    alert("Add an API key to use AI mode.");
    return;
  }
  if (aiSettings.mode === "ai" && aiSettings.provider === "custom" && !aiSettings.baseUrl) {
    alert("Add the base URL for your OpenAI-compatible endpoint.");
    return;
  }
  saveAiSettings(aiSettings);
  aiSheet.hidden = true;
  renderChat();
});

renderChat();
