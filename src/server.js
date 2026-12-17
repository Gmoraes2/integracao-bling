"use strict";
require("dotenv").config();
const crypto = require("node:crypto"),
  path = require("node:path"),
  express = require("express");
const auth = require("./services/blingAuth");
const integration = require("./services/integracao");
const cotacaoService = require("./services/cotacaoService");
const webAuth = require("./services/webAuth");
const { startWorker, stopWorker } = require("./queue/worker");
const { startTrackingCron, stopTrackingCron } = require("./jobs/trackingCron");
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
const publicDirectory = path.resolve(__dirname, "..", "public");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (req.path === "/" || req.path.startsWith("/api/"))
    res.setHeader("Cache-Control", "no-store");
  next();
});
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
app.get("/auth/bling", (_req, res, next) => {
  try {
    return res.redirect(
      302,
      auth.buildAuthorizationUrl(auth.createAuthorizationState()),
    );
  } catch (error) {
    return next(error);
  }
});
app.get("/oauth/bling/callback", async (req, res) => {
  if (!auth.consumeAuthorizationState(String(req.query.state || "")))
    return res.status(400).send("State OAuth inválido ou expirado.");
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
function requireWebSession(req, res, next) {
  if (!webAuth.isConfigured())
    return res.status(503).json({
      error: "Configure WEB_USER, WEB_PASSWORD e WEB_SESSION_SECRET no ambiente.",
    });
  if (!webAuth.hasValidSession(req))
    return res.status(401).json({ error: "Sessão expirada. Entre novamente." });
  return next();
}
function secureCookie(req) {
  return Boolean(req.secure || req.get("x-forwarded-proto") === "https");
}
app.post("/auth/web/login", (req, res) => {
  if (!webAuth.isConfigured())
    return res.status(503).json({
      error: "Configure WEB_USER, WEB_PASSWORD e WEB_SESSION_SECRET no ambiente.",
    });
  const loginKey = req.ip || req.socket.remoteAddress || "unknown";
  if (webAuth.loginIsLimited(loginKey)) {
    res.setHeader("Retry-After", "900");
    return res.status(429).json({ error: "Muitas tentativas. Aguarde 15 minutos antes de tentar novamente." });
  }
  if (!webAuth.authenticate(req.body && req.body.usuario, req.body && req.body.senha)) {
    webAuth.recordLoginFailure(loginKey);
    return res.status(401).json({ error: "Usuário ou senha inválidos." });
  }
  webAuth.clearLoginFailures(loginKey);
  res.setHeader("Set-Cookie", webAuth.sessionCookie(
    webAuth.createToken(),
    secureCookie(req),
  ));
  return res.status(200).json({ authenticated: true });
});
app.post("/auth/web/logout", (req, res) => {
  res.setHeader("Set-Cookie", webAuth.clearSessionCookie(secureCookie(req)));
  return res.status(200).json({ authenticated: false });
});
app.get("/auth/web/session", (req, res) => {
  if (!webAuth.isConfigured())
    return res.status(503).json({
      authenticated: false,
      error: "Configure WEB_USER, WEB_PASSWORD e WEB_SESSION_SECRET no ambiente.",
    });
  const authenticated = webAuth.hasValidSession(req);
  return res.status(authenticated ? 200 : 401).json({ authenticated });
});
app.get("/", (req, res) => {
  if (webAuth.hasValidSession(req))
    return res.sendFile(path.join(publicDirectory, "index.html"));
  return res.sendFile(path.join(publicDirectory, "login.html"));
});
app.get("/cotacao", (req, res) => {
  if (webAuth.hasValidSession(req))
    return res.sendFile(path.join(publicDirectory, "index.html"));
  return res.sendFile(path.join(publicDirectory, "login.html"));
});
app.get("/login", (req, res) => {
  if (webAuth.hasValidSession(req)) return res.redirect("/");
  return res.sendFile(path.join(publicDirectory, "login.html"));
});
app.get("/styles.css", (_req, res) =>
  res.sendFile(path.join(publicDirectory, "styles.css")),
);
app.get("/app.js", (_req, res) =>
  res.sendFile(path.join(publicDirectory, "app.js")),
);
app.get("/login.js", (_req, res) =>
  res.sendFile(path.join(publicDirectory, "login.js")),
);
app.get("/api/transportadoras", requireWebSession, (_req, res) => {
  return res.json({ transportadoras: cotacaoService.listarTransportadoras() });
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
          : error && error.name === "AzulApiError"
            ? "Azul Logística"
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
app.post("/api/cotacoes", requireWebSession, async (req, res) => {
  const pedido = String((req.body && req.body.pedido) || "").trim();
  if (!/^\d{1,20}$/.test(pedido))
    return res.status(400).json({ error: "Informe um ID ou número de pedido numérico." });
  try {
    const result = await cotacaoService.cotarPedido(
      pedido,
      req.body && req.body.transportadoras,
    );
    return res.status(201).json(result);
  } catch (error) {
    return quoteError(res, error);
  }
});
app.get("/api/cotacoes", requireWebSession, (req, res) => {
  return res.json({ cotacoes: cotacaoService.listarCotacoes(req.query.limit) });
});
app.get("/api/cotacoes/:protocolo", requireWebSession, (req, res) => {
  const protocol = String(req.params.protocolo || "");
  if (!/^COT-\d{8}-[A-F0-9]{4}$/.test(protocol))
    return res.status(400).json({ error: "Protocolo de cotação inválido." });
  try {
    return res.json(cotacaoService.obterCotacao(protocol));
  } catch (error) {
    return quoteError(res, error);
  }
});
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
app.use((error, _req, res, _next) => {
  console.error("Erro HTTP:", (error && error.message) || "desconhecido");
  if (!res.headersSent) {
    const status = error && error.type === "entity.parse.failed"
      ? 400
      : error && error.type === "entity.too.large"
        ? 413
        : 500;
    res.status(status).json({
      error: status === 400
        ? "JSON inválido."
        : status === 413
          ? "Corpo da requisição muito grande."
          : "Erro interno.",
    });
  }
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
