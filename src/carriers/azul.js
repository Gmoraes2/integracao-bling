"use strict";

const axios = require("axios");
const digits = (value) => String(value == null ? "" : value).replace(/\D/g, "");

function required(value, label) {
  if (value == null || String(value).trim() === "")
    throw new Error(label + " obrigatório.");
  return value;
}

function numberValue(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const normalized = value.includes(",")
    ? value.replace(/\./g, "").replace(",", ".")
    : value;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function unwrapValue(response) {
  let value = response;
  for (let i = 0; i < 4; i += 1) {
    if (!value || typeof value !== "object") break;
    if (Object.prototype.hasOwnProperty.call(value, "Value")) {
      value = value.Value;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(value, "data")) {
      value = value.data;
      continue;
    }
    break;
  }
  return value;
}

function apiMessage(body, fallback) {
  const primary = body && (body.ErrorText || body.message || body.error);
  const details = Array.isArray(body && body.errorList)
    ? body.errorList.map((item) =>
        typeof item === "string" ? item : item && (item.message || item.descricao) || "",
      ).filter(Boolean)
    : [];
  return [primary || fallback, ...details].filter(Boolean).join("; ");
}

function getAzulCredentials(config = process.env) {
  const requestedEnvironment = String(config.AZUL_AMBIENTE || "homologacao")
    .trim()
    .toLowerCase();
  const environmentAliases = {
    homolog: "homologacao",
    homologacao: "homologacao",
    homologation: "homologacao",
    hml: "homologacao",
    prod: "producao",
    producao: "producao",
    production: "producao",
  };
  const environment = environmentAliases[requestedEnvironment];
  if (!environment) {
    throw new Error("AZUL_AMBIENTE deve ser homologacao ou producao.");
  }

  const prefix = environment === "homologacao" ? "AZUL_HOMOLOG" : "AZUL_PRODUCAO";
  const email = config[`${prefix}_EMAIL`] ||
    (environment === "homologacao" ? config.AZUL_EMAIL : "");
  const password = config[`${prefix}_SENHA`] ||
    (environment === "homologacao" ? config.AZUL_SENHA : "");
  if (!email || !password) {
    throw new Error(`Configure ${prefix}_EMAIL e ${prefix}_SENHA no .env.`);
  }

  return { environment, email, password };
}

function isAzulConfigured(config = process.env) {
  try {
    getAzulCredentials(config);
    return Boolean(config.AZUL_CEP_ORIGEM);
  } catch (_error) {
    return false;
  }
}

class AzulApiError extends Error {
  constructor(message, statusCode = 0) {
    super(message);
    this.name = "AzulApiError";
    this.statusCode = Number(statusCode) || 0;
  }
}

class AzulAdapter {
  constructor(config = process.env) {
    this.config = config;
    const credentials = getAzulCredentials(config);
    this.environment = credentials.environment;
    this.email = credentials.email;
    this.password = credentials.password;
    this.http = axios.create({
      baseURL: (config.AZUL_API_BASE_URL || "https://hmg.onlineapp.com.br/EDIv2_API_INTEGRACAO_Toolkit").replace(/\/+$/, ""),
      timeout: Number(config.AZUL_TIMEOUT_MS || 20000),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      maxRedirects: 0,
    });
  }

  supportedQuoteModals() {
    return ["AEREO"];
  }

  async post(path, payload, fallback) {
    let response;
    try {
      response = await this.http.post(path, payload);
    } catch (error) {
      const body = error && error.response && error.response.data;
      throw new AzulApiError(
        apiMessage(body, error && error.response && error.response.statusText || fallback),
        error && error.response && error.response.status,
      );
    }
    const body = response.data;
    if (body && (body.HasErrors === true || body.ErrorText))
      throw new AzulApiError(apiMessage(body, fallback), response.status);
    return body;
  }

  async authenticate() {
    const response = await this.post(
      "/api/Autenticacao/AutenticarUsuario",
      { Email: this.email, Senha: this.password },
      "Falha na autenticação da API Azul.",
    );
    const token = unwrapValue(response);
    if (typeof token !== "string" || !token.trim())
      throw new AzulApiError("A Azul não retornou o token de acesso.");
    return token.trim();
  }

  buildQuotePayload(input, token) {
    const origin = digits(required(this.config.AZUL_CEP_ORIGEM, "AZUL_CEP_ORIGEM"));
    const destination = digits(required(input.cepDestino, "CEP destino"));
    if (origin.length !== 8 || destination.length !== 8)
      throw new Error("Os CEPs de origem e destino da Azul devem conter 8 dígitos.");

    const weight = numberValue(input.peso);
    const goodsValue = numberValue(input.vlrMercadoria);
    const volumeCount = Number(input.volumes);
    if (weight == null || weight <= 0)
      throw new Error("Peso real inválido para cotação Azul.");
    if (goodsValue == null || goodsValue <= 0)
      throw new Error("Valor da mercadoria inválido para cotação Azul.");
    if (!Number.isInteger(volumeCount) || volumeCount <= 0)
      throw new Error("Quantidade de volumes inválida para cotação Azul.");

    if (!Array.isArray(input.itens) || !input.itens.length)
      throw new Error("A cotação Azul exige produtos com peso e dimensões.");
    const items = input.itens.map((item) => {
      const dimensions = item.dimensoes || {};
      const quantity = Number(item.quantidade);
      const unitWeight = numberValue(item.pesoUnitario);
      const height = numberValue(dimensions.altura);
      const length = numberValue(dimensions.comprimento);
      const width = numberValue(dimensions.largura);
      if (!Number.isInteger(quantity) || quantity <= 0 || unitWeight == null || unitWeight <= 0 ||
          height == null || length == null || width == null || height <= 0 || length <= 0 || width <= 0)
        throw new Error("Item sem quantidade, peso ou dimensões válidas para a cotação Azul.");

      // O Bling entrega dimensões normalizadas em metros; a API Azul recebe cm.
      const dimensionsCm = {
        Altura: Number((height * 100).toFixed(2)),
        Comprimento: Number((length * 100).toFixed(2)),
        Largura: Number((width * 100).toFixed(2)),
      };
      if (dimensionsCm.Altura + dimensionsCm.Comprimento + dimensionsCm.Largura < 45)
        throw new Error("A soma das dimensões do item deve ser de pelo menos 45 cm para a Azul.");

      return {
        Volume: quantity,
        Peso: Number((unitWeight * quantity).toFixed(3)),
        ...dimensionsCm,
      };
    });

    const deliveryType = String(this.config.AZUL_TIPO_ENTREGA || "DOMICILIO").toUpperCase();
    if (!["DOMICILIO", "AEROPORTO"].includes(deliveryType))
      throw new Error("AZUL_TIPO_ENTREGA aceita DOMICILIO ou AEROPORTO.");
    const destinationBase = String(this.config.AZUL_BASE_DESTINO || "").trim();
    if (deliveryType === "AEROPORTO" && !destinationBase)
      throw new Error("AZUL_BASE_DESTINO é obrigatória quando AZUL_TIPO_ENTREGA=AEROPORTO.");

    const cubicWeightDivisor = Number(this.config.AZUL_PESO_CUBADO_DIVISOR || 6000);
    if (!Number.isFinite(cubicWeightDivisor) || cubicWeightDivisor <= 0)
      throw new Error("AZUL_PESO_CUBADO_DIVISOR deve ser maior que zero.");
    const cubicWeight = input.itens.reduce((sum, item) => {
      const d = item.dimensoes || {};
      const itemVolumeCm3 = numberValue(d.altura) * 100 * numberValue(d.comprimento) * 100 * numberValue(d.largura) * 100;
      return sum + (itemVolumeCm3 / cubicWeightDivisor) * Number(item.quantidade);
    }, 0);

    const payload = {
      Token: token,
      BaseOrigem: String(this.config.AZUL_BASE_ORIGEM || "").trim(),
      CEPOrigem: origin,
      BaseDestino: destinationBase,
      CEPDestino: destination,
      PesoCubado: Number(cubicWeight.toFixed(3)),
      PesoReal: Number(weight.toFixed(3)),
      Volume: volumeCount,
      ValorTotal: Number(goodsValue.toFixed(2)),
      Pedido: String(input.pedidoNumero || ""),
      SiglaServico: String(this.config.AZUL_SIGLA_SERVICO || "").trim(),
      TaxaColeta: String(this.config.AZUL_TAXA_COLETA || "false").toLowerCase() === "true",
      TipoEntrega: deliveryType === "AEROPORTO" ? "Aeroporto" : "Domicilio",
      Coleta: String(this.config.AZUL_COLETA || "false").toLowerCase() === "true",
      Itens: items,
    };
    return payload;
  }

  async quoteOptions(input, selectedModals) {
    const selected = Array.isArray(selectedModals)
      ? selectedModals.map((value) => String(value).toUpperCase())
      : ["AEREO"];
    if (!selected.includes("AEREO")) return [];

    const token = await this.authenticate();
    const payload = this.buildQuotePayload(input, token);
    const response = await this.post(
      "/api/Cotacao/Enviar",
      payload,
      "Falha na cotação da Azul.",
    );
    const value = unwrapValue(response);
    const rows = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
    if (!rows.length) {
      return [{
        transportadora: "Azul",
        modal: "AEREO",
        erroMensagem: "A Azul não retornou serviços de cotação para este destino e carga.",
        raw: response,
      }];
    }

    return rows.map((row) => {
      const amount = numberValue(row && row.Total);
      const days = numberValue(row && row.Prazo);
      if (amount == null || amount <= 0) {
        return {
          transportadora: "Azul",
          servico: row && row.NomeServico ? String(row.NomeServico) : null,
          modal: "AEREO",
          erroMensagem: "A Azul retornou um serviço sem valor Total válido.",
          raw: row,
        };
      }
      const providerId = row.ID_Cotacao;
      return {
        transportadora: "Azul",
        servico: row.NomeServico == null ? null : String(row.NomeServico),
        modal: "AEREO",
        valorFrete: Number(amount.toFixed(2)),
        prazoDias: days != null && days > 0 ? Math.ceil(days) : null,
        protocoloTransportadora:
          providerId == null || String(providerId) === "0" ? null : String(providerId),
        raw: row,
      };
    });
  }
}

module.exports = {
  AzulAdapter,
  AzulApiError,
  getAzulCredentials,
  isAzulConfigured,
  numberValue,
  unwrapValue,
};
