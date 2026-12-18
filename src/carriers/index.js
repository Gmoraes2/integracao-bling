"use strict";

const { BraspressAdapter, parseTrackingResponse } = require("./braspress");
const { AzulAdapter, isAzulConfigured } = require("./azul");

// Cada adaptador monta/normaliza cotação e converte o tracking para o
// contrato comum usado por services/integracao.js.
const { RodonavesAdapter, isRodonavesConfigured } = require("./rodonaves");
const adapters = Object.create(null);

function registerCarrier(code, definition) {
  const key = String(code || "").toLowerCase();
  if (!key || !definition || typeof definition.create !== "function")
    throw new TypeError("Adaptador precisa de código e função create().");
  adapters[key] = definition;
}

registerCarrier("braspress", {
  displayName: "Braspress",
  create: (config = process.env) => new BraspressAdapter(config),
  isConfigured: (config = process.env) => Boolean(
    (config.BRASPRESS_USER || config.BRASPRESS_USERNAME) &&
      (config.BRASPRESS_PASS || config.BRASPRESS_PASSWORD),
  ),
  quoteEnabled: true,
  parseTrackingResponse,
  matchesLogistics: (_logistics, name) => name.includes("braspress"),
});

registerCarrier("azul", {
  displayName: "Azul Logística",
  create: (config = process.env) => new AzulAdapter(config),
  isConfigured: isAzulConfigured,
  quoteEnabled: true,
});

registerCarrier("rodonaves", {
  displayName: "Rodonaves",
  create: (config = process.env) => new RodonavesAdapter(config),
  isConfigured: isRodonavesConfigured,
  quoteEnabled: true,
});
function logisticsForOrder(order) {
  return (
    (order && order.transporte &&
      (order.transporte.transportadora || order.transporte.logistica)) ||
    (order && order.transporte && order.transporte.transportador) ||
    (order && order.logistica) ||
    (order && order.transportadora) ||
    {}
  );
}

function resolveCarrierCode(order, config = process.env) {
  const logistics = logisticsForOrder(order);
  const id = logistics && logistics.id != null ? String(logistics.id) : "";
  const name = String(
    (typeof logistics === "string" ? logistics : "") ||
      (logistics && (logistics.nome || logistics.descricao || logistics.nomeTransportadora)) ||
      (order && order.transporte && (order.transporte.nome || order.transporte.servico)) ||
      (order && (order.transportadora || order.transportador)) ||
      "",
  ).toLowerCase();
  for (const [code, definition] of Object.entries(adapters)) {
    const legacyId = code === "braspress" ? config.BLING_LOGISTICS_ID : "";
    const ids = String(
      config[code.toUpperCase() + "_LOGISTICS_IDS"] || legacyId,
    )
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (ids.length ? id && ids.includes(id) : definition.matchesLogistics?.(logistics, name))
      return code;
  }
  return null;
}

function getCarrierAdapter(code) {
  const definition = adapters[String(code || "").toLowerCase()];
  if (!definition) return null;
  const adapter = definition.create();
  adapter.code = String(code).toLowerCase();
  adapter.parseTrackingResponse = definition.parseTrackingResponse;
  return adapter;
}

function listActiveQuoteCarriers(config = process.env) {
  return Object.entries(adapters)
    .filter(([, definition]) =>
      definition.quoteEnabled !== false &&
      typeof definition.create === "function" &&
      typeof definition.isConfigured === "function" &&
      definition.isConfigured(config),
    )
    .map(([code, definition]) => {
      const adapter = definition.create(config);
      adapter.code = code;
      adapter.displayName = definition.displayName || code;
      adapter.quoteModals = typeof adapter.supportedQuoteModals === "function"
        ? adapter.supportedQuoteModals()
        : [];
      return adapter;
    })
    .filter((adapter) => typeof adapter.quoteOptions === "function");
}

function listQuoteCarrierOptions(config = process.env) {
  return listActiveQuoteCarriers(config).map((adapter) => ({
    codigo: adapter.code,
    nome: adapter.displayName,
    modais: adapter.quoteModals,
  }));
}

module.exports = {
  getCarrierAdapter,
  listActiveQuoteCarriers,
  listQuoteCarrierOptions,
  registerCarrier,
  resolveCarrierCode,
};
