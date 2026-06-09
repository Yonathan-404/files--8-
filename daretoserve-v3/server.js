// server.js — Dare to Serve Campaign System (Railway / Express + Postgres)
const express = require('express');
const path = require('path');
const { Store } = require('./lib/store');
const { hash, makeToken, readToken, defaultCampaign, referralTarget, cumulativePlan, CAMPAIGN_DAYS, DISTRICTS, SAMPLE_BRANCHES } = require('./lib/campaign');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function authFrom(req) { const h = req.headers.authorization || ''; return readToken(h.replace(/^Bearer\s+/i, '')); }

// ---- aggregation helpers ----
// Entry shape: { branchId, districtId, date, officers:[{name,values:{kpiKey:num}}], visits:[...], remark }
function entryBranchTotals(entry, kpis) {
  const t = {}; kpis.forEach((k) => { t[k.key] = 0; });
  (entry.officers || []).forEach((o) => { kpis.forEach((k) => { t[k.key] += (o.values && Number(o.values[k.key])) || 0; }); });
  return t;
}
function sumTotals(list, kpis) {
  const t = {}; kpis.forEach((k) => { t[k.key] = 0; });
  list.forEach((tot) => { kpis.forEach((k) => { t[k.key] += tot[k.key] || 0; }); });
  return t;
}
function distinctDates(entries) { return new Set(entries.map((e) => e.date)).size; }

// % = cumulative actual / cumulative plan-to-date (plan = target/30 * daysElapsed)
function pctToPlan(actual, fullTarget, daysElapsed, days) {
  const plan = cumulativePlan(fullTarget, daysElapsed, days);
  return plan > 0 ? (actual / plan * 100) : 0;
}
// Build the per-branch target map (referral target derived from deposit)
function branchTargets(b) {
  return {
    deposit: b.depositTarget || 0,
    accounts: b.accountsTarget || 0,
    refdeposit: b.refdepositTarget != null ? b.refdepositTarget : referralTarget(b.depositTarget),
    hvc: b.hvcTarget || 0,
    schoolfee: b.schoolfeeTarget || 0,
    visits: b.visitsTarget || 0
  };
}
// PACE % across KPIs (actual vs cumulative plan to date), weighted.
// Each KPI's pace is capped at 200% so one KPI far over its tiny daily
// plan can't wildly inflate the blended number early in the campaign.
function overallPct(totals, targets, kpis, daysElapsed, days) {
  let s = 0, w = 0;
  kpis.forEach((k) => {
    const tgt = targets[k.key];
    if (tgt && tgt > 0) { s += Math.min(200, pctToPlan(totals[k.key] || 0, tgt, daysElapsed, days)) * k.weight; w += k.weight; }
  });
  return w > 0 ? (s / w) : 0;
}
// ACHIEVED % across KPIs (actual vs FULL campaign target), weighted. Always intuitive.
function overallAchieved(totals, targets, kpis) {
  let s = 0, w = 0;
  kpis.forEach((k) => {
    const tgt = targets[k.key];
    if (tgt && tgt > 0) { s += Math.min(100, (totals[k.key] || 0) / tgt * 100) * k.weight; w += k.weight; }
  });
  return w > 0 ? (s / w) : 0;
}
// filter entries by period
function inWeek(dateStr, startDate) {
  // week index from campaign start; returns 1..n
  const d = new Date(dateStr), s = new Date(startDate);
  const diff = Math.floor((d - s) / 86400000);
  return diff >= 0 ? (Math.floor(diff / 7) + 1) : 0;
}

// ---------- LOGIN ----------
app.post('/api/login', async (req, res) => {
  const { role, scopeId, password } = req.body || {};
  if (!role || !password) return res.status(400).json({ error: 'Missing role or password' });
  const auth = await Store.getAuth();
  if (!auth) return res.status(500).json({ error: 'System not initialized' });
  const h = hash(password);
  if (role === 'ho') {
    if (h !== auth.ho) return res.status(401).json({ error: 'Wrong password' });
    return res.json({ token: makeToken({ role: 'ho' }), role: 'ho', name: 'Head Office Campaign Department' });
  }
  if (role === 'district') {
    const d = await Store.getDistrict(scopeId);
    if (!d) return res.status(404).json({ error: 'District not found' });
    if (h !== auth.district[scopeId]) return res.status(401).json({ error: 'Wrong password' });
    return res.json({ token: makeToken({ role: 'district', scopeId }), role: 'district', name: d.name });
  }
  if (role === 'branch') {
    const b = await Store.getBranch(scopeId);
    if (!b) return res.status(404).json({ error: 'Branch not found' });
    const ok = (b.password && h === b.password) || h === auth.branchDefault;
    if (!ok) return res.status(401).json({ error: 'Wrong password' });
    return res.json({ token: makeToken({ role: 'branch', scopeId, districtId: b.districtId }), role: 'branch', name: b.name, districtId: b.districtId });
  }
  return res.status(400).json({ error: 'Unknown role' });
});

// ---------- PUBLIC DIRECTORY ----------
app.get('/api/directory', async (req, res) => {
  const districts = await Store.listDistricts();
  const branches = await Store.listBranches();
  res.json({
    districts: districts.map((d) => ({ id: d.id, name: d.name })).sort((a, b) => a.name.localeCompare(b.name)),
    branches: branches.map((b) => ({ id: b.id, name: b.name, districtId: b.districtId })).sort((a, b) => a.name.localeCompare(b.name))
  });
});

// ---------- DATA ----------
app.all('/api/data', async (req, res) => {
  const session = authFrom(req);
  if (!session) return res.status(401).json({ error: 'Not logged in' });
  const action = req.query.action || '';
  const campaign = await Store.getCampaign();
  const kpis = (campaign && campaign.kpis) || [];
  const days = (campaign && campaign.days) || CAMPAIGN_DAYS;

  // ===== BRANCH: submit a day's per-officer entry =====
  if (action === 'submitEntry') {
    if (session.role !== 'branch') return res.status(403).json({ error: 'Only branches submit entries' });
    const { date, officers, visits, remark } = req.body || {};
    if (!date || !Array.isArray(officers)) return res.status(400).json({ error: 'Missing date or officers' });
    const visitList = Array.isArray(visits) ? visits.filter((v) => v && (v.account || v.customer)) : [];
    // field-visit count derives from rows; store onto branch total by spreading? We keep visits as branch-level count.
    const entry = { branchId: session.scopeId, districtId: session.districtId, date, officers, visits: visitList, remark: remark || '', updatedAt: new Date().toISOString() };
    await Store.setEntry(entry);
    return res.json({ ok: true, entry });
  }

  // ===== BRANCH roster: list/save officers for a branch =====
  if (action === 'getOfficers') {
    const branchId = session.role === 'branch' ? session.scopeId : req.query.branchId;
    const b = await Store.getBranch(branchId);
    if (!b) return res.status(404).json({ error: 'Branch not found' });
    if (session.role === 'branch' && branchId !== session.scopeId) return res.status(403).json({ error: 'Forbidden' });
    if (session.role === 'district' && b.districtId !== session.scopeId) return res.status(403).json({ error: 'Forbidden' });
    return res.json({ officers: b.officers || [] });
  }
  if (action === 'saveOfficers') {
    if (session.role !== 'branch') return res.status(403).json({ error: 'Only branch edits its roster' });
    const b = await Store.getBranch(session.scopeId);
    b.officers = (req.body.officers || []).filter((n) => String(n).trim()).map((n) => String(n).trim());
    await Store.setBranch(b);
    return res.json({ ok: true, officers: b.officers });
  }

  // ===== BRANCH dashboard =====
  if (action === 'branchView') {
    const branchId = session.role === 'branch' ? session.scopeId : req.query.branchId;
    if (!branchId) return res.status(400).json({ error: 'Missing branchId' });
    const branch = await Store.getBranch(branchId);
    if (!branch) return res.status(404).json({ error: 'Branch not found' });
    if (session.role === 'district' && branch.districtId !== session.scopeId) return res.status(403).json({ error: 'Forbidden' });
    const entries = await Store.listEntriesByBranch(branchId);
    const elapsed = distinctDates(entries);
    const targets = branchTargets(branch);
    // branch totals
    const perDay = entries.map((e) => entryBranchTotals(e, kpis));
    const totals = sumTotals(perDay, kpis);
    // officer ranking within branch
    const offMap = {};
    entries.forEach((e) => (e.officers || []).forEach((o) => {
      if (!offMap[o.name]) { offMap[o.name] = {}; kpis.forEach((k) => offMap[o.name][k.key] = 0); }
      kpis.forEach((k) => offMap[o.name][k.key] += Number((o.values && o.values[k.key]) || 0));
    }));
    // officer share of branch target (split evenly across roster)
    const roster = branch.officers && branch.officers.length ? branch.officers : Object.keys(offMap);
    const nOff = roster.length || 1;
    const offTargets = {}; kpis.forEach((k) => offTargets[k.key] = (targets[k.key] || 0) / nOff);
    const officers = Object.keys(offMap).map((name) => ({
      name, totals: offMap[name],
      pct: overallPct(offMap[name], offTargets, kpis, elapsed, days),
      achieved: overallAchieved(offMap[name], offTargets, kpis)
    })).sort((a, b) => b.pct - a.pct);
    const visitsAll = [];
    entries.forEach((e) => (e.visits || []).forEach((v) => visitsAll.push(Object.assign({ date: e.date }, v))));
    return res.json({
      branch, kpis, days, elapsed, targets, totals,
      pct: overallPct(totals, targets, kpis, elapsed, days),
      achieved: overallAchieved(totals, targets, kpis),
      entries: entries.sort((a, b) => a.date < b.date ? 1 : -1),
      officers, visits: visitsAll
    });
  }

  // ===== DISTRICT dashboard: rank branches + officers =====
  if (action === 'districtView') {
    const districtId = session.role === 'district' ? session.scopeId : req.query.districtId;
    if (!districtId) return res.status(400).json({ error: 'Missing districtId' });
    if (session.role === 'district' && districtId !== session.scopeId) return res.status(403).json({ error: 'Forbidden' });
    if (session.role === 'branch') return res.status(403).json({ error: 'Forbidden' });
    const district = await Store.getDistrict(districtId);
    const branches = await Store.listBranchesByDistrict(districtId);
    const allEntries = await Store.listAllEntries();
    const dEntries = allEntries.filter((e) => e.districtId === districtId);
    const elapsed = distinctDates(dEntries);
    const branchRows = branches.map((b) => {
      const ent = dEntries.filter((e) => e.branchId === b.id);
      const totals = sumTotals(ent.map((e) => entryBranchTotals(e, kpis)), kpis);
      const targets = branchTargets(b);
      return { id: b.id, name: b.name, type: b.type || 'Standard', supportOfficer: b.supportOfficer || '', totals, targets, pct: overallPct(totals, targets, kpis, distinctDates(ent), days), achieved: overallAchieved(totals, targets, kpis), reportedDays: distinctDates(ent) };
    }).sort((a, b) => b.pct - a.pct);
    // officer ranking across district
    const offMap = {};
    branches.forEach((b) => {
      const ent = dEntries.filter((e) => e.branchId === b.id);
      const nOff = (b.officers && b.officers.length) || 1;
      ent.forEach((e) => (e.officers || []).forEach((o) => {
        const key = o.name + ' @ ' + b.name;
        if (!offMap[key]) { offMap[key] = { name: o.name, branch: b.name, t: {}, targets: {}, days: distinctDates(ent) }; kpis.forEach((k) => { offMap[key].t[k.key] = 0; offMap[key].targets[k.key] = (branchTargets(b)[k.key] || 0) / nOff; }); }
        kpis.forEach((k) => offMap[key].t[k.key] += Number((o.values && o.values[k.key]) || 0));
      }));
    });
    const officerRows = Object.values(offMap).map((o) => ({ name: o.name, branch: o.branch, totals: o.t, pct: overallPct(o.t, o.targets, kpis, o.days, days) })).sort((a, b) => b.pct - a.pct);
    // support-officer groups
    const groups = {};
    branchRows.forEach((b) => { const g = b.supportOfficer || 'Unassigned'; if (!groups[g]) groups[g] = { name: g, branches: 0, totals: {}, targets: {} }; groups[g].branches++; kpis.forEach((k) => { groups[g].totals[k.key] = (groups[g].totals[k.key] || 0) + (b.totals[k.key] || 0); groups[g].targets[k.key] = (groups[g].targets[k.key] || 0) + (b.targets[k.key] || 0); }); });
    const groupRows = Object.values(groups).map((g) => ({ name: g.name, branches: g.branches, totals: g.totals, pct: overallPct(g.totals, g.targets, kpis, elapsed, days), achieved: overallAchieved(g.totals, g.targets, kpis) })).sort((a, b) => b.pct - a.pct);
    const distTargets = { deposit: district.depositTarget, accounts: branchRows.reduce((s, b) => s + (b.targets.accounts || 0), 0), refdeposit: referralTarget(district.depositTarget), hvc: branchRows.reduce((s, b) => s + (b.targets.hvc || 0), 0), schoolfee: branchRows.reduce((s, b) => s + (b.targets.schoolfee || 0), 0), visits: branchRows.reduce((s, b) => s + (b.targets.visits || 0), 0) };
    const distTotals = sumTotals(branchRows.map((b) => b.totals), kpis);
    return res.json({ district, kpis, days, elapsed, distTotals, distTargets, distPct: overallPct(distTotals, distTargets, kpis, elapsed, days), distAchieved: overallAchieved(distTotals, distTargets, kpis), branchRows, officerRows, groupRows });
  }

  // ===== HO dashboard: rank districts + branches + officers =====
  if (action === 'hoView') {
    if (session.role !== 'ho') return res.status(403).json({ error: 'HO only' });
    const districts = await Store.listDistricts();
    const branches = await Store.listBranches();
    const allEntries = await Store.listAllEntries();
    const elapsed = distinctDates(allEntries);
    const goals = (campaign && campaign.goals) || {};
    const natTotals = sumTotals(allEntries.map((e) => entryBranchTotals(e, kpis)), kpis);
    const districtRows = districts.map((d) => {
      const dEnt = allEntries.filter((e) => e.districtId === d.id);
      const totals = sumTotals(dEnt.map((e) => entryBranchTotals(e, kpis)), kpis);
      const dBranches = branches.filter((b) => b.districtId === d.id);
      const targets = { deposit: d.depositTarget, accounts: dBranches.reduce((s, b) => s + (b.accountsTarget || 0), 0), refdeposit: referralTarget(d.depositTarget), hvc: dBranches.reduce((s, b) => s + (b.hvcTarget || 0), 0), schoolfee: dBranches.reduce((s, b) => s + (b.schoolfeeTarget || 0), 0), visits: dBranches.reduce((s, b) => s + (b.visitsTarget || 0), 0) };
      return { id: d.id, name: d.name, branchCount: d.branchCount, sampleBranches: dBranches.length, totals, targets, depositTarget: d.depositTarget, pct: overallPct(totals, targets, kpis, distinctDates(dEnt), days), achieved: overallAchieved(totals, targets, kpis), reportedBranches: new Set(dEnt.map((e) => e.branchId)).size };
    }).sort((a, b) => b.pct - a.pct);
    // top branches nationwide
    const branchRows = branches.map((b) => {
      const ent = allEntries.filter((e) => e.branchId === b.id);
      const totals = sumTotals(ent.map((e) => entryBranchTotals(e, kpis)), kpis);
      const targets = branchTargets(b);
      return { id: b.id, name: b.name, district: b.districtName, totals, pct: overallPct(totals, targets, kpis, distinctDates(ent), days), achieved: overallAchieved(totals, targets, kpis) };
    }).filter((b) => b.totals.deposit > 0 || b.pct > 0).sort((a, b) => b.pct - a.pct).slice(0, 20);
    // top officers nationwide
    const offMap = {};
    branches.forEach((b) => {
      const ent = allEntries.filter((e) => e.branchId === b.id); const nOff = (b.officers && b.officers.length) || 1; const bt = branchTargets(b);
      ent.forEach((e) => (e.officers || []).forEach((o) => {
        const key = o.name + ' @ ' + b.name;
        if (!offMap[key]) { offMap[key] = { name: o.name, branch: b.name, t: {}, targets: {}, days: distinctDates(ent) }; kpis.forEach((k) => { offMap[key].t[k.key] = 0; offMap[key].targets[k.key] = (bt[k.key] || 0) / nOff; }); }
        kpis.forEach((k) => offMap[key].t[k.key] += Number((o.values && o.values[k.key]) || 0));
      }));
    });
    const officerRows = Object.values(offMap).map((o) => ({ name: o.name, branch: o.branch, totals: o.t, pct: overallPct(o.t, o.targets, kpis, o.days, days), achieved: overallAchieved(o.t, o.targets, kpis) })).sort((a, b) => b.pct - a.pct).slice(0, 20);
    const natTargets = { deposit: goals.deposit, accounts: goals.accounts, refdeposit: referralTarget(goals.deposit), hvc: districtRows.reduce((s, d) => s + (d.targets.hvc || 0), 0), schoolfee: goals.schools, visits: districtRows.reduce((s, d) => s + (d.targets.visits || 0), 0) };
    return res.json({
      campaign, kpis, days, elapsed,
      national: { totals: natTotals, targets: natTargets, pct: overallPct(natTotals, natTargets, kpis, elapsed, days), achieved: overallAchieved(natTotals, natTargets, kpis), totalBranches: branches.length, reportedBranches: new Set(allEntries.map((e) => e.branchId)).size, deposit: natTotals.deposit, depositTarget: goals.deposit, accounts: natTotals.accounts, accountsTarget: goals.accounts },
      districtRows, branchRows, officerRows
    });
  }

  // ===== REPORTS: daily / weekly / monthly for any scope =====
  if (action === 'report') {
    const scope = req.query.scope || session.role; // ho | district | branch
    const period = req.query.period || 'monthly'; // daily | weekly | monthly
    const week = parseInt(req.query.week || '0', 10);
    const day = req.query.day || ''; // YYYY-MM-DD for daily
    const allEntries = await Store.listAllEntries();
    let entries = allEntries;
    let title = 'National';
    if (session.role === 'branch') { entries = allEntries.filter((e) => e.branchId === session.scopeId); const b = await Store.getBranch(session.scopeId); title = b.name; }
    else if (session.role === 'district') { entries = allEntries.filter((e) => e.districtId === session.scopeId); const d = await Store.getDistrict(session.scopeId); title = d.name; }
    if (period === 'weekly' && week > 0) entries = entries.filter((e) => inWeek(e.date, campaign.startDate) === week);
    if (period === 'daily' && day) entries = entries.filter((e) => e.date === day);
    const totals = sumTotals(entries.map((e) => entryBranchTotals(e, kpis)), kpis);
    const byDate = {};
    entries.forEach((e) => { const t = entryBranchTotals(e, kpis); if (!byDate[e.date]) { byDate[e.date] = {}; kpis.forEach((k) => byDate[e.date][k.key] = 0); } kpis.forEach((k) => byDate[e.date][k.key] += t[k.key]); });
    const trend = Object.keys(byDate).sort().map((d) => ({ date: d, totals: byDate[d] }));
    // list of dates available (for the daily picker)
    const dates = Array.from(new Set(allEntries.filter((e) => session.role === 'ho' || (session.role === 'district' ? e.districtId === session.scopeId : e.branchId === session.scopeId)).map((e) => e.date))).sort();
    return res.json({ title, period, week, day, kpis, totals, trend, days, dates, campaignName: campaign.name });
  }

  // ===== DISTRICT/HO: bulk target upload (+ type, support officer) =====
  if (action === 'uploadTargets') {
    if (session.role !== 'district' && session.role !== 'ho') return res.status(403).json({ error: 'Forbidden' });
    const rows = (req.body && req.body.rows) || [];
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'No rows provided' });
    const scopeDistrict = session.role === 'district' ? session.scopeId : null;
    const all = await Store.listBranches();
    let updated = 0; const unmatched = [];
    const num = (v) => { const n = Number(String(v).replace(/[,\s'"]|ETB/gi, '')); return isNaN(n) ? 0 : n; };
    for (const r of rows) {
      const nameKey = String(r.branch || r.name || '').trim().toLowerCase();
      if (!nameKey) continue;
      const m = all.find((b) => b.name.toLowerCase() === nameKey && (!scopeDistrict || b.districtId === scopeDistrict));
      if (!m) { unmatched.push(r.branch || r.name); continue; }
      if (r.type) m.type = String(r.type).trim();
      if (r.supportofficer !== undefined && r.supportofficer !== '') m.supportOfficer = String(r.supportofficer).trim();
      if (r.deposit !== undefined && r.deposit !== '') { m.depositTarget = num(r.deposit); m.refdepositTarget = referralTarget(m.depositTarget); }
      if (r.accounts !== undefined && r.accounts !== '') m.accountsTarget = num(r.accounts);
      if (r.hvc !== undefined && r.hvc !== '') m.hvcTarget = num(r.hvc);
      if (r.schoolfee !== undefined && r.schoolfee !== '') m.schoolfeeTarget = num(r.schoolfee);
      if (r.visits !== undefined && r.visits !== '') m.visitsTarget = num(r.visits);
      await Store.setBranch(m); updated++;
    }
    return res.json({ ok: true, updated, unmatched });
  }
  if (action === 'branchTargets') {
    const districtId = session.role === 'district' ? session.scopeId : req.query.districtId;
    if (session.role === 'branch') return res.status(403).json({ error: 'Forbidden' });
    if (session.role === 'district' && districtId !== session.scopeId) return res.status(403).json({ error: 'Forbidden' });
    const branches = districtId ? await Store.listBranchesByDistrict(districtId) : await Store.listBranches();
    return res.json({ branches: branches.map((b) => ({ id: b.id, name: b.name, type: b.type || 'Standard', supportOfficer: b.supportOfficer || '', deposit: b.depositTarget || 0, accounts: b.accountsTarget || 0, refdeposit: b.refdepositTarget != null ? b.refdepositTarget : referralTarget(b.depositTarget), hvc: b.hvcTarget || 0, schoolfee: b.schoolfeeTarget || 0, visits: b.visitsTarget || 0 })) });
  }

  if (action === 'setCampaign') {
    if (session.role !== 'ho') return res.status(403).json({ error: 'HO only' });
    if (!req.body || !req.body.campaign) return res.status(400).json({ error: 'Missing campaign' });
    await Store.setCampaign(req.body.campaign);
    return res.json({ ok: true });
  }

  return res.status(400).json({ error: 'Unknown action' });
});

// ---------- INIT / SEED ----------
async function runSeed(reset) {
  const existing = await Store.getCampaign();
  if (!existing || reset) await Store.setCampaign(defaultCampaign());
  for (const d of DISTRICTS) await Store.setDistrict({ id: d.id, name: d.name, branchCount: d.branchCount, junePlan: d.junePlan, depositTarget: d.depositTarget, schoolTarget: d.schoolTarget });
  let count = 0; const TYPES = ['Standard', 'Corporate', 'Premium'];
  for (const d of DISTRICTS) {
    const names = SAMPLE_BRANCHES[d.id] || [];
    const per = names.length ? Math.round(d.depositTarget / names.length) : 0;
    let ti = 0;
    for (const nm of names) {
      const id = d.id + '__' + nm.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      const cur = await Store.getBranch(id);
      await Store.setBranch({
        id, name: nm, districtId: d.id, districtName: d.name,
        type: (cur && cur.type) || TYPES[ti++ % 3],
        supportOfficer: (cur && cur.supportOfficer) || '',
        depositTarget: (cur && cur.depositTarget) || per,
        refdepositTarget: (cur && cur.refdepositTarget) || referralTarget((cur && cur.depositTarget) || per),
        accountsTarget: (cur && cur.accountsTarget) || 720,
        hvcTarget: (cur && cur.hvcTarget) || 60,
        schoolfeeTarget: (cur && cur.schoolfeeTarget) || 30,
        visitsTarget: (cur && cur.visitsTarget) || 90,
        officers: (cur && cur.officers) || [],
        password: (cur && cur.password) || null
      });
      count++;
    }
  }
  let auth = await Store.getAuth();
  if (!auth || reset) {
    auth = { ho: hash(process.env.HO_PASSWORD || 'BoA-HO-2026'), district: {}, branchDefault: hash(process.env.BRANCH_PASSWORD || 'BoA-Branch-2026') };
    for (const d of DISTRICTS) auth.district[d.id] = hash((process.env.DISTRICT_PASSWORD || 'BoA-District') + '-' + d.id);
    await Store.setAuth(auth);
  }
  return { districts: DISTRICTS.length, branches: count };
}
app.get('/api/seed', async (req, res) => {
  if (process.env.SEED_TOKEN && req.query.token !== process.env.SEED_TOKEN) return res.status(401).json({ error: 'Unauthorized' });
  const out = await runSeed(req.query.reset === '1');
  res.json({ ok: true, ...out });
});

const PORT = process.env.PORT || 3000;
async function boot() { await Store.init(); const r = await runSeed(false); console.log('Seed ready:', r); }
if (require.main === module) {
  boot().then(() => app.listen(PORT, () => console.log('Dare to Serve running on :' + PORT))).catch((e) => { console.error('Startup failed:', e); process.exit(1); });
}
module.exports = { app, boot, runSeed };
