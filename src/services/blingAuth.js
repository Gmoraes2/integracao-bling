"use strict";
const crypto = require("node:crypto"),
  axios = require("axios");
const { db, statements } = require("../db");
const TOKEN_URL = "https://api.bling.com.br/Api/v3/oauth/token";
function credentials() {
  const { BLING_CLIENT_ID: clientId, BLING_CLIENT_SECRET: clientSecret } =
    process.env;
  if (!clientId || !clientSecret)
    throw new Error("Configure BLING_CLIENT_ID e BLING_CLIENT_SECRET.");
  return { clientId, clientSecret };
}
function stored() {
  return statements.getToken.get() || null;
}
function fresh(token) {
  return Boolean(
    token && token.accessToken && token.expiresAt > Date.now() + 30000,
  );
}
function save(data) {
  if (!data || !data.access_token || !data.refresh_token)
    throw new Error("Resposta OAuth do Bling sem tokens.");
  const now = Date.now(),
    expires = Number(data.expires_in);
  if (!Number.isFinite(expires) || expires <= 0)
    throw new Error("expires_in inválido na resposta OAuth.");
  statements.saveToken.run({
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: now + expires * 1000,
    now,
  });
  return data.access_token;
}
async function tokenRequest(form) {
  const c = credentials(),
    basic = Buffer.from(c.clientId + ":" + c.clientSecret).toString("base64");
  const r = await axios.post(TOKEN_URL, new URLSearchParams(form).toString(), {
    timeout: 15000,
    maxRedirects: 0,
    headers: {
      Authorization: "Basic " + basic,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "enable-jwt": "1",
    },
  });
  return r.data;
}
async function exchangeAuthorizationCode(code) {
  if (!code) throw new Error("Authorization code ausente.");
  return save(await tokenRequest({ grant_type: "authorization_code", code }));
}
function acquire(owner) {
  const now = Date.now();
  return db.transaction(() => {
    statements.removeExpiredLock.run("bling-refresh", now);
    return (
      statements.acquireLock.run("bling-refresh", owner, now + 60000)
        .changes === 1
    );
  })();
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function refresh(rejectedToken) {
  const owner = crypto.randomUUID(),
    started = Date.now();
  while (Date.now() - started < 45000) {
    let token = stored();
    if (fresh(token) && (!rejectedToken || token.accessToken !== rejectedToken))
      return token.accessToken;
    if (acquire(owner)) {
      try {
        token = stored();
        if (
          fresh(token) &&
          (!rejectedToken || token.accessToken !== rejectedToken)
        )
          return token.accessToken;
        if (!token || !token.refreshToken)
          throw new Error(
            "Sem refresh token. Autorize o Bling em /auth/bling.",
          );
        return save(
          await tokenRequest({
            grant_type: "refresh_token",
            refresh_token: token.refreshToken,
          }),
        );
      } finally {
        statements.releaseLock.run("bling-refresh", owner);
      }
    }
    await sleep(200 + Math.floor(Math.random() * 150));
  }
  throw new Error("Timeout aguardando trava OAuth do Bling.");
}
async function getAccessToken(options = {}) {
  const token = stored();
  if (
    fresh(token) &&
    (!options.rejectedToken || token.accessToken !== options.rejectedToken)
  )
    return token.accessToken;
  return refresh(options.rejectedToken);
}
function createAuthorizationState() {
  const state = crypto.randomBytes(32).toString("base64url"),
    now = Date.now();
  statements.cleanupStates.run(now);
  statements.insertState.run(
    crypto.createHash("sha256").update(state).digest("hex"),
    now + 600000,
    now,
  );
  return state;
}
function consumeAuthorizationState(state) {
  if (!state || typeof state !== "string") return false;
  const hash = crypto.createHash("sha256").update(state).digest("hex");
  return statements.consumeState.run(hash, Date.now()).changes === 1;
}
function authorizationStateStatus(state) {
  if (!state || typeof state !== "string") return "missing";
  const hash = crypto.createHash("sha256").update(state).digest("hex"),
    row = statements.getState.get(hash);
  if (!row) return "not_found_or_already_used";
  return row.expiresAt > Date.now() ? "pending" : "expired";
}
function buildAuthorizationUrl(state) {
  const { clientId } = credentials(),
    redirectUri = process.env.BLING_REDIRECT_URI;
  if (!redirectUri) throw new Error("Configure BLING_REDIRECT_URI.");
  const url = new URL("https://www.bling.com.br/Api/v3/oauth/authorize");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("state", state);
  url.searchParams.set("redirect_uri", redirectUri);
  return url.toString();
}
module.exports = {
  buildAuthorizationUrl,
  createAuthorizationState,
  consumeAuthorizationState,
  authorizationStateStatus,
  exchangeAuthorizationCode,
  getAccessToken,
};
