"use strict";
const axios = require("axios");
const digits = (value) => String(value == null ? "" : value).replace(/\D/g, "");
function required(value, label) {
  if (value == null || String(value).trim() === "")
    throw new Error(label + " obrigatório.");
  return value;
}
function unwrap(data) {
  return data && Object.prototype.hasOwnProperty.call(data, "data")
    ? data.data
    : data;
}

class BraspressApiError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "BraspressApiError";
    this.statusCode = Number(details.statusCode || details.httpStatus || 0);
    this.dateTime = details.dateTime || null;
    this.errorList = Array.isArray(details.errorList) ? details.errorList : [];
    this.isNotFound = this.statusCode === 404;
  }
}

function errorMessage(body, fallback) {
  const primary = body && body.message;
  const details = Array.isArray(body && body.errorList)
    ? body.errorList
        .map((item) => {
          if (typeof item === "string") return item;
          if (!item || typeof item !== "object") return String(item || "");
          return item.message || item.descricao || item.description || JSON.stringify(item);
        })
        .filter(Boolean)
    : [];
  return [primary || fallback, ...details].filter(Boolean).join("; ");
}

function toBraspressError(error) {
  if (error instanceof BraspressApiError) return error;
  const body = error && error.response && error.response.data;
  const httpStatus = error && error.response && error.response.status;
  const bodyStatus = body && Number(body.statusCode);
  return new BraspressApiError(
    errorMessage(body, error && error.message ? error.message : "Falha na API Braspress."),
    {
      statusCode: bodyStatus || httpStatus,
      dateTime: body && body.dateTime,
      errorList: body && body.errorList,
    },
  );
}

function parseTrackingResponse(response) {
  const body = unwrap(response);
  const bodyStatus = body && Number(body.statusCode);
  if (bodyStatus >= 400) {
    throw new BraspressApiError(errorMessage(body, "Erro de tracking Braspress."), {
      statusCode: bodyStatus,
      dateTime: body.dateTime,
      errorList: body.errorList,
    });
  }

  const list = Array.isArray(body)
    ? body
    : Array.isArray(body && body.conhecimentos)
      ? body.conhecimentos
      : body && body.conhecimentos
        ? [body.conhecimentos]
        : body && typeof body === "object" && (body.numero || body.status)
          ? [body]
          : [];
  const valid = list.filter((item) => item && typeof item === "object");
  return { body, conhecimentos: valid, conhecimento: valid.at(-1) || null };
}

class BraspressAdapter {
  constructor(config = process.env) {
    this.config = config;
    const username = config.BRASPRESS_USER || config.BRASPRESS_USERNAME;
    const password = config.BRASPRESS_PASS || config.BRASPRESS_PASSWORD;
    if (!username || !password)
      throw new Error("Configure BRASPRESS_USER e BRASPRESS_PASS.");
    this.http = axios.create({
      baseURL: (
        config.BRASPRESS_API_BASE_URL || "https://api.braspress.com"
      ).replace(/\/+$/, ""),
      timeout: Number(config.BRASPRESS_TIMEOUT_MS || 20000),
      auth: {
        username,
        password,
      },
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      maxRedirects: 0,
    });
  }
  async quote(payload) {
    try {
      const data = unwrap(
        (await this.http.post("/v1/cotacao/calcular/json", payload)).data,
      );
      if (data && Number(data.statusCode) >= 400) {
        throw new BraspressApiError(errorMessage(data, "Braspress recusou a cotação."), {
          statusCode: data.statusCode,
          dateTime: data.dateTime,
          errorList: data.errorList,
        });
      }
      return data;
    } catch (error) {
      throw toBraspressError(error);
    }
  }
  buildQuotePayload(input) {
    return buildQuotePayload({ ...input, config: this.config });
  }
  normalizeQuoteResponse(response) {
    return unwrap(response);
  }
  async getTrackingCnpjForOrder(order, getContact) {
    const freightType = String(
      (order.transporte && order.transporte.tipoFrete) ||
      this.config.BRASPRESS_TIPO_FRETE ||
      "1",
    );
    if (freightType === "2" || /fob/i.test(freightType)) {
      const contact = await getContact(order);
      return digits(contact.numeroDocumento || contact.cnpj || contact.cpf);
    }
    return digits(this.config.BRASPRESS_TRACKING_CNPJ || "27119590000122");
  }
  async getTrackingByOrder(cnpj, number) {
    return this._tracking("/v3/tracking/byNumPedido/", cnpj, number);
  }
  async getTrackingByInvoice(cnpj, number) {
    return this._tracking("/v3/tracking/byNf/", cnpj, number);
  }
  async _tracking(path, cnpj, number) {
    const clean = digits(required(cnpj, "CNPJ tomador"));
    if (![11, 14].includes(clean.length))
      throw new Error("CNPJ/CPF do tomador deve conter 11 ou 14 dígitos.");
    const rawNumber = String(required(number, "Número tracking")).trim();
    const cleanNumber = path.includes("byNf")
      ? digits(rawNumber)
      : encodeURIComponent(rawNumber);
    if (!cleanNumber) throw new Error("Número da NF deve conter dígitos.");
    try {
      const response = await this.http.get(
        path + clean + "/" + cleanNumber + "/json",
      );
      return response.data;
    } catch (error) {
      throw toBraspressError(error);
    }
  }
}
function buildQuotePayload(input) {
  const config = input.config || process.env,
    clean = (v) => digits(v);
  const sender = clean(
    required(config.BRASPRESS_CNPJ_REMETENTE, "BRASPRESS_CNPJ_REMETENTE"),
  );
  const recipient = clean(
    required(
      input.cnpjDestinatario || config.BRASPRESS_CNPJ_DESTINATARIO,
      "documento destinatário",
    ),
  );
  const origin = clean(
    required(config.BRASPRESS_CEP_ORIGEM, "BRASPRESS_CEP_ORIGEM"),
  );
  const destination = clean(required(input.cepDestino, "CEP destino"));
  if (sender.length !== 14)
    throw new Error("CNPJ remetente deve ter 14 dígitos.");
  if (![11, 14].includes(recipient.length))
    throw new Error("Documento destinatário deve ter 11 ou 14 dígitos.");
  if (origin.length !== 8 || destination.length !== 8)
    throw new Error("CEP deve ter 8 dígitos.");
  const positive = (v, label) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0)
      throw new Error(label + " precisa ser maior que zero.");
    return n;
  };
  if (!Array.isArray(input.cubagem) || !input.cubagem.length)
    throw new Error("Cubagem obrigatória.");
  const type = String(config.BRASPRESS_TIPO_FRETE || "1");
  if (!["1", "2", "3"].includes(type))
    throw new Error("BRASPRESS_TIPO_FRETE aceita 1, 2 ou 3.");
  const result = {
    cnpjRemetente: sender,
    cnpjDestinatario: recipient,
    modal: config.BRASPRESS_MODAL || "R",
    tipoFrete: type,
    cepOrigem: origin,
    cepDestino: destination,
    vlrMercadoria: positive(input.vlrMercadoria, "Valor mercadoria"),
    peso: positive(input.peso, "Peso"),
    volumes: Math.floor(positive(input.volumes, "Volumes")),
    cubagem: input.cubagem.map((v) => ({
      comprimento: positive(v.comprimento, "Comprimento"),
      largura: positive(v.largura, "Largura"),
      altura: positive(v.altura, "Altura"),
      volumes: Math.floor(positive(v.volumes, "Volumes cubagem")),
    })),
  };
  if (type === "3")
    result.cnpjConsignado = clean(
      required(config.BRASPRESS_CNPJ_CONSIGNADO, "BRASPRESS_CNPJ_CONSIGNADO"),
    );
  return result;
}
module.exports = {
  BraspressAdapter,
  BraspressApiError,
  buildQuotePayload,
  parseTrackingResponse,
  toBraspressError,
};
