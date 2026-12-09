"use strict";
const $ = (selector) => document.querySelector(selector);
const loginPanel = $("#loginPanel"), applicationPanel = $("#applicationPanel"),
  loginForm = $("#loginForm"), orderForm = $("#orderForm"), quoteForm = $("#quoteForm"),
  messageBox = $("#message"), packagesTable = $("#packagesTable");
let selectedOrderNumber = "", activeQuoteId = "";

function showMessage(message, type = "") {
  messageBox.textContent = message;
  messageBox.className = "message" + (type ? " " + type : "");
  messageBox.classList.remove("hidden");
  window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
}
function clearMessage() { messageBox.classList.add("hidden"); }
function setBusy(button, busy, label) {
  if (busy) {
    button.dataset.label = button.textContent;
    button.textContent = label || "Aguarde…";
  } else if (button.dataset.label) {
    button.textContent = button.dataset.label;
    delete button.dataset.label;
  }
  button.disabled = busy;
}
async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Não foi possível concluir a solicitação.");
  return body;
}
function showApplication(authenticated) {
  loginPanel.classList.toggle("hidden", authenticated);
  applicationPanel.classList.toggle("hidden", !authenticated);
  $("#logoutButton").classList.toggle("hidden", !authenticated);
}
function formatMoney(value) {
  return Number(value || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}
function escapeText(value) { return String(value == null ? "" : value); }
function addPackageRow(item = {}) {
  const row = document.createElement("tr");
  const values = [
    { key: "name", label: "Produto", value: item.description || "Volume", type: "text" },
    { key: "quantity", label: "Volumes", value: item.quantity || 1, type: "number", min: "1", step: "1" },
    { key: "lengthCm", label: "Comprimento em cm", value: item.comprimentoCm || "", type: "number", min: "0.01", step: "0.01" },
    { key: "widthCm", label: "Largura em cm", value: item.larguraCm || "", type: "number", min: "0.01", step: "0.01" },
    { key: "heightCm", label: "Altura em cm", value: item.alturaCm || "", type: "number", min: "0.01", step: "0.01" },
  ];
  values.forEach((field, index) => {
    const cell = document.createElement("td"), input = document.createElement("input");
    input.type = field.type;
    input.value = escapeText(field.value);
    input.dataset.field = field.key;
    input.setAttribute("aria-label", field.label);
    if (field.min) input.min = field.min;
    if (field.step) input.step = field.step;
    if (index === 0) {
      input.maxLength = 160;
      input.className = "package-name";
    } else input.required = true;
    cell.appendChild(input);
    row.appendChild(cell);
  });
  const removeCell = document.createElement("td"), remove = document.createElement("button");
  remove.type = "button";
  remove.className = "remove-row";
  remove.textContent = "×";
  remove.setAttribute("aria-label", "Remover linha de volume");
  remove.addEventListener("click", () => row.remove());
  removeCell.appendChild(remove);
  row.appendChild(removeCell);
  packagesTable.appendChild(row);
}
function setFormValue(name, value) {
  const input = quoteForm.elements.namedItem(name);
  if (input) input.value = value == null ? "" : String(value);
}
function quoteInputFromForm() {
  return {
    destinationPostalCode: quoteForm.elements.destinationPostalCode.value,
    recipientDocument: quoteForm.elements.recipientDocument.value,
    goodsValue: Number(quoteForm.elements.goodsValue.value),
    weightKg: Number(quoteForm.elements.weightKg.value),
    packages: [...packagesTable.querySelectorAll("tr")].map((row) => {
      const value = (key) => row.querySelector(`[data-field="${key}"]`).value;
      return {
        name: value("name"),
        quantity: Number(value("quantity")),
        lengthCm: Number(value("lengthCm")),
        widthCm: Number(value("widthCm")),
        heightCm: Number(value("heightCm")),
      };
    }),
  };
}
function resetQuote() {
  activeQuoteId = "";
  $("#quoteResult").classList.add("hidden");
  $("#applyButton").disabled = false;
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearMessage();
  const button = loginForm.querySelector("button");
  setBusy(button, true, "Entrando…");
  try {
    await api("/api/ui/session", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(loginForm))) });
    loginForm.reset();
    showApplication(true);
  } catch (error) {
    showMessage(error.message, "error");
  } finally { setBusy(button, false); }
});

$("#logoutButton").addEventListener("click", async () => {
  try { await api("/api/ui/session/logout", { method: "POST", body: "{}" }); } catch (_) { /* a sessão expirada já não autoriza operações */ }
  showApplication(false);
  quoteForm.classList.add("hidden");
  orderForm.reset();
  resetQuote();
});

orderForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearMessage();
  resetQuote();
  const number = $("#orderNumber").value.trim(), button = $("#loadOrderButton");
  if (!/^\d+$/.test(number)) return showMessage("Digite o número da venda usando apenas números.", "error");
  setBusy(button, true, "Buscando no Bling…");
  try {
    const draft = await api(`/api/ui/orders/by-number/${encodeURIComponent(number)}/draft`);
    selectedOrderNumber = number;
    $("#orderTitle").textContent = `Venda ${draft.orderNumber}`;
    $("#customerName").textContent = draft.customer || "Cliente sem nome retornado";
    setFormValue("destinationPostalCode", draft.destinationPostalCode);
    setFormValue("recipientDocument", draft.recipientDocument);
    setFormValue("goodsValue", draft.goodsValue);
    setFormValue("weightKg", draft.weightKg);
    packagesTable.replaceChildren();
    (draft.packages || []).forEach(addPackageRow);
    if (!draft.packages || !draft.packages.length) addPackageRow();
    const warnings = $("#warnings");
    warnings.replaceChildren();
    if (draft.warnings && draft.warnings.length) {
      const list = document.createElement("ul");
      draft.warnings.forEach((warning) => { const li = document.createElement("li"); li.textContent = warning; list.appendChild(li); });
      warnings.appendChild(list);
      warnings.classList.remove("hidden");
    } else warnings.classList.add("hidden");
    quoteForm.classList.remove("hidden");
    showMessage("Venda carregada. Confira e complete os dados antes de cotar.", "success");
  } catch (error) {
    if (error.message.includes("Sessão expirada")) showApplication(false);
    showMessage(error.message, "error");
  } finally { setBusy(button, false); }
});

quoteForm.addEventListener("input", resetQuote);
$("#addPackageButton").addEventListener("click", () => addPackageRow());

quoteForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearMessage();
  const button = $("#quoteButton");
  setBusy(button, true, "Consultando Braspress…");
  try {
    const result = await api(`/api/ui/orders/by-number/${encodeURIComponent(selectedOrderNumber)}/quote`, {
      method: "POST", body: JSON.stringify(quoteInputFromForm()),
    });
    activeQuoteId = result.quoteId;
    $("#freightValue").textContent = formatMoney(result.quote.freight);
    $("#deliveryEstimate").textContent = result.quote.deliveryEstimate || "Não informado";
    $("#quoteExpiry").textContent = new Date(result.expiresAt).toLocaleString("pt-BR");
    $("#quoteResult").classList.remove("hidden");
    showMessage("Cotação recebida. Confira o preço antes de lançar no pedido.", "success");
  } catch (error) {
    if (error.message.includes("Sessão expirada")) showApplication(false);
    showMessage(error.message, "error");
  } finally { setBusy(button, false); }
});

$("#applyButton").addEventListener("click", async () => {
  if (!activeQuoteId || !selectedOrderNumber) return;
  if (!window.confirm("Confirma lançar este valor de frete na venda do Bling?")) return;
  const button = $("#applyButton");
  setBusy(button, true, "Atualizando pedido…");
  try {
    const result = await api(`/api/ui/orders/by-number/${encodeURIComponent(selectedOrderNumber)}/quote/${encodeURIComponent(activeQuoteId)}/apply`, {
      method: "POST", body: "{}",
    });
    activeQuoteId = "";
    $("#quoteResult").classList.add("hidden");
    showMessage(`Frete de ${formatMoney(result.freight)} lançado na venda ${result.orderNumber || selectedOrderNumber}.`, "success");
  } catch (error) {
    if (error.message.includes("Sessão expirada")) showApplication(false);
    showMessage(error.message, "error");
  } finally { setBusy(button, false); }
});

api("/api/ui/session").then(() => showApplication(true)).catch(() => showApplication(false));
