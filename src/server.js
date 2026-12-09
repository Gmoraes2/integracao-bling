"use strict";
require("dotenv").config();
const crypto = require("node:crypto"),
  express = require("express"),
  path = require("node:path");
const auth = require("./services/blingAuth");
const uiAuth = require("./services/uiAuth");
const integration = require("./services/integracao");
const { startWorker, stopWorker } = require("./queue/worker");
const { startTrackingCron, stopTrackingCron } = require("./jobs/trackingCron");
const app = express();
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-Frame-Options", "DENY");
  next();
});
app.use("/public", express.static(path.join(__dirname, "..", "public"), { index: false, fallthrough: true }));
function verifyBlingSignature(raw, signature) {
  const secret = process.env.BLING_CLIENT_SECRET;
  if (!secret || !signature || !signature.startsWith("sha256=")) return false;
  const hex = signature.slice(7);
  if (!/^[a-f0-9]{64}$/i.test(hex)) return false;
  const expected = crypto.createHmac("sha256", secret).update(raw).digest(),
    actual = Buffer.from(hex, "hex");
  return (
    actual.length === expected.length &&
    crypto.timingSafeEqual(actual, expected)
  );
}
function requireInternalKey(req, res, next) {
  const expected = process.env.INTERNAL_API_KEY;
  if (!expected)
    return res.status(503).json({ error: "API interna não configurada." });
  const received = String(req.get("authorization") || "").replace(
    /^Bearer\s+/i,
    "",
  );
  const a = Buffer.from(expected),
    b = Buffer.from(received);
  if (!received || a.length !== b.length || !crypto.timingSafeEqual(a, b))
    return res.status(401).json({ error: "Não autorizado." });
  return next();
}
app.get("/healthz", (_req, res) => res.json({ status: "ok" }));
app.get("/cotacao", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  return res.sendFile(path.join(__dirname, "..", "public", "index.html"));
});
app.get("/api/ui/session", uiAuth.requireUiSession, (_req, res) => res.json({ authenticated: true }));
app.post("/api/ui/session/logout", uiAuth.requireSameOrigin, uiAuth.requireUiSession, (req, res) => uiAuth.clearSession(req, res));
app.get("/auth/bling", (_req, res, next) => {
  try {
    const state = auth.createAuthorizationState();
    let callbackHost = null;
    try { callbackHost = new URL(process.env.BLING_REDIRECT_URI).host; } catch (_) { /* validated while building the URL */ }
    console.info("Autorização OAuth do Bling iniciada", { callbackHost, stateTtlMinutes: 10 });
    return res.redirect(
      302,
      auth.buildAuthorizationUrl(state),
    );
  } catch (error) {
    return next(error);
  }
});
app.get("/oauth/bling/callback", async (req, res) => {
  const state = String(req.query.state || ""),
    stateStatus = auth.authorizationStateStatus(state);
  if (!auth.consumeAuthorizationState(state)) {
    console.warn("Callback OAuth do Bling rejeitado", {
      stateStatus,
      codePresent: Boolean(req.query.code),
      callbackHost: req.get("host") || null,
    });
    return res.status(400).send("State OAuth inválido ou expirado.");
  }
  if (req.query.error)
    return res.status(400).send("Autorização do Bling não concluída.");
  try {
    await auth.exchangeAuthorizationCode(String(req.query.code || ""));
    return res
      .status(200)
      .send("Bling conectado. Você pode fechar esta janela.");
  } catch (error) {
    console.error("Falha no callback OAuth:", error.message);
    return res
      .status(502)
      .send("Não foi possível concluir a autorização do Bling.");
  }
});
app.post(
  "/webhooks/bling",
  express.raw({ type: "application/json", limit: "1mb" }),
  (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    if (!verifyBlingSignature(raw, req.get("X-Bling-Signature-256")))
      return res.status(401).json({ error: "Assinatura inválida." });
    let event;
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch (_) {
      return res.status(400).json({ error: "JSON inválido." });
    }
    if (
      !event ||
      typeof event.eventId !== "string" ||
      typeof event.event !== "string"
    )
      return res.status(400).json({ error: "Envelope webhook inválido." });
    if (/^order\.(created|updated)$/.test(event.event))
      console.info(
        "Webhook de pedido recebido; cotação exige solicitação explícita.",
        event.eventId,
      );
    return res.status(202).json({ accepted: true });
  },
);
app.use(express.json({ limit: "256kb", strict: true }));
app.post("/api/ui/session", (req, res) => uiAuth.createSession(req, res));
app.get("/api/ui/orders/by-number/:number/draft", uiAuth.requireUiSession, async (req, res) => {
  const number = String(req.params.number || "");
  if (!/^\d+$/.test(number)) return res.status(400).json({ error: "Número da venda inválido." });
  try {
    res.set("Cache-Control", "no-store");
    return res.json(await integration.getFreightQuoteDraftByOrderNumber(number));
  } catch (error) {
    return quoteError(res, error);
  }
});
app.post("/api/ui/orders/by-number/:number/quote", uiAuth.requireSameOrigin, uiAuth.requireUiSession, async (req, res) => {
  const number = String(req.params.number || "");
  if (!/^\d+$/.test(number)) return res.status(400).json({ error: "Número da venda inválido." });
  try {
    return res.status(201).json(await integration.requestFreightQuoteByOrderNumber(number, req.body));
  } catch (error) {
    return quoteError(res, error);
  }
});
app.post("/api/ui/orders/by-number/:number/quote/:quoteId/apply", uiAuth.requireSameOrigin, uiAuth.requireUiSession, async (req, res) => {
  const number = String(req.params.number || ""), quoteId = String(req.params.quoteId || "");
  if (!/^\d+$/.test(number)) return res.status(400).json({ error: "Número da venda inválido." });
  if (!/^[A-Za-z0-9_-]{32}$/.test(quoteId)) return res.status(400).json({ error: "ID de cotação inválido." });
  try {
    return res.json(await integration.applyFreightQuoteByOrderNumber(number, quoteId));
  } catch (error) {
    return quoteError(res, error);
  }
});
function quoteError(res, error) {
  const status =
    error && error.name === "ValidationError"
      ? Number(error.statusCode) || 422
      : error && (error.response || error.statusCode)
        ? 502
        : 500;
  if (status >= 500) {
    const requestConfig =
        (error && error.config) ||
        (error && error.response && error.response.config) ||
        {},
      baseURL = String(requestConfig.baseURL || ""),
      service =
        error && error.name === "BraspressApiError"
          ? "Braspress"
          : /bling/i.test(baseURL)
            ? "Bling"
            : /braspress/i.test(baseURL)
              ? "Braspress"
              : "API externa não identificada",
      rawPath = String(requestConfig.url || ""),
      requestPath = (() => {
        try {
          return new URL(rawPath, baseURL || "http://localhost")
            .pathname.replace(/\/\d+(?=\/|$)/g, "/{id}");
        } catch {
          return "desconhecido";
        }
      })(),
      upstreamStatus = Number(
        (error && error.response && error.response.status) ||
          (error && error.statusCode) ||
          0,
      );
    console.error("Falha no fluxo de cotação:", {
      service,
      upstreamStatus: upstreamStatus || null,
      method: String(requestConfig.method || "").toUpperCase() || null,
      requestPath,
      message: (error && error.message) || "erro desconhecido",
    });
  }
  return res.status(status).json({
    error: status === 500 ? "Falha interna ao processar cotação." : error.message,
  });
}
app.post(
  "/api/orders/by-number/:number/quote",
  requireInternalKey,
  async (req, res) => {
    const number = String(req.params.number || "");
    if (!/^\d+$/.test(number))
      return res.status(400).json({ error: "Número da venda inválido." });
    try {
      const result = await integration.requestFreightQuoteByOrderNumber(number);
      return res.status(201).json(result);
    } catch (error) {
      return quoteError(res, error);
    }
  },
);
app.post(
  "/api/orders/by-number/:number/quote/:quoteId/apply",
  requireInternalKey,
  async (req, res) => {
    const number = String(req.params.number || ""),
      quoteId = String(req.params.quoteId || "");
    if (!/^\d+$/.test(number))
      return res.status(400).json({ error: "Número da venda inválido." });
    if (!/^[A-Za-z0-9_-]{32}$/.test(quoteId))
      return res.status(400).json({ error: "ID de cotação inválido." });
    try {
      const result = await integration.applyFreightQuoteByOrderNumber(
        number,
        quoteId,
      );
      return res.status(200).json(result);
    } catch (error) {
      return quoteError(res, error);
    }
  },
);
app.post("/api/orders/:id/quote", requireInternalKey, async (req, res) => {
  const id = String(req.params.id || "");
  if (!/^\d+$/.test(id))
    return res.status(400).json({ error: "ID de pedido inválido." });
  try {
    const result = await integration.requestFreightQuote(id);
    return res.status(201).json(result);
  } catch (error) {
    return quoteError(res, error);
  }
});
app.post(
  "/api/orders/:id/quote/:quoteId/apply",
  requireInternalKey,
  async (req, res) => {
    const id = String(req.params.id || ""),
      quoteId = String(req.params.quoteId || "");
    if (!/^\d+$/.test(id))
      return res.status(400).json({ error: "ID de pedido inválido." });
    if (!/^[A-Za-z0-9_-]{32}$/.test(quoteId))
      return res.status(400).json({ error: "ID de cotação inválido." });
    try {
      const result = await integration.applyFreightQuote(id, quoteId);
      return res.status(200).json(result);
    } catch (error) {
      return quoteError(res, error);
    }
  },
);
app.use((error, _req, res, _next) => {
  console.error("Erro HTTP:", (error && error.message) || "desconhecido");
  if (!res.headersSent) res.status(500).json({ error: "Erro interno." });
});
function start() {
  const server = app.listen(
    Number(process.env.PORT || 3000),
    process.env.HOST || "0.0.0.0",
  );
  startWorker();
  if (process.env.ENABLE_TRACKING_CRON !== "false") startTrackingCron();
  console.log("Middleware Bling/Braspress iniciado.");
  const shutdown = () => {
    stopTrackingCron();
    stopWorker();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return server;
}
if (require.main === module) start();
module.exports = { app, start, verifyBlingSignature };
