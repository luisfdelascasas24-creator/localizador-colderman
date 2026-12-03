// Sincroniza el stock de Bsale hacia Firestore (documento localizador/compresores-stock).
// Se ejecuta desde GitHub Actions. Variables de entorno:
//   BSALE_TOKEN   (secreto, obligatorio)
//   BSALE_OFFICE  nombre de la sucursal/bodega (por defecto "Casa Matriz"); "TODAS" suma todas
//   FIREBASE_PROJECT_ID, FIREBASE_API_KEY
const TOKEN = process.env.BSALE_TOKEN;
const OFFICE = (process.env.BSALE_OFFICE || "Casa Matriz").trim();
const PROJECT = process.env.FIREBASE_PROJECT_ID;
const API_KEY = process.env.FIREBASE_API_KEY;
const STOCK_DOC = "compresores-stock";
const BSALE = "https://api.bsale.cl/v1";

if (!TOKEN) throw new Error("Falta el secreto BSALE_TOKEN");
if (!PROJECT || !API_KEY) throw new Error("Faltan FIREBASE_PROJECT_ID / FIREBASE_API_KEY");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bsale(path) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(`${BSALE}${path}`, { headers: { access_token: TOKEN, Accept: "application/json" } });
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) { await sleep(1500 * attempt); continue; }
    throw new Error(`Bsale ${res.status} en ${path.split("?")[0]}`);
  }
  throw new Error(`Bsale no respondio en ${path.split("?")[0]}`);
}

async function pages(path) {
  const items = [];
  const limit = 50;
  for (let offset = 0; ; offset += limit) {
    const sep = path.includes("?") ? "&" : "?";
    const data = await bsale(`${path}${sep}limit=${limit}&offset=${offset}`);
    const batch = data.items || [];
    items.push(...batch);
    if (batch.length < limit) break;
    await sleep(120);
  }
  return items;
}

async function resolveOffice() {
  if (OFFICE.toUpperCase() === "TODAS") return null;
  const offices = await pages("/offices.json");
  const found = offices.find((o) => (o.name || "").toLowerCase().includes(OFFICE.toLowerCase()));
  if (!found) throw new Error(`No encontre la sucursal "${OFFICE}". Disponibles: ${offices.map((o) => o.name).join(", ")}`);
  console.log(`Sucursal: ${found.name} (id ${found.id})`);
  return found.id;
}

const docUrl = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/localizador/${STOCK_DOC}`;

async function readCurrent() {
  const res = await fetch(`${docUrl}?key=${API_KEY}`);
  if (res.status === 404) return {};
  if (!res.ok) throw new Error(`Firestore lectura ${res.status}`);
  const j = await res.json();
  try { return JSON.parse(j.fields.value.stringValue).values || {}; } catch { return {}; }
}

function santiagoStamp() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("es-CL", {
      timeZone: "America/Santiago", day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(new Date()).map((x) => [x.type, x.value])
  );
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

async function main() {
  const officeId = await resolveOffice();
  const path = `/stocks.json?expand=[variant]${officeId ? `&officeid=${officeId}` : ""}`;
  const rows = await pages(path);

  const fresh = {};
  for (const r of rows) {
    const sku = String(r.variant?.code ?? "").trim().toUpperCase();
    if (!sku) continue;
    fresh[sku] = (fresh[sku] || 0) + Number(r.quantity || 0);
  }
  const n = Object.keys(fresh).length;
  console.log(`Bsale devolvio ${rows.length} filas, ${n} SKU distintos`);

  // Seguridad: si Bsale responde casi vacio, no se pisa el stock existente.
  if (n < 100) throw new Error(`Solo ${n} SKU: parece una respuesta incompleta, no se actualiza.`);

  // SKU que ya estaban y ya no aparecen en Bsale quedan en 0.
  const previous = await readCurrent();
  const values = {};
  Object.keys(previous).forEach((k) => (values[k] = 0));
  Object.assign(values, fresh);

  const payload = JSON.stringify({ date: santiagoStamp(), values });
  const res = await fetch(`${docUrl}?key=${API_KEY}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fields: {
        value: { stringValue: payload },
        updatedAt: { timestampValue: new Date().toISOString() },
      },
    }),
  });
  if (!res.ok) throw new Error(`Firestore escritura ${res.status}: ${(await res.text()).slice(0, 200)}`);
  console.log(`Stock actualizado (${Object.keys(values).length} SKU) a las ${santiagoStamp()}`);
}

main().catch((e) => { console.error("ERROR:", e.message); process.exit(1); });
