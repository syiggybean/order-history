import db from "./db.server";
import { runBulkQuery } from "./bulk.server";
import { errorMessage } from "./preorders.server";
import { LoyaltyError, customerKey, getProgram, recount, setBirthday } from "./loyalty.server";

// ---------------------------------------------------------------------------
// Carrying Smile.io balances over to Yiggybeans.
//
// Smile.io → Customers → Filter and export gives a CSV with each customer's
// email and "Points balance" (and date of birth). Each customer with points
// is matched to their Shopify customer by email, becomes a member, and gets one
// "Smile.io balance carried over" entry. Running it again with a newer export
// sets that entry to the new balance (never adds it twice). Staff-removed
// members are left out.
// ---------------------------------------------------------------------------

const REF = "import:smile";

// A small CSV reader (quoted fields, commas and newlines inside quotes)
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  const s = String(text ?? "").replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}

const norm = (h) => String(h ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// "MM-DD" from a date of birth however it's written (2000-03-07, 03/07/2000, 03-07)
export function birthdayOf(v) {
  const t = String(v ?? "").trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = t.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-]\d{2,4})?$/);
  if (m) return `${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return null;
}

// The export's rows: [{ email, points, birthday }], plus what was found
export function readSmileExport(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) throw new LoyaltyError("That file has no customers in it.");
  const head = rows[0].map(norm);
  const col = (...tests) => head.findIndex((h) => tests.some((t) => (t instanceof RegExp ? t.test(h) : h === t)));
  const email = col("email", "email address", "customer email", /\bemail\b/);
  const points = col("points balance", "points", "point balance", /points? balance/, /^points\b/);
  const dob = col("date of birth", "birthday", "birth date", /birth/);
  if (email < 0) throw new LoyaltyError("Couldn't find an email column in that file. Use the CSV from Smile.io → Customers → Filter and export.");
  if (points < 0) throw new LoyaltyError("Couldn't find a points balance column in that file. Include Points balance when you export from Smile.io.");
  const seen = new Map();
  let bad = 0;
  for (const r of rows.slice(1)) {
    const e = String(r[email] ?? "").trim().toLowerCase();
    const p = Number(String(r[points] ?? "").replace(/[,\s]/g, ""));
    if (!e || !e.includes("@") || !Number.isFinite(p)) {
      bad++;
      continue;
    }
    // The same email twice: the larger balance
    const prev = seen.get(e);
    if (!prev || p > prev.points) seen.set(e, { email: e, points: Math.round(p), birthday: dob >= 0 ? birthdayOf(r[dob]) : null });
  }
  const list = [...seen.values()];
  return { rows: list, withPoints: list.filter((x) => x.points > 0).length, total: list.reduce((n, x) => n + Math.max(0, x.points), 0), skipped: bad, hasBirthdays: dob >= 0 };
}

// What an import would do, before doing it
export function previewImport(text, ratio) {
  const r = readSmileExport(text);
  const k = Number(ratio) > 0 ? Number(ratio) : 1;
  return {
    customers: r.rows.length,
    withPoints: r.withPoints,
    smilePoints: r.total,
    yiggybeans: r.rows.reduce((n, x) => n + Math.max(0, Math.round(x.points * k)), 0),
    skipped: r.skipped,
    birthdays: r.rows.filter((x) => x.birthday).length,
    sample: r.rows.filter((x) => x.points > 0).slice(0, 5).map((x) => ({ email: x.email, points: x.points, yiggybeans: Math.round(x.points * k) })),
  };
}

// ---------------------------------------------------------------------------
// The import itself: a background job (Shopify's customers are read in one
// bulk query, then each balance is written)
// ---------------------------------------------------------------------------

const jobs = new Map(); // shop -> job

export const importStatus = (shop) => {
  const j = jobs.get(shop);
  return j ? { ...j, unmatched: j.unmatched.slice(0, 2000) } : null;
};

const CUSTOMERS = `{
  customers {
    edges { node { id defaultEmailAddress { emailAddress } } }
  }
}`;

export function startImport(shop, admin, text, ratio, user) {
  const cur = jobs.get(shop);
  if (cur?.state === "running") throw new LoyaltyError("An import is already running.");
  const read = readSmileExport(text);
  const k = Number(ratio);
  if (!(k > 0 && k <= 1000)) throw new LoyaltyError("Enter how many Yiggybeans one Smile.io point is worth (e.g. 1).");
  const job = {
    state: "running",
    step: "Reading customers from Shopify",
    startedAt: new Date().toISOString(),
    by: user?.name ?? null,
    ratio: k,
    total: read.rows.length,
    done: 0,
    added: 0,
    updated: 0,
    unchanged: 0,
    zero: 0,
    removed: 0,
    birthdays: 0,
    yiggybeans: 0,
    unmatched: [],
    error: null,
  };
  jobs.set(shop, job);
  runImport(shop, admin, read.rows, k, job).catch((e) => {
    job.state = "failed";
    job.error = errorMessage(e);
    console.error(`[loyalty] ${shop}: Smile.io import failed:`, job.error);
  });
  return importStatus(shop);
}

export async function runImport(shop, admin, rows, ratio, job) {
  const program = await getProgram(shop);
  // Every Shopify customer's email → id
  const lines = await runBulkQuery(admin, CUSTOMERS, { label: "Reading customers", onProgress: (m) => (job.step = m) });
  const idOf = new Map();
  for (const l of lines) {
    const e = l?.defaultEmailAddress?.emailAddress?.toLowerCase();
    if (e && l.id && !idOf.has(e)) idOf.set(e, customerKey(l.id));
  }
  job.step = "Carrying balances over";
  // Imported members join from the open date (so earlier orders don't count),
  // or now if the program has no open date
  const joinedAt = program.openFrom ? new Date(`${program.openFrom}T08:00:00Z`) : new Date();
  for (const r of rows) {
    job.done++;
    const key = idOf.get(r.email);
    if (!key) {
      if (r.points > 0) job.unmatched.push({ email: r.email, points: r.points });
      continue;
    }
    const want = Math.max(0, Math.round(r.points * ratio));
    let m = await db.loyaltyMember.findUnique({ where: { shop_customerId: { shop, customerId: key } } });
    if (m && m.status !== "active") {
      job.removed++;
      continue;
    }
    const entry = await db.loyaltyEntry.findFirst({ where: { shop, customerId: key, ref: REF } });
    if (!want && !entry) {
      job.zero++;
      continue;
    }
    if (!m) {
      try {
        m = await db.loyaltyMember.create({ data: { shop, customerId: key, via: "import", email: r.email, addedBy: job.by, joinedAt } });
      } catch (e) {
        if (e?.code !== "P2002") throw e;
        m = await db.loyaltyMember.findUnique({ where: { shop_customerId: { shop, customerId: key } } });
      }
    }
    if (!entry) {
      await db.loyaltyEntry.create({
        data: { shop, customerId: key, points: want, kind: "import", ref: REF, status: "available", availableAt: new Date(), note: "Smile.io balance carried over", by: job.by },
      });
      job.added++;
    } else if (entry.points !== want || entry.status === "void") {
      // A lower balance than last time never takes the member below 0
      const bal = Math.max(0, (await recount(shop, key))?.points ?? 0);
      const live = entry.status === "void" ? 0 : entry.points;
      await db.loyaltyEntry.update({ where: { id: entry.id }, data: { points: Math.max(want, live - bal), status: "available" } });
      job.updated++;
    } else job.unchanged++;
    job.yiggybeans += want;
    if (r.birthday && !m.birthday) {
      try {
        await setBirthday(shop, key, r.birthday, { staff: true });
        job.birthdays++;
      } catch {
        /* a date Smile.io had that isn't a real day: skipped */
      }
    }
    await recount(shop, key);
  }
  job.state = "done";
  job.step = "Done";
  job.finishedAt = new Date().toISOString();
  console.log(
    `[loyalty] ${shop}: Smile.io import by ${job.by ?? "staff"}: ${job.added} added, ${job.updated} updated, ${job.unchanged} unchanged, ${job.unmatched.length} not found in Shopify`,
  );
  return job;
}
