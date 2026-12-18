import express from "express";
import pg from "pg";
import path from "node:path";
import crypto from "node:crypto";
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
  res.json({ storeName: "Rei dos Patinetes", pixEnabled: Boolean(process.env.CASHINPAY_API_KEY) });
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

// Checkout Pix CashinPay. O pedido e o total são calculados no servidor.
app.post("/api/orders", async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados ainda não configurado." });
  if (!process.env.CASHINPAY_API_KEY) return res.status(503).json({ error: "Pagamento Pix ainda não configurado pela loja." });
  const { customer = {}, cep: rawCep, items } = req.body || {};
  const shippingMethod = String(req.body?.shippingMethod || "standard");
  if (!["standard", "motoboy"].includes(shippingMethod)) {
    return res.status(400).json({ error: "Selecione uma modalidade de entrega válida." });
  }
  const cep = String(rawCep || "").replace(/\D/g, "");
  const name = String(customer.name || "").trim();
  const email = String(customer.email || "").trim();
  const phone = String(customer.phone || "").replace(/\D/g, "");
  const document = String(customer.document || "").replace(/\D/g, "");
  if (name.length < 3 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || phone.length < 10 || !/^\d{8}$/.test(cep)) {
    return res.status(400).json({ error: "Confira nome, e-mail, telefone e CEP." });
  }
  if (document && document.length !== 11) return res.status(400).json({ error: "CPF inválido. Informe 11 números ou deixe em branco." });
  if (!Array.isArray(items) || !items.length || items.length > 10) return res.status(400).json({ error: "Carrinho inválido." });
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
        if (calculated.address?.uf !== "SP") {
          return res.status(400).json({ error: "A entrega por motoboy está disponível somente no estado de São Paulo." });
        }
        shipping = {
          ...calculated,
          price: Math.round((40 + calculated.distanceKm * 2) * 100) / 100
        };
      } else {
        shipping = {
          ...calculated,
          price: subtotal > 799.99 ? 0 : calculated.price
        };
      }
    }
    const total = Math.round((subtotal + shipping.price) * 100) / 100;
    if (total < 5 || total > 10000) return res.status(400).json({ error: "O total do pedido deve ficar entre R$ 5,00 e R$ 10.000,00 para pagamento Pix." });
    const created = await pool.query(
      `INSERT INTO orders (customer, phone, cep, items, subtotal, shipping_amount, total, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'creating') RETURNING id`,
      [name, phone, cep, JSON.stringify(cleanItems), subtotal, shipping.price, total]
    );
    const orderId = created.rows[0].id;
    const transactionId = `rei_patinetes_${orderId}`;
    const cashinHeaders = {
      Authorization: `Bearer ${process.env.CASHINPAY_API_KEY}`,
      "Content-Type": "application/json"
    };
    const transactionBody = {
      amount: total,
      transaction_id: transactionId,
      description: `Pedido Rei dos Patinetes #${orderId}`,
      customer: { name, email, phone, ...(document ? { document } : {}) }
    };

    let gatewayResponse;
    let gateway = {};
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        gatewayResponse = await fetch("https://api.cashinpaybr.com/api/v1/transactions", {
          method: "POST",
          headers: cashinHeaders,
          body: JSON.stringify(transactionBody),
          signal: AbortSignal.timeout(30000)
        });
        gateway = await gatewayResponse.json().catch(() => ({}));
      } catch (requestError) {
        if (attempt === 2) {
          await pool.query("UPDATE orders SET status='failed' WHERE id=$1", [orderId]);
          console.error("CashinPay network failure:", JSON.stringify({
            name: requestError?.name || "RequestError",
            message: String(requestError?.message || "Falha de comunicação").slice(0, 240)
          }));
          return res.status(502).json({ error: "Falha de comunicação com a CashinPay. Tente novamente." });
        }
        await new Promise(resolve => setTimeout(resolve, 700 * (2 ** attempt)));
        continue;
      }
      if (gatewayResponse.ok || ![429, 500, 502, 503, 504].includes(gatewayResponse.status)) break;
      if (gatewayResponse.status === 502) {
        try {
          const recovery = await fetch(`https://api.cashinpaybr.com/api/v1/transactions/${encodeURIComponent(transactionId)}`, {
            headers: { Authorization: cashinHeaders.Authorization },
            signal: AbortSignal.timeout(15000)
          });
          if (recovery.ok) {
            const recovered = await recovery.json().catch(() => ({}));
            if (recovered?.data?.pix?.qrcode && recovered?.data?.pix?.copy_paste) {
              gatewayResponse = recovery;
              gateway = recovered;
              break;
            }
          }
        } catch {}
      }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 700 * (2 ** attempt)));
    }
    if (gatewayResponse?.status === 409) {
      try {
        const lookupResponse = await fetch(`https://api.cashinpaybr.com/api/v1/transactions/${encodeURIComponent(transactionId)}`, {
          headers: { Authorization: cashinHeaders.Authorization },
          signal: AbortSignal.timeout(15000)
        });
        if (lookupResponse.ok) {
          const recovered = await lookupResponse.json().catch(() => ({}));
          if (recovered?.data?.pix?.qrcode && recovered?.data?.pix?.copy_paste) {
            gatewayResponse = lookupResponse;
            gateway = recovered;
          }
        }
      } catch {}
    }

    const pix = gateway?.data?.pix;
    if (!gatewayResponse.ok || !pix?.qrcode || !pix?.copy_paste) {
      await pool.query("UPDATE orders SET status='failed' WHERE id=$1", [orderId]);
      const gatewayError = gateway?.error?.message || (typeof gateway?.error === "string" ? gateway.error : null) || gateway?.message || null;
      console.error("CashinPay create transaction failed:", JSON.stringify({
        httpStatus: gatewayResponse.status,
        error: gatewayError,
        errorCode: gateway?.error?.code || gateway?.code || null,
        errorDetail: gateway?.error && typeof gateway.error === "object"
          ? JSON.stringify(gateway.error).slice(0, 1200)
          : null,
        responseMessage: typeof gateway?.message === "string" ? gateway.message.slice(0, 500) : null,
        responseKeys: Object.keys(gateway || {})
      }));
      return res.status(502).json({ error: gatewayError || "Não foi possível gerar o Pix. Tente novamente." });
    }
    const qrImage = await QRCode.toDataURL(pix.qrcode, { errorCorrectionLevel: "M", margin: 2, width: 280 });
    await pool.query(
      "UPDATE orders SET status='pending', gateway_transaction_id=$1, pix_payload=$2 WHERE id=$3",
      [transactionId, pix.copy_paste, orderId]
    );
    return res.status(201).json({ orderId, status: "pending", subtotal, shipping: shipping.price, shippingMethod, distanceKm: Math.round(shipping.distanceKm * 10) / 10, total, qrImage, copyPaste: pix.copy_paste });
  } catch (error) {
    console.error("Order/Pix error:", error);
    return res.status(502).json({ error: error.message || "Não foi possível criar o pedido agora." });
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
    const result = await pool.query("SELECT id,status,total,created_at,paid_at FROM orders WHERE id=$1", [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: "Pedido não encontrado." });
    res.json(result.rows[0]);
  } catch {
    res.status(500).json({ error: "Não foi possível consultar o pedido." });
  }
});

app.post("/api/cashinpay/webhook", async (req, res) => {
  const secret = process.env.CASHINPAY_WEBHOOK_SECRET;
  const signature = req.get("X-CashinPay-Signature") || "";
  if (!secret || !req.rawBody || !/^[a-f0-9]{64}$/i.test(signature)) return res.status(401).json({ error: "Assinatura inválida." });
  const expected = crypto.createHmac("sha256", secret).update(req.rawBody).digest();
  const received = Buffer.from(signature, "hex");
  if (received.length !== expected.length || !crypto.timingSafeEqual(expected, received)) return res.status(401).json({ error: "Assinatura inválida." });
  let event;
  try { event = JSON.parse(req.rawBody.toString("utf8")); } catch { return res.status(400).json({ error: "Payload inválido." }); }
  try {
    if (event.event === "transaction.paid" && event.data?.id && Number.isFinite(Number(event.data?.amount?.value))) {
      await pool.query(
        `UPDATE orders SET status='paid', paid_at=COALESCE($1::timestamptz,NOW())
         WHERE gateway_transaction_id=$2 AND ABS(total-$3)<0.01 AND status <> 'paid'`,
        [event.data.paid_at || null, String(event.data.id), Number(event.data.amount.value)]
      );
    } else if (event.event === "transaction.expired" && event.data?.id) {
      await pool.query("UPDATE orders SET status='expired' WHERE gateway_transaction_id=$1 AND status='pending'", [String(event.data.id)]);
    }
    return res.json({ received: true });
  } catch (error) {
    console.error("CashinPay webhook error:", error);
    return res.status(500).json({ error: "Falha ao processar webhook." });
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

async function checkCashinPayConnection() {
  const key = process.env.CASHINPAY_API_KEY;
  if (!key) {
    console.error("CashinPay diagnostic: API key is not configured.");
    return;
  }
  try {
    const response = await fetch("https://api.cashinpaybr.com/api/v1/balance", {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json().catch(() => ({}));
    console.log("CashinPay balance diagnostic:", JSON.stringify({
      httpStatus: response.status,
      success: data?.success === true,
      errorCode: data?.error?.code || null,
      errorMessage: data?.error?.message || null
    }));
    const feesResponse = await fetch("https://api.cashinpaybr.com/api/v1/fees?type=deposit", {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15000)
    });
    const feesData = await feesResponse.json().catch(() => ({}));
    console.log("CashinPay deposit-fees diagnostic:", JSON.stringify({
      httpStatus: feesResponse.status,
      success: feesData?.success === true,
      errorCode: feesData?.error?.code || null,
      errorMessage: feesData?.error?.message || null
    }));
  } catch (error) {
    console.error("CashinPay balance diagnostic network failure:", JSON.stringify({
      name: error?.name || "RequestError",
      message: String(error?.message || "Falha de comunicação").slice(0, 200)
    }));
  }
}

initializeDatabase().then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Rei dos Patinetes listening on ${PORT}`);
    checkCashinPayConnection();
  });
}).catch(error => {
  console.error("Database initialization failed:", error);
  process.exit(1);
});
