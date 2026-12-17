"use strict";

const form = document.querySelector("#login-form");
const message = document.querySelector("#login-message");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  message.hidden = true;
  try {
    const response = await fetch("/auth/web/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Não foi possível entrar.");
    location.assign("/cotacao");
  } catch (error) {
    message.textContent = error.message;
    message.className = "message error";
    message.hidden = false;
  } finally {
    button.disabled = false;
  }
});
