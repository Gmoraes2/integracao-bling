"use strict";

const axios = require("axios");
const sessions = new WeakMap();
const requiredKeys = [
  "RODONAVES_PRODUCAO_USUARIO", "RODONAVES_PRODUCAO_SENHA",
  "RODONAVES_CEP_ORIGEM",
];
const digits = (value) => String(value ?? "").replace(/\D/g, "");

function isRodonavesConfigured(config = process.env) {
  return requiredKeys.every((key) => String(config[key] || "").trim());
}

function positive(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0)
    throw new Error(label + " deve ser maior que zero.");
  return number;
}

function postalCode(value) {
  const result = digits(value);
  if (result.length !== 8) throw new Error("CEP Rodonaves deve conter 8 dígitos.");
  return result;
}

function documentNumber(value, label) {
  const result = digits(value);
  if (![11, 14].includes(result.length))
    throw new Error(label + " deve conter 11 ou 14 dígitos.");
  return result;
}

function apiError(error, stage) {
  const status = Number(error.response?.status || 0);
  // Não propagar configuração Axios, corpo de autenticação ou mensagens que possam ecoar segredos.
  const reasons = {
    400: "Dados recusados. Confira cadastro, CEPs e dados da carga.",
    401: "Acesso recusado. Confira as credenciais de API de produção.",
    403: "Usuário sem permissão para esta API. Solicite liberação à Rodonaves.",
    404: "Recurso ou endereço não encontrado na Rodonaves.",
    429: "Limite de consultas atingido. Tente novamente mais tarde.",
  };
  const message = error.code === "ECONNABORTED"
    ? "Tempo limite excedido."
    : reasons[status] || "Serviço temporariamente indisponível.";
  const result = new Error("Rodonaves (" + stage + "): " + message);
  result.statusCode = status;
  return result;
}

class RodonavesAdapter {
  constructor(config = process.env) {
    this.config = config;
    const identity = JSON.stringify(requiredKeys.slice(0, 2).map((key) => config[key]));
    let session = sessions.get(config);
    if (!session || session.identity !== identity) {
      session = { identity, tokens: new Map(), pending: new Map() };
      sessions.set(config, session);
    }
    this.session = session;
    this.http = axios.create({
      timeout: 20000,
      maxRedirects: 0,
      headers: { Accept: "application/json" },
    });
    this.urls = {
      cities: "https://dne-api.rte.com.br",
      quotation: "https://quotation-apigateway.rte.com.br",
    };
  }

  supportedQuoteModals() {
    return ["RODOVIARIO"];
  }

  async token(service) {
    const stored = this.session.tokens.get(service);
    if (stored && stored.expiresAt > Date.now()) return stored.value;
    if (this.session.pending.has(service)) return this.session.pending.get(service);
    const pending = (async () => {
      let response;
      try {
        response = await this.http.post("/token", new URLSearchParams({
          username: this.config.RODONAVES_PRODUCAO_USUARIO,
          password: this.config.RODONAVES_PRODUCAO_SENHA,
          auth_type: "DEV",
          grant_type: "password",
        }).toString(), {
          baseURL: this.urls[service],
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
        });
      } catch (error) {
        throw apiError(error, "autenticação " + service);
      }
      const body = response.data;
      if (typeof body?.access_token !== "string" || !body.access_token.trim())
        throw new Error("Rodonaves não retornou um token válido.");
      const ttl = Number(body.expires_in);
      this.session.tokens.set(service, {
        value: body.access_token,
        expiresAt: Date.now() + (Number.isFinite(ttl) && ttl > 0 ? Math.max(0, ttl - 60) * 1000 : 0),
      });
      return body.access_token;
    })();
    this.session.pending.set(service, pending);
    try {
      return await pending;
    } finally {
      this.session.pending.delete(service);
    }
  }

  async request(service, method, url, options = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.token(service);
      try {
        return (await this.http.request({
          ...options, method, url, baseURL: this.urls[service],
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        })).data;
      } catch (error) {
        if (error.response?.status === 401 && attempt === 0) {
          if (this.session.tokens.get(service)?.value === token)
            this.session.tokens.delete(service);
          continue;
        }
        throw apiError(error, service === "cities" ? "consulta de CEP" : "cotação");
      }
    }
  }

  buildPayload(input) {
    if (!isRodonavesConfigured(this.config))
      throw new Error("Preencha usuário, senha e CEP de origem da Rodonaves no .env.");
    const totalPackages = positive(input.volumes, "Quantidade de volumes");
    if (!Number.isSafeInteger(totalPackages)) throw new Error("Quantidade de volumes inválida.");
    if (!Array.isArray(input.itens) || !input.itens.length)
      throw new Error("A Rodonaves exige itens com dimensões.");
    const packs = input.itens.map((item) => {
      const quantity = positive(item.quantidade, "Quantidade do item");
      if (!Number.isSafeInteger(quantity)) throw new Error("Quantidade do item inválida.");
      const dimensions = item.dimensoes || {};
      // O comparador usa metros. A API Rodonaves recebe centímetros por volume.
      return {
        AmountPackages: quantity,
        Weight: positive(item.pesoUnitario, "Peso do item"),
        Length: Number((positive(dimensions.comprimento, "Dimensão comprimento") * 100).toFixed(4)),
        Width: Number((positive(dimensions.largura, "Dimensão largura") * 100).toFixed(4)),
        Height: Number((positive(dimensions.altura, "Dimensão altura") * 100).toFixed(4)),
      };
    });
    if (packs.reduce((sum, pack) => sum + pack.AmountPackages, 0) !== totalPackages)
      throw new Error("A soma dos volumes dos itens difere do total do pedido.");
    const phone = digits(input.contatoTelefone || this.config.RODONAVES_CONTATO_TELEFONE);
    if (phone.length < 10 || phone.length > 13)
      throw new Error("Telefone de contato ausente ou inválido para a Rodonaves.");
    const contractorDocument = this.config.RODONAVES_DOCUMENTO_CONTRATANTE ||
      this.config.BRASPRESS_CNPJ_REMETENTE;
    const contactName = String(input.clienteNome || this.config.RODONAVES_CONTATO_NOME || "").trim();
    if (!contactName) throw new Error("Nome de contato ausente para a Rodonaves.");
    return {
      OriginZipCode: postalCode(this.config.RODONAVES_CEP_ORIGEM),
      DestinationZipCode: postalCode(input.cepDestino),
      CustomerTaxIdRegistration: documentNumber(contractorDocument, "Documento contratante"),
      ReceiverCpfcnp: documentNumber(input.cnpjDestinatario, "Documento destinatário"),
      ContactName: contactName,
      ContactPhoneNumber: phone,
      TotalPackages: totalPackages,
      TotalWeight: positive(input.peso, "Peso total"),
      EletronicInvoiceValue: positive(input.vlrMercadoria, "Valor da mercadoria"),
      Packs: packs,
    };
  }

  async cityId(zipCode) {
    const body = await this.request("cities", "GET", "/api/cities/byzipcode", {
      params: { zipCode },
    });
    const city = Array.isArray(body) && body.length === 1 ? body[0] : body;
    const id = Number(city?.Id);
    if (!Number.isSafeInteger(id) || id <= 0)
      throw new Error("Rodonaves não encontrou uma cidade única para o CEP " + zipCode + ".");
    return id;
  }

  async quoteOptions(input, selectedModals) {
    if (selectedModals && !selectedModals.includes("RODOVIARIO"))
      throw new Error("Selecione a modalidade Rodoviário para a Rodonaves.");
    const payload = this.buildPayload(input);
    const [originId, destinationId] = await Promise.all([
      this.cityId(payload.OriginZipCode), this.cityId(payload.DestinationZipCode),
    ]);
    const raw = await this.request("quotation", "POST", "/api/v1/gera-cotacao", {
      data: { ...payload, OriginCityId: originId, DestinationCityId: destinationId },
    });
    const sourceValue = raw?.Value ?? raw?.FreightValue;
    const value = Number(typeof sourceValue === "string" ? sourceValue.replace(",", ".") : sourceValue);
    if (!Number.isFinite(value) || value <= 0)
      throw new Error("Rodonaves retornou uma cotação sem valor de frete válido.");
    const days = Number(raw.DeliveryTime);
    return [{
      transportadora: "Rodonaves",
      modal: "RODOVIARIO",
      valorFrete: Number(value.toFixed(2)),
      prazoDias: raw.DeliveryDaysOnError || !Number.isFinite(days) || days <= 0 ? null : Math.ceil(days),
      protocoloTransportadora: raw.ProtocolNumber == null && raw.ProtocolId == null
        ? null : String(raw.ProtocolNumber ?? raw.ProtocolId),
      raw,
    }];
  }
}

module.exports = { RodonavesAdapter, isRodonavesConfigured };
