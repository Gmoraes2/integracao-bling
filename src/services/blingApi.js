"use strict";
const axios = require("axios");
const { getAccessToken } = require("./blingAuth");
let lastRequestAt = 0,
  rateQueue = Promise.resolve();
const interval = Number(process.env.BLING_MIN_REQUEST_INTERVAL_MS || 350);
function waitForRateSlot() {
  const previous = rateQueue;
  let release;
  rateQueue = new Promise((resolve) => {
    release = resolve;
  });
  return previous.then(async () => {
    const delay = Math.max(0, interval - (Date.now() - lastRequestAt));
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    lastRequestAt = Date.now();
    release();
  });
}
const client = axios.create({
  baseURL: process.env.BLING_API_BASE_URL || "https://api.bling.com.br/Api/v3",
  timeout: Number(process.env.BLING_TIMEOUT_MS || 20000),
  maxRedirects: 0,
  headers: { Accept: "application/json", "Content-Type": "application/json" },
});
client.interceptors.request.use(async (config) => {
  const token = await getAccessToken({ rejectedToken: config._rejectedToken });
  await waitForRateSlot();
  config.headers = config.headers || {};
  config.headers.Authorization = "Bearer " + token;
  delete config._rejectedToken;
  return config;
});
client.interceptors.response.use(
  (response) => response,
  async (error) => {
    const config = error.config;
    if (
      error.response &&
      error.response.status === 401 &&
      config &&
      !config._blingRetried
    ) {
      config._blingRetried = true;
      const authorization = config.headers && config.headers.Authorization;
      config._rejectedToken =
        authorization && authorization.replace(/^Bearer\s+/i, "");
      return client.request(config);
    }
    throw error;
  },
);
function unwrap(response) {
  return response &&
    response.data &&
    Object.prototype.hasOwnProperty.call(response.data, "data")
    ? response.data.data
    : response.data;
}
async function request(method, path, options = {}) {
  return unwrap(
    await client.request({
      method,
      url: path,
      params: options.params,
      data: options.data,
      headers: options.headers,
    }),
  );
}
async function saveLogisticsObject(id, payload) {
  if (id) {
    return request(
      "PUT",
      "/logisticas/objetos/" + encodeURIComponent(String(id)),
      { data: payload },
    );
  }
  return request("POST", "/logisticas/objetos", { data: payload });
}

module.exports = {
  request,
  getPedidoVenda: (id) =>
    request("GET", "/pedidos/vendas/" + encodeURIComponent(String(id))),
  updatePedidoVendaFreight: (id, freight) =>
    request("PATCH", "/pedidos/vendas/" + encodeURIComponent(String(id)), {
      data: { transporte: { frete: freight } },
    }),
  listarPedidosVenda: (params) => request("GET", "/pedidos/vendas", { params }),
  getProduto: (id) =>
    request("GET", "/produtos/" + encodeURIComponent(String(id))),
  listarProdutos: (params) => request("GET", "/produtos", { params }),
  getNotaFiscal: (id) =>
    request("GET", "/nfe/" + encodeURIComponent(String(id))),
  listarNotasFiscais: (params) => request("GET", "/nfe", { params }),
  listarLogisticas: (params) => request("GET", "/logisticas", { params }),
  getObjetoLogistico: (id) =>
    request("GET", "/logisticas/objetos/" + encodeURIComponent(String(id))),
  listarObjetosLogisticos: (params) =>
    request("GET", "/logisticas/objetos", { params }),
  saveLogisticsObject,
};
