"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const { RodonavesAdapter } = require("../src/carriers/rodonaves");
const config = {
  RODONAVES_PRODUCAO_USUARIO: "test-user", RODONAVES_PRODUCAO_SENHA: "test-secret",
  RODONAVES_CEP_ORIGEM: "38400778", RODONAVES_DOCUMENTO_CONTRATANTE: "27119590000122",
  RODONAVES_CONTATO_NOME: "Operacao", RODONAVES_CONTATO_TELEFONE: "34999999999"
};
const input = {
  cepDestino: "27276160", cnpjDestinatario: "55637935000175",
  peso: 56, volumes: 2, vlrMercadoria: 4167.14,
  itens: [{ quantidade: 2, pesoUnitario: 28,
    dimensoes: { comprimento: 0.61, largura: 0.51, altura: 0.5 } }]
};
let activeHandler;
function transport(handler) {
  activeHandler = handler;
  axios.defaults.adapter = async (request) => {
    const data = await activeHandler(request);
    return { data, status: 200, statusText: "OK", headers: {}, config: request };
  };
}
test("cota com cidades corretas, dimensoes em cm e protocolo da transportadora", async () => {
  const tokens = [];
  let payload;
  transport((request) => {
    if (request.url === "/token") {
      const form = new URLSearchParams(request.data);
      assert.equal(form.get("grant_type"), "password");
      assert.equal(form.get("auth_type"), "DEV");
      tokens.push(request.baseURL);
      return { access_token: request.baseURL.includes("dne") ? "city-token" : "quote-token", expires_in: 3600 };
    }
    if (request.url === "/api/cities/byzipcode") {
      assert.equal(request.headers.Authorization, "Bearer city-token");
      return { Id: request.params.zipCode === "38400778" ? 100 : 200, IbgeCityCode: 999 };
    }
    assert.equal(request.headers.Authorization, "Bearer quote-token");
    assert.equal(request.url, "/api/v1/gera-cotacao");
    payload = JSON.parse(request.data);
    return { Value: 142.94, DeliveryTime: 4, ProtocolNumber: "123456" };
  });
  const carrier = new RodonavesAdapter(config);
  const options = await carrier.quoteOptions(input, ["RODOVIARIO"]);
  assert.equal(options.length, 1);
  assert.equal(options[0].valorFrete, 142.94);
  assert.equal(options[0].prazoDias, 4);
  assert.equal(options[0].protocoloTransportadora, "123456");
  assert.equal(payload.OriginCityId, 100);
  assert.equal(payload.DestinationCityId, 200);
  assert.equal(payload.TotalPackages, 2);
  assert.equal(payload.TotalWeight, 56);
  assert.equal(payload.ReceiverCpfcnp, "55637935000175");
  assert.equal(payload.EletronicInvoiceValue, 4167.14);
  assert.deepEqual(payload.Packs, [{ AmountPackages: 2, Weight: 28, Length: 61, Width: 51, Height: 50 }]);
  assert.equal(tokens.length, 2);
  await carrier.quoteOptions(input);
  assert.equal(tokens.length, 2, "reutiliza tokens por API");
});
test("valida CEP e dimensoes antes de transmitir dados", async () => {
  transport(() => { throw new Error("nao deveria chamar API"); });
  const carrier = new RodonavesAdapter(config);
  await assert.rejects(carrier.quoteOptions({ ...input, cepDestino: "123" }), /CEP/);
  await assert.rejects(carrier.quoteOptions({ ...input, itens: [{ ...input.itens[0], dimensoes: { altura: 0 } }] }), /dimens/i);
});
test("registra Rodonaves na lista consumida pela tela somente quando configurada", () => {
  const { listQuoteCarrierOptions } = require("../src/carriers");
  assert.deepEqual(listQuoteCarrierOptions(config), [{ codigo: "rodonaves", nome: "Rodonaves", modais: ["RODOVIARIO"] }]);
  assert.equal(listQuoteCarrierOptions({}).length, 0);
});

test("renova uma vez em 401 e evita vazar credenciais em falhas", async () => {
  const carrier = new RodonavesAdapter({ ...config });
  let tokenCalls = 0;
  let apiCalls = 0;
  transport((request) => {
    if (request.url === "/token") {
      tokenCalls++;
      return { access_token: "token-" + tokenCalls, expires_in: 3600 };
    }
    apiCalls++;
    if (apiCalls === 1) {
      const error = new Error("secret should never leave Axios");
      error.response = { status: 401, data: { password: "test-secret" } };
      throw error;
    }
    return { Id: 123 };
  });
  assert.equal(await carrier.cityId("38400778"), 123);
  assert.equal(tokenCalls, 2);
  assert.equal(apiCalls, 2);
  transport(() => {
    const error = new Error("test-secret");
    error.response = { status: 403, data: { Message: "test-secret" } };
    throw error;
  });
  await assert.rejects(carrier.cityId("38400778"), (error) =>
    error.statusCode === 403 && !error.message.includes("test-secret") && !error.config);
});
test("nega cidades ambiguas e respostas sem preco", async () => {
  const carrier = new RodonavesAdapter({ ...config });
  transport((request) => request.url === "/token"
    ? { access_token: "token", expires_in: 3600 }
    : [{ Id: 1 }, { Id: 2 }]);
  await assert.rejects(carrier.cityId("38400778"), /cidade/);
  transport((request) => {
    if (request.url === "/token") return { access_token: "token", expires_in: 3600 };
    if (request.url === "/api/cities/byzipcode") return { Id: 1 };
    return { Value: null, Message: "Falha" };
  });
  await assert.rejects(carrier.quoteOptions(input), /valor/);
});
test("normaliza formato alternativo documentado sem inventar prazo", async () => {
  transport((request) => {
    if (request.url === "/token") return { access_token: "token", expires_in: 3600 };
    if (request.url === "/api/cities/byzipcode") return { Id: 1 };
    return { FreightValue: "100,25", ProtocolId: 765 };
  });
  const options = await new RodonavesAdapter({ ...config }).quoteOptions(input);
  assert.equal(options[0].valorFrete, 100.25);
  assert.equal(options[0].protocoloTransportadora, "765");
  assert.equal(options[0].prazoDias, null);
});
