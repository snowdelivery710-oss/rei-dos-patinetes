import express from "express";
import pg from "pg";
import path from "node:path";
import QRCode from "qrcode";
import { fileURLToPath } from "node:url";

const app = express();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 10000;
const pool = process.env.DATABASE_URL ? new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
}) : null;

app.use(express.json({ limit: "1mb", verify: (req, _res, buf) => { req.rawBody = Buffer.from(buf); } }));
app.use(express.static(path.join(__dirname, "../public")));

const SHIPPING_ORIGIN_CEP = "04533010";
const SHIPPING_PRODUCTS = {
  m1lite: { name: "HONEYWHALE M1 Lite", width: 19, height: 41, length: 104.4, weight: 16.13, estimated: false, price: 299 },
  m2pro: { name: "HONEYWHALE M2 Pro", width: 53, height: 15.5, length: 110.5, weight: 15, estimated: false, price: 429 },
  s09pro: { name: "FOSTON S09 Pro", width: 50.5, height: 15, length: 108.5, weight: 15, estimated: false, price: 259 },
  z20pro: { name: "POLARES Z20 Premium", width: 47, height: 54, length: 113, weight: 15, estimated: true, price: 899.99 },
  e2infantil: { name: "HONEYWHALE E2 Infantil", width: 35, height: 20, length: 85, weight: 7, estimated: true, price: 359.99 },
  bw386: { name: "IMPORTWAY BW386 Infantil", width: 35, height: 20, length: 85, weight: 5, estimated: true, price: 487.99 },
  scooter500120: { name: "Scooter Elétrica 500W – 120 kg", width: 50, height: 25, length: 110, weight: 15, estimated: true, price: 999.99 },
  scooter1000w: { name: "Patinete Elétrico 1000W", width: 55, height: 30, length: 115, weight: 20, estimated: true, price: 999.99 },
  driftbrabinha: { name: "Triciclo Drift 350W Brabinha", width: 60, height: 70, length: 110, weight: 25, estimated: true, price: 799.99 },
  m2maxb: { name: "HONEYWHALE M2 MAX-B", width: 15.5, height: 55, length: 115.5, weight: 19, estimated: false, price: 699 },
  driftgt4400: { name: "FOSTON Drift GT4400", width: 54, height: 23, length: 68, weight: 15, estimated: false, price: 599 },
  x4pro: { name: "FOSTON X4 Pro", width: 25, height: 60, length: 125, weight: 20, estimated: true, price: 599 },
  itemteste: { name: "ITEM DE TESTE — TEMPORÁRIO", width: 10, height: 10, length: 10, weight: 1, estimated: true, price: 10 }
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

async function lookupCep(cep) {
  const response = await fetch(`https://viacep.com.br/ws/${cep}/json/`);
  if (!response.ok) throw new Error("Não foi possível consultar esse CEP agora.");
  const address = await response.json();
  if (address?.erro || !address?.localidade || !address?.uf) {
    throw new Error("CEP não encontrado. Confira os números e tente novamente.");
  }
  return address;
}

async function geocodeRegion(address) {
  const city = String(address.localidade || "").trim();
  const state = String(address.uf || "").trim();
  if (!city || !state) throw new Error("O CEP não retornou cidade e estado.");

  // Tenta primeiro o Nominatim; se estiver indisponível ou não localizar,
  // usa o serviço de geocodificação do Open-Meteo como alternativa.
  const candidates = [
    [address.logradouro, address.bairro, city, state, "Brasil"].filter(Boolean).join(", "),
    [address.bairro, city, state, "Brasil"].filter(Boolean).join(", "),
    [city, state, "Brasil"].join(", ")
  ];
  for (const query of [...new Set(candidates)]) {
    try {
      const url = new URL("https://nominatim.openstreetmap.org/search");
      url.search = new URLSearchParams({ q: query, format: "jsonv2", limit: "1" }).toString();
      const response = await fetch(url, {
        headers: { "User-Agent": "ReiDosPatinetes/1.0", "Accept": "application/json" },
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) continue;
      const results = await response.json();
      if (Array.isArray(results) && results.length) {
        const lat = Number(results[0].lat);
        const lon = Number(results[0].lon);
        if (Number.isFinite(lat) && Number.isFinite(lon)) return { lat, lon };
      }
    } catch (_) {
      // Continua para o próximo serviço de localização.
    }
  }

  try {
    const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
    url.search = new URLSearchParams({ name: city, count: "10", language: "pt", format: "json" }).toString();
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (response.ok) {
      const data = await response.json();
      const stateNames = {
        AC:"Acre", AL:"Alagoas", AP:"Amapá", AM:"Amazonas", BA:"Bahia",
        CE:"Ceará", DF:"Distrito Federal", ES:"Espírito Santo", GO:"Goiás",
        MA:"Maranhão", MT:"Mato Grosso", MS:"Mato Grosso do Sul", MG:"Minas Gerais",
        PA:"Pará", PB:"Paraíba", PR:"Paraná", PE:"Pernambuco", PI:"Piauí",
        RJ:"Rio de Janeiro", RN:"Rio Grande do Norte", RS:"Rio Grande do Sul",
        RO:"Rondônia", RR:"Roraima", SC:"Santa Catarina", SP:"São Paulo",
        SE:"Sergipe", TO:"Tocantins"
      };
      const expectedState = stateNames[state.toUpperCase()] || state;
      const normalize = value => String(value || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase().trim();
      const match = (data.results || []).find(item =>
        String(item.country_code || "").toUpperCase() === "BR" &&
        normalize(item.admin1) === normalize(expectedState) &&
        normalize(item.name) === normalize(city)
      );
      if (match && Number.isFinite(Number(match.latitude)) && Number.isFinite(Number(match.longitude))) {
        return { lat: Number(match.latitude), lon: Number(match.longitude) };
      }
    }
  } catch (_) {
    // A mensagem final abaixo será exibida se os dois serviços falharem.
  }

  throw new Error("Não conseguimos localizar a cidade desse CEP para estimar a entrega.");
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

async function calculateShipping(cep) {
  const [address, originAddress] = await Promise.all([lookupCep(cep), lookupCep(SHIPPING_ORIGIN_CEP)]);
  const [origin, destination] = await Promise.all([geocodeRegion(originAddress), geocodeRegion(address)]);
  const distanceKm = await estimateRoadDistanceKm(origin, destination);
  return { address, distanceKm, price: Math.round((25 + distanceKm * 3) * 100) / 100 };
}

app.post("/api/shipping/quote", async (req, res) => {
  const cep = String(req.body?.cep || "").replace(/\D/g, "");
  const items = req.body?.items;
  if (!/^\d{8}$/.test(cep)) {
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

  if (items.every(item => item?.id === "itemteste")) {
    return res.json({ quotes: [{ company: "Frete grátis de teste", service: "Entrega grátis", price: 0, deliveryTime: null }], distanceKm: 0, motoboyAvailable: false, estimate: true });
  }

  try {
    const { address, distanceKm, price } = await calculateShipping(cep);
    const subtotal = items.reduce((sum, item) => sum + SHIPPING_PRODUCTS[item.id].price * Number(item.quantity), 0);
    const standardPrice = subtotal > 799.99 ? 0 : price;
    const quotes = [{
      method: "standard",
      company: "SEDEX",
      service: standardPrice === 0 ? "Frete grátis para pedidos acima de R$ 799,99" : "Frete calculado pelo CEP",
      price: standardPrice,
      deliveryTime: null
    }];
    const motoboyAvailable = address?.uf === "SP";
    if (motoboyAvailable) {
      quotes.push({
        method: "motoboy",
        company: "Motoboy",
        service: "R$ 40,00 fixos + R$ 2,00 por km",
        price: Math.round((40 + distanceKm * 2) * 100) / 100,
        deliveryTime: null
      });
    }
    return res.json({
      quotes,
      distanceKm: Math.round(distanceKm * 10) / 10,
      motoboyAvailable,
      address: address ? { city: address.localidade, state: address.uf } : null,
      estimate: true
    });
  } catch (error) {
    console.error("Distance shipping estimate error:", error);
    return res.status(502).json({ error: error.message || "Não foi possível estimar o frete agora. Tente novamente." });
  }
});

// Pagamento temporariamente desativado durante a troca do provedor Pix.
app.post("/api/orders", (_req, res) => {
  return res.status(503).json({ error: "O pagamento Pix está em atualização. Tente novamente em breve." });
});

const sacSubmissionTimes = new Map();
app.post("/api/sac", async (req, res) => {
 const ip=String(req.ip||req.socket.remoteAddress||"unknown"),now=Date.now();
 if(now-(sacSubmissionTimes.get(ip)||0)<60000)return res.status(429).json({error:"Aguarde um minuto antes de enviar outra mensagem."});
 const name=String(req.body?.name||"").trim(),email=String(req.body?.email||"").trim(),subject=String(req.body?.subject||"").trim(),message=String(req.body?.message||"").trim();
 if(String(req.body?.website||"").trim())return res.json({ok:true});
 if(name.length<2||name.length>100||!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)||email.length>254||subject.length<3||subject.length>120||message.length<10||message.length>4000)return res.status(400).json({error:"Confira os campos: nome, e-mail, assunto e mensagem."});
 if(!process.env.RESEND_API_KEY)return res.status(503).json({error:"O atendimento por e-mail está sendo configurado. Tente novamente em breve."});
 try{
  const r=await fetch("https://api.resend.com/emails",{method:"POST",headers:{Authorization:"Bearer "+process.env.RESEND_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({from:"Rei dos Patinetes <onboarding@resend.dev>",to:["astolfogomes0@gmail.com"],reply_to:email,subject:"SAC - "+subject,text:"Nova mensagem pelo SAC do site\\n\\nNome: "+name+"\\nE-mail: "+email+"\\nAssunto: "+subject+"\\n\\nMensagem:\\n"+message}),signal:AbortSignal.timeout(15000)});
  if(!r.ok){const d=await r.json().catch(()=>({}));console.error("SAC email delivery failed:",d?.message||r.status);return res.status(502).json({error:"Não foi possível enviar agora. Tente novamente mais tarde."});}
  sacSubmissionTimes.set(ip,now);return res.json({ok:true});
 }catch(e){console.error("SAC email error:",e.message);return res.status(502).json({error:"Falha ao enviar a mensagem. Tente novamente mais tarde."});}
});
app.get("/api/orders/:id", async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados indisponível." });
  if (!/^\\d+$/.test(req.params.id)) return res.status(400).json({ error: "Pedido inválido." });
  try {
    const result = await pool.query("SELECT id,status,total,created_at,paid_at FROM orders WHERE id=$1", [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: "Pedido não encontrado." });
    res.json(result.rows[0]);
  } catch {
    res.status(500).json({ error: "Não foi possível consultar o pedido." });
  }
});

async function initializeDatabase() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id BIGSERIAL PRIMARY KEY,
      customer TEXT NOT NULL,
      phone TEXT NOT NULL,
      cep VARCHAR(8) NOT NULL,
      items JSONB NOT NULL,
      subtotal NUMERIC(12,2) NOT NULL DEFAULT 0,
      shipping_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      total NUMERIC(12,2) NOT NULL DEFAULT 0,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      gateway_transaction_id TEXT UNIQUE,
      pix_payload TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      paid_at TIMESTAMPTZ
    )
  `);
  await pool.query("CREATE INDEX IF NOT EXISTS orders_status_created_idx ON orders(status, created_at DESC)");
}

initializeDatabase().then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Rei dos Patinetes listening on ${PORT}`);
  });
}).catch(error => {
  console.error("Database initialization failed:", error);
  process.exit(1);
});
