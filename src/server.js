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
  res.json({ storeName: "Rei dos Patinetes", pixEnabled: Boolean(pool && process.env.ICEBANK_API_KEY) });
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

const ICEBANK_API_URL = "https://icepagamentos.com/api/v1";

async function icebankRequest(endpoint, options = {}) {
  if (!process.env.ICEBANK_API_KEY) throw new Error("Pix não configurado no servidor.");
  const response = await fetch(ICEBANK_API_URL + endpoint, {
    ...options,
    headers: {
      Authorization: `Bearer ${process.env.ICEBANK_API_KEY}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.success === false) {
    console.error("IceBank API:", response.status, body?.message || body?.error || "Falha");
    throw new Error(body?.message || body?.error || "A IceBank recusou a solicitação Pix.");
  }
  return body?.data ?? body;
}

const roundMoney = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

app.post("/api/orders", async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados indisponível." });
  if (!process.env.ICEBANK_API_KEY) return res.status(503).json({ error: "Pix ainda não configurado." });

  const customer = req.body?.customer || {};
  const name = String(customer.name || "").trim();
  const email = String(customer.email || "").trim();
  const phone = String(customer.phone || "").replace(/\D/g, "");
  const document = String(customer.document || "").replace(/\D/g, "");
  const cep = String(req.body?.cep || "").replace(/\D/g, "");
  const shippingMethod = String(req.body?.shippingMethod || "standard");
  const items = req.body?.items;

  if (name.length < 3 || name.length > 120 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      phone.length < 10 || phone.length > 13 || !/^\d{8}$/.test(cep)) {
    return res.status(400).json({ error: "Confira nome, e-mail, telefone e CEP." });
  }
  if (document && document.length !== 11) return res.status(400).json({ error: "CPF inválido. Informe 11 números ou deixe em branco." });
  if (!Array.isArray(items) || !items.length || items.length > 10) return res.status(400).json({ error: "Carrinho inválido." });
  if (!["standard", "motoboy"].includes(shippingMethod)) return res.status(400).json({ error: "Forma de entrega inválida." });

  let subtotal = 0;
  const cleanItems = [];
  for (const item of items) {
    const product = SHIPPING_PRODUCTS[item?.id];
    const quantity = Number(item?.quantity);
    if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
      return res.status(400).json({ error: "Produto ou quantidade inválida." });
    }
    subtotal += product.price * quantity;
    cleanItems.push({ id: item.id, name: product.name, quantity, unitPrice: product.price });
  }

  try {
    let shipping;
    if (items.every(item => item?.id === "itemteste")) {
      if (shippingMethod === "motoboy") return res.status(400).json({ error: "Motoboy não está disponível para o item de teste." });
      shipping = { price: 0, distanceKm: 0 };
    } else {
      const calculated = await calculateShipping(cep);
      if (shippingMethod === "motoboy") {
        if (calculated.address?.uf !== "SP") return res.status(400).json({ error: "Motoboy disponível somente em São Paulo." });
        shipping = { ...calculated, price: roundMoney(40 + calculated.distanceKm * 2) };
      } else {
        shipping = { ...calculated, price: subtotal > 799.99 ? 0 : calculated.price };
      }
    }

    const total = roundMoney(subtotal + shipping.price);
    if (total < 5 || total > 10000) return res.status(400).json({ error: "O total deve ficar entre R$ 5,00 e R$ 10.000,00." });

    const created = await pool.query(
      `INSERT INTO orders (customer, phone, cep, items, subtotal, shipping_amount, total, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'creating') RETURNING id`,
      [name, phone, cep, JSON.stringify(cleanItems), subtotal, shipping.price, total]
    );
    const orderId = String(created.rows[0].id);
    const externalId = `pedido_${orderId}`;

    try {
      const pix = await icebankRequest("/pix/create", {
        method: "POST",
        body: JSON.stringify({
          amount: total,
          external_id: externalId,
          description: `Pedido Rei dos Patinetes #${orderId}`,
          payer: { name, document: document || undefined, email, phone }
        })
      });

      const transactionId = String(pix?.id || "");
      const copyPaste = String(pix?.copy_paste || pix?.qr_code || "");
      let qrImage = typeof pix?.qr_code_base64 === "string" ? pix.qr_code_base64 : "";
      if (qrImage && !qrImage.startsWith("data:image/")) qrImage = `data:image/png;base64,${qrImage}`;
      if (!qrImage && pix?.qr_code) qrImage = await QRCode.toDataURL(String(pix.qr_code), { errorCorrectionLevel: "M", margin: 2, width: 280 });
      if (!transactionId || !copyPaste || !qrImage) throw new Error("A IceBank não retornou todos os dados do QR Code.");

      await pool.query(
        "UPDATE orders SET status='pending', gateway_transaction_id=$1, pix_payload=$2 WHERE id=$3",
        [transactionId, copyPaste, orderId]
      );
      return res.status(201).json({
        orderId, status: "pending", subtotal, shipping: shipping.price,
        shippingMethod, distanceKm: Math.round((shipping.distanceKm || 0) * 10) / 10,
        total, qrImage, copyPaste
      });
    } catch (gatewayError) {
      await pool.query("UPDATE orders SET status='failed' WHERE id=$1", [orderId]);
      throw gatewayError;
    }
  } catch (error) {
    console.error("IceBank Pix creation failed:", error.message);
    return res.status(502).json({ error: error.message || "Não foi possível gerar o Pix." });
  }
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
    let result = await pool.query("SELECT id,status,total,created_at,paid_at,gateway_transaction_id FROM orders WHERE id=$1", [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: "Pedido não encontrado." });
    const order = result.rows[0];

    // O status pago é confirmado consultando a API da IceBank no servidor.
    if (order.status === "pending" && order.gateway_transaction_id && process.env.ICEBANK_API_KEY) {
      try {
        const params = new URLSearchParams({ transaction_id: order.gateway_transaction_id });
        const pix = await icebankRequest(`/pix/status?${params.toString()}`);
        const validId = String(pix?.id || "") === String(order.gateway_transaction_id);
        const validExternalId = String(pix?.external_id || "") === `pedido_${order.id}`;
        const validAmount = Number.isFinite(Number(pix?.amount)) && roundMoney(pix.amount) === roundMoney(order.total);

        if (pix?.status === "completed" && validId && validExternalId && validAmount) {
          await pool.query(
            "UPDATE orders SET status='paid', paid_at=COALESCE($1::timestamptz,NOW()) WHERE id=$2 AND status='pending'",
            [pix.paid_at || null, order.id]
          );
        } else if (pix?.status === "expired" && validId && validExternalId && validAmount) {
          await pool.query("UPDATE orders SET status='expired' WHERE id=$1 AND status='pending'", [order.id]);
        } else if (pix?.status === "failed" && validId && validExternalId && validAmount) {
          await pool.query("UPDATE orders SET status='failed' WHERE id=$1 AND status='pending'", [order.id]);
        }
        result = await pool.query("SELECT id,status,total,created_at,paid_at FROM orders WHERE id=$1", [req.params.id]);
      } catch (gatewayError) {
        console.error("IceBank Pix status check failed:", gatewayError.message);
      }
    }
    return res.json(result.rows[0]);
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
