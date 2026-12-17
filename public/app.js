"use strict";

const resultContainer = document.querySelector("#quote-result");
const globalMessage = document.querySelector("#global-message");
const form = document.querySelector("#quote-form");
const quoteButton = document.querySelector("#quote-button");
const carrierOptions = document.querySelector("#carrier-options");
let history = [];
let carriersReady = false;
quoteButton.disabled = true;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

function message(text, kind = "info") {
  globalMessage.textContent = text;
  globalMessage.className = "message " + kind;
  globalMessage.hidden = false;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  let data = {};
  try { data = await response.json(); } catch (_) {}
  if (response.status === 401) {
    location.replace("/login");
    throw new Error("Sua sessão expirou. Entre novamente.");
  }
  if (!response.ok) throw new Error(data.error || "Falha na solicitação.");
  return data;
}

function money(value) {
  return Number(value).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function decimal(value, digits = 2) {
  return Number(value || 0).toLocaleString("pt-BR", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function modalName(value) {
  return ({ RODOVIARIO: "Rodoviário", AEREO: "Aéreo", FLUVIAL: "Fluvial" })[value] || value || "Modal não informado";
}

async function loadCarriers() {
  carrierOptions.replaceChildren(element("p", "muted", "Carregando transportadoras configuradas..."));
  try {
    const data = await api("/api/transportadoras");
    const carriers = Array.isArray(data.transportadoras) ? data.transportadoras : [];
    carrierOptions.replaceChildren();
    if (!carriers.length) {
      carrierOptions.append(element("p", "muted", "Nenhuma transportadora configurada. Confira as credenciais no ambiente do middleware."));
      return;
    }
    for (const carrier of carriers) {
      const card = element("div", "carrier-choice");
      const heading = element("label", "carrier-choice-header");
      const enabled = document.createElement("input");
      enabled.type = "checkbox";
      enabled.className = "carrier-enabled";
      enabled.value = carrier.codigo;
      enabled.checked = true;
      heading.append(enabled, element("span", "", carrier.nome));
      const modes = element("div", "carrier-modes");
      for (const modal of carrier.modais || []) {
        const label = element("label", "modal-choice");
        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = modal;
        input.checked = true;
        input.dataset.carrierModal = carrier.codigo;
        label.append(input, element("span", "", modalName(modal)));
        modes.append(label);
      }
      enabled.addEventListener("change", () => {
        for (const mode of modes.querySelectorAll("input")) mode.disabled = !enabled.checked;
      });
      card.append(heading, modes);
      carrierOptions.append(card);
    }
    carriersReady = true;
    quoteButton.disabled = false;
  } catch (error) {
    carrierOptions.replaceChildren(element("p", "message error", error.message));
  }
}

function selectedCarrierModalities() {
  const selection = {};
  for (const carrier of carrierOptions.querySelectorAll(".carrier-enabled:checked")) {
    selection[carrier.value] = Array.from(
      carrierOptions.querySelectorAll('[data-carrier-modal="' + CSS.escape(carrier.value) + '"]:checked'),
      (input) => input.value,
    );
  }
  return selection;
}

function dateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("pt-BR");
}

function renderSummary(quote) {
  const card = element("section", "panel order-summary");
  const heading = element("div", "section-heading");
  const title = element("div");
  title.append(element("p", "eyebrow", "PEDIDO ENCONTRADO"));
  title.append(element("h2", "", "Venda " + quote.pedidoNumero));
  const protocol = element("div", "protocol");
  protocol.append(element("span", "", "Protocolo: " + quote.protocolo));
  const copy = element("button", "", "Copiar");
  copy.type = "button";
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(quote.protocolo);
      message("Protocolo copiado.");
    } catch (_) { message("Não foi possível copiar o protocolo.", "error"); }
  });
  protocol.append(copy);
  heading.append(title, protocol);
  card.append(heading);
  const grid = element("div", "summary-grid");
  const products = quote.resumo && Array.isArray(quote.resumo.itens)
    ? quote.resumo.itens
    : [];
  const totalVolumeM3 = products.reduce((sum, product) => {
    const d = product.dimensoesMetros || {};
    const quantity = Number(product.quantidade) || 0;
    const oneVolume = Number(d.comprimento) * Number(d.largura) * Number(d.altura);
    return sum + (Number.isFinite(oneVolume) ? oneVolume * quantity : 0);
  }, 0);
  const values = [
    ["Cliente", quote.clienteNome || (quote.resumo && quote.resumo.clienteNome) || "Não informado"],
    ["Destino", [quote.cepDestino, quote.ufDestino].filter(Boolean).join(" / ")],
    ["Peso total", Number(quote.pesoTotal).toLocaleString("pt-BR") + " kg"],
    ["Valor da mercadoria", money(quote.valorMercadoria)],
    ["Volumes", quote.resumo && quote.resumo.volumes != null ? quote.resumo.volumes : "—"],
    ["Volumetria total", decimal(totalVolumeM3, 4) + " m³"],
  ];
  for (const [label, value] of values) {
    const item = element("div", "summary-item");
    item.append(element("span", "", label), element("strong", "", value));
    grid.append(item);
  }
  card.append(grid);
  if (products.length) {
    const details = element("details", "items-details");
    details.open = true;
    details.style.marginTop = "16px";
    const summary = element("summary", "", "Produtos e dimensões consultados");
    const list = element("div", "history-list");
    list.style.marginTop = "10px";
    for (const product of products) {
      const dimensions = product.dimensoesMetros || {};
      const lengthCm = Number(dimensions.comprimento) * 100;
      const widthCm = Number(dimensions.largura) * 100;
      const heightCm = Number(dimensions.altura) * 100;
      const volumeM3 = Number(dimensions.comprimento) * Number(dimensions.largura) * Number(dimensions.altura);
      const quantity = Number(product.quantidade) || 0;
      const row = element("div", "history-row");
      row.append(element("span", "", product.sku + " · " + product.nome + " · qtd. " + product.quantidade));
      row.append(element("span", "", "Comprimento " + decimal(lengthCm) + " cm · Largura " + decimal(widthCm) + " cm · Altura " + decimal(heightCm) + " cm"));
      row.append(element("span", "", "Peso unitário " + decimal(product.pesoUnitario, 3) + " kg · Volumetria " + decimal(volumeM3 * quantity, 4) + " m³ (" + quantity + " volume(s))"));
      list.append(row);
    }
    details.append(summary, list);
    card.append(details);
  }
  return card;
}

function renderOption(option, flags) {
  const card = element("article", "option-card" + (flags.bestPrice ? " best-price" : "") + (option.erroMensagem ? " option-error" : ""));
  const title = element("h3", "", option.transportadora || "Transportadora");
  card.append(title);
  const badges = element("div", "badges");
  if (option.modal) badges.append(element("span", "badge", modalName(option.modal)));
  if (flags.bestPrice) badges.append(element("span", "badge best", "Menor preço"));
  if (flags.bestDeadline) badges.append(element("span", "badge best", "Menor prazo"));
  card.append(badges);
  if (option.erroMensagem) {
    card.append(element("p", "", option.erroMensagem));
    return card;
  }
  card.append(element("p", "option-price", money(option.valorFrete)));
  card.append(element("p", "option-deadline", option.prazoDias ? "Prazo estimado: " + option.prazoDias + " dia(s) útil(eis)" : "Prazo não informado"));
  if (option.protocoloTransportadora)
    card.append(element("p", "provider-protocol", "Referência da transportadora: " + option.protocoloTransportadora));
  if (option.servico)
    card.append(element("p", "service-name", "Serviço: " + option.servico));
  return card;
}

function renderQuote(quote) {
  resultContainer.replaceChildren();
  resultContainer.append(renderSummary(quote));
  const heading = element("div", "options-heading");
  heading.append(element("h2", "", "Opções de frete"));
  resultContainer.append(heading);
  const options = Array.isArray(quote.opcoes) ? quote.opcoes : [];
  const successful = options.filter((option) => !option.erroMensagem && Number.isFinite(Number(option.valorFrete)));
  const minPrice = successful.length ? Math.min(...successful.map((option) => Number(option.valorFrete))) : null;
  const knownDeadlines = successful.map((option) => Number(option.prazoDias)).filter((days) => Number.isFinite(days) && days > 0);
  const minDeadline = knownDeadlines.length ? Math.min(...knownDeadlines) : null;
  if (!successful.length) {
    resultContainer.append(element("div", "empty-options", "Nenhuma transportadora retornou uma cotação válida. Consulte o histórico ou revise os dados do pedido e as credenciais."));
  }
  const grid = element("div", "options-grid");
  for (const option of options) {
    grid.append(renderOption(option, {
      bestPrice: minPrice != null && Number(option.valorFrete) === minPrice,
      bestDeadline: minDeadline != null && Number(option.prazoDias) === minDeadline,
    }));
  }
  if (options.length) resultContainer.append(grid);
  if (quote.status === "partial")
    resultContainer.append(element("p", "message info", "Uma ou mais transportadoras falharam. As opções disponíveis continuam válidas para comparação."));
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const pedido = document.querySelector("#pedido").value.trim();
  if (!/^\d{1,20}$/.test(pedido)) {
    message("Informe apenas o ID interno ou número numérico do pedido.", "error");
    return;
  }
  const transportadoras = selectedCarrierModalities();
  if (!Object.keys(transportadoras).length || !Object.values(transportadoras).some((modais) => modais.length)) {
    message("Selecione ao menos uma transportadora e modalidade.", "error");
    return;
  }
  quoteButton.disabled = true;
  quoteButton.textContent = "Consultando...";
  globalMessage.hidden = true;
  resultContainer.replaceChildren();
  try {
    const quote = await api("/api/cotacoes", {
      method: "POST",
      body: JSON.stringify({ pedido, transportadoras }),
    });
    renderQuote(quote);
    message("Cotação concluída. A equipe pode usar os valores e prazos exibidos para decidir o frete.");
    if (document.querySelector("#history-panel").open) await loadHistory();
  } catch (error) {
    message(error.message, "error");
  } finally {
    quoteButton.disabled = !carriersReady;
    quoteButton.textContent = "Cotar fretes";
  }
});

async function loadHistory() {
  const target = document.querySelector("#history-list");
  target.replaceChildren(element("p", "muted", "Carregando histórico..."));
  try {
    const data = await api("/api/cotacoes?limit=100");
    history = data.cotacoes || [];
    renderHistory();
  } catch (error) {
    target.replaceChildren(element("p", "message error", error.message));
  }
}

function renderHistory() {
  const target = document.querySelector("#history-list");
  const search = document.querySelector("#history-search").value.trim().toUpperCase();
  target.replaceChildren();
  const filtered = history.filter((quote) => !search || quote.protocolo.includes(search));
  if (!filtered.length) {
    target.append(element("p", "muted", history.length ? "Nenhuma cotação corresponde ao protocolo." : "Ainda não há cotações salvas."));
    return;
  }
  for (const quote of filtered) {
    const row = element("div", "history-row");
    const data = element("span", "", quote.protocolo + " · Venda " + quote.pedidoNumero + " · " + dateTime(quote.createdAt));
    const open = element("button", "", "Ver cotação");
    open.type = "button";
    open.addEventListener("click", async () => {
      try {
        const detail = await api("/api/cotacoes/" + encodeURIComponent(quote.protocolo));
        renderQuote(detail);
        document.querySelector("#quote-result").scrollIntoView({ behavior: "smooth", block: "start" });
      } catch (error) { message(error.message, "error"); }
    });
    row.append(data, open);
    target.append(row);
  }
}

document.querySelector("#history-panel").addEventListener("toggle", (event) => {
  if (event.currentTarget.open && !history.length) loadHistory();
});
loadCarriers();
document.querySelector("#history-search").addEventListener("input", renderHistory);
document.querySelector("#refresh-history").addEventListener("click", loadHistory);
document.querySelector("#logout").addEventListener("click", async () => {
  try { await api("/auth/web/logout", { method: "POST" }); }
  finally { location.replace("/login"); }
});
