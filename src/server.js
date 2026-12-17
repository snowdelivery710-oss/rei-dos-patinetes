import express from "express";
import pg from "pg";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 10000;
const pool = process.env.DATABASE_URL ? new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
}) : null;

app.use(express.json());
app.use(express.static(path.join(__dirname, "../public")));

const SHIPPING_ORIGIN_CEP = "04533010";
const SHIPPING_PRODUCTS = {
  m1lite: { name: "HONEYWHALE M1 Lite", width: 19, height: 41, length: 104.4, weight: 16.13, estimated: false, price: 299 },
  m2pro: { name: "HONEYWHALE M2 Pro", width: 53, height: 15.5, length: 110.5, weight: 15, estimated: false, price: 429 },
  s09pro: { name: "FOSTON S09 Pro", width: 50.5, height: 15, length: 108.5, weight: 15, estimated: false, price: 259 },
  z20pro: { name: "POLARES Z20 Pro", width: 47, height: 54, length: 113, weight: 15, estimated: true, price: 299 },
  m2maxb: { name: "HONEYWHALE M2 MAX-B", width: 15.5, height: 55, length: 115.5, weight: 19, estimated: false, price: 699 },
  driftgt4400: { name: "FOSTON Drift GT4400", width: 54, height: 23, length: 68, weight: 15, estimated: false, price: 599 },
  x4pro: { name: "FOSTON X4 Pro", width: 25, height: 60, length: 125, weight: 20, estimated: true, price: 599 }
};

app.get("/api/health", async (_req, res) => {
  try {
    if (pool) await pool.query("SELECT 1");
    res.json({ ok: true, database: pool ? "connected" : "not_configured" });
  } catch {
    res.status(503).json({ ok: false, database: "error" });
  }
});

app.get("/api/config", (_req, res) => {
  res.json({ storeName: "Rei dos Patinetes", pixEnabled: false });
});

async function geocodeCep(cep) {
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.search = new URLSearchParams({
    postalcode: cep,
    country: "Brazil",
    format: "jsonv2",
    limit: "1"
  }).toString();
  const response = await fetch(url, {
    headers: { "User-Agent": "ReiDosPatinetes/1.0 (snowdelivery710@gmail.com)", "Accept": "application/json" }
  });
  if (!response.ok) throw new Error("Não foi possível localizar a região desse CEP.");
  const results = await response.json();
  if (!Array.isArray(results) || !results.length) throw new Error("Não encontramos a região desse CEP para estimar a entrega.");
  return { lat: Number(results[0].lat), lon: Number(results[0].lon) };
}

async function estimateRoadDistanceKm(from, to) {
  const url = `https://router.project-osrm.org/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`;
  const response = await fetch(url);
  if (!response.ok) throw new Error("Não foi possível calcular a distância da entrega agora.");
  const data = await response.json();
  const meters = data?.routes?.[0]?.distance;
  if (!Number.isFinite(meters)) throw new Error("Não encontramos uma rota para esse CEP.");
  return meters / 1000;
}

app.post("/api/shipping/quote", async (req, res) => {
  const cep = String(req.body?.cep || "").replace(/\\D/g, "");
  const items = req.body?.items;
  if (!/^\\d{8}$/.test(cep)) {
    return res.status(400).json({ error: "Informe um CEP válido com 8 números." });
  }
  if (!Array.isArray(items) || items.length < 1 || items.length > 10) {
    return res.status(400).json({ error: "Carrinho inválido para cotação." });
  }
  for (const item of items) {
    const quantity = Number(item?.quantity);
    if (!SHIPPING_PRODUCTS[item?.id] || !Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
      return res.status(400).json({ error: "Produto ou quantidade inválida no carrinho." });
    }
  }

  try {
    const [addressResponse, origin, destination] = await Promise.all([
      fetch(`https://viacep.com.br/ws/${cep}/json/`),
      geocodeCep(SHIPPING_ORIGIN_CEP),
      geocodeCep(cep)
    ]);
    const address = addressResponse.ok ? await addressResponse.json() : null;
    if (address?.erro) {
      return res.status(400).json({ error: "CEP não encontrado. Confira os números e tente novamente." });
    }
    const distanceKm = await estimateRoadDistanceKm(origin, destination);
    const price = Math.round((25 + distanceKm * 3) * 100) / 100;
    return res.json({
      quotes: [{
        company: "Entrega por distância",
        service: "Valor estimado",
        price,
        deliveryTime: null
      }],
      distanceKm: Math.round(distanceKm * 10) / 10,
      motoboyAvailable: address?.uf === "SP",
      address: address ? { city: address.localidade, state: address.uf } : null,
      estimate: true
    });
  } catch (error) {
    console.error("Distance shipping estimate error:", error);
    return res.status(502).json({ error: error.message || "Não foi possível estimar o frete agora. Tente novamente." });
  }
});

// CashinPay integration is not enabled; do not simulate payment.
app.post("/api/orders", async (req, res) => {
  const { customer, phone, cep, items } = req.body || {};
  if (!customer || !phone || !cep || !Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: "Dados do pedido incompletos." });
  }
  if (!pool) return res.status(503).json({ error: "Banco de dados ainda não configurado." });
  try {
    const result = await pool.query(
      `INSERT INTO orders (customer, phone, cep, items, status)
       VALUES ($1,$2,$3,$4,'pending') RETURNING id`,
      [customer, phone, cep, JSON.stringify(items)]
    );
    res.status(201).json({ orderId: result.rows[0].id, status: "pending", payment: "Pix ainda não ativado" });
  } catch {
    res.status(500).json({ error: "Não foi possível registrar o pedido." });
  }
});

app.listen(PORT, "0.0.0.0", () => console.log(`Rei dos Patinetes listening on ${PORT}`));
