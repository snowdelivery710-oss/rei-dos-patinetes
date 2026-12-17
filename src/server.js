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

// CashinPay integration is intentionally not simulated. Add its official API
// endpoint, auth method and webhook signature validation before enabling Pix.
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
