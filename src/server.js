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

app.post("/api/shipping/quote", async (req, res) => {
  const cep = String(req.body?.cep || "").replace(/\D/g, "");
  const items = req.body?.items;
  if (!/^\d{8}$/.test(cep)) {
    return res.status(400).json({ error: "Informe um CEP válido com 8 números." });
  }
  if (!Array.isArray(items) || items.length < 1 || items.length > 10) {
    return res.status(400).json({ error: "Carrinho inválido para cotação." });
  }

  const products = [];
  for (const item of items) {
    const product = SHIPPING_PRODUCTS[item?.id];
    const quantity = Number(item?.quantity);
    if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
      return res.status(400).json({ error: "Produto ou quantidade inválida no carrinho." });
    }
    products.push({
      id: item.id,
      width: product.width,
      height: product.height,
      length: product.length,
      weight: product.weight,
      insurance_value: product.price,
      quantity
    });
  }

  const token = process.env.SUPERFRETE_TOKEN;
  const contactEmail = process.env.SUPERFRETE_USER_AGENT_EMAIL;
  if (!token || !contactEmail) {
    return res.status(503).json({
      error: "A integração da SuperFrete ainda precisa ser conectada no servidor (token de produção e e-mail técnico)."
    });
  }

  try {
    const [quoteResponse, addressResponse] = await Promise.all([
      fetch("https://api.superfrete.com/api/v0/calculator", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token.replace(/^Bearer\\s+/i, "")}`,
          "Accept": "application/json",
          "Content-Type": "application/json",
          "User-Agent": `Rei dos Patinetes/1.0 (${contactEmail})`
        },
        body: JSON.stringify({
          from: { postal_code: SHIPPING_ORIGIN_CEP },
          to: { postal_code: cep },
          services: "1,2,3,17,31,33",
          options: { own_hand: false, receipt: false, insurance_value: 0, use_insurance_value: false },
          products: products.map(product => ({
            width: product.width,
            height: product.height,
            length: product.length,
            weight: product.weight,
            quantity: product.quantity
          }))
        })
      }),
      fetch(`https://viacep.com.br/ws/${cep}/json/`)
    ]);

    const address = addressResponse.ok ? await addressResponse.json() : null;
    if (address?.erro) {
      return res.status(400).json({ error: "CEP não encontrado. Confira os números e tente novamente." });
    }

    const payload = await quoteResponse.json().catch(() => ({}));
    if (!quoteResponse.ok) {
      const detail = payload?.errors ? Object.values(payload.errors).flat().join(" ") : "";
      const message = quoteResponse.status === 401
        ? "O token de produção da SuperFrete está inválido. Confira se foi gerado no painel de produção."
        : (payload?.message || payload?.error || detail || "A SuperFrete não conseguiu calcular esse frete.");
      return res.status(quoteResponse.status === 401 ? 502 : 422).json({ error: message });
    }

    const rawQuotes = Array.isArray(payload) ? payload : (payload?.data || payload?.quotes || []);
    const quotes = rawQuotes
      .filter(q => !q?.error && q?.has_error !== true && Number.isFinite(Number(q?.price)))
      .map(q => ({
        company: String(q?.company?.name || "Transportadora"),
        service: String(q?.name || "Entrega"),
        price: Number(q.price),
        deliveryTime: q?.delivery_time ?? q?.delivery_range?.max ?? null
      }))
      .filter(q => q.price >= 0)
      .sort((a, b) => a.price - b.price);

    res.json({
      quotes,
      motoboyAvailable: address?.uf === "SP",
      estimatedPackaging: items.some(item => SHIPPING_PRODUCTS[item.id]?.estimated),
      address: address ? { city: address.localidade, state: address.uf } : null
    });
  } catch (error) {
    console.error("Shipping quote error:", error);
    res.status(502).json({ error: "Não foi possível acessar a SuperFrete agora. Tente novamente." });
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
