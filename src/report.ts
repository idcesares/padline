import { CATEGORIES, CONTACT_MAX, NOTE_MAX } from "../shared/moderation";
import { checkSlug, normalizeSlug } from "../shared/slug";
import { $, esc, hostLabel } from "./dom";
import { applyI18n, t } from "./i18n";
import { renderNotice } from "./notice";

/**
 * `/report`: the public form (ADR-0002). The answer is the same whether or not
 * the pad exists, so this page never says which it was. `pad` pre-fills the
 * address when the visitor came from a pad's menu.
 */
export function mountReport(app: HTMLElement, pad: string, home: () => void): () => void {
  app.innerHTML = `
    <section class="screen">
      <div class="stage">
        <div><button class="wordmark linklike" type="button" id="rHome">padline<span class="caret" aria-hidden="true"></span></button></div>
        <form class="notice form" id="rForm" autocomplete="off" novalidate>
          <h1 data-i18n="r.title"></h1>
          <p data-i18n="r.sub"></p>
          <div class="fld">
            <label for="rPad" data-i18n="r.pad"></label>
            <span class="addr sm"><span class="pre" aria-hidden="true">${esc(hostLabel())}/</span><input id="rPad" type="text" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="80" value="${esc(pad)}" aria-describedby="rPadErr"></span>
            <p class="field-error" id="rPadErr" role="alert"></p>
          </div>
          <label class="fld"><span data-i18n="r.cat"></span>
            <select id="rCat">${CATEGORIES.map((c) => `<option value="${c}" data-i18n="cat.${c}"></option>`).join("")}</select>
          </label>
          <label class="fld"><span data-i18n="r.note"></span>
            <textarea id="rNote" rows="3" maxlength="${NOTE_MAX}"></textarea>
            <span class="hint"><span data-i18n="r.note.hint"></span> <span id="rCount"></span></span>
          </label>
          <div class="fld">
            <label for="rContact" data-i18n="r.contact"></label>
            <input id="rContact" type="email" maxlength="${CONTACT_MAX}" autocapitalize="off" spellcheck="false" aria-describedby="rContactErr">
            <p class="field-error" id="rContactErr" role="alert"></p>
          </div>
          <p class="help err" id="rErr" role="alert"></p>
          <div class="acts">
            <button class="btn primary" type="submit" id="rSend" data-i18n="r.send"></button>
            <button class="btn line" type="button" id="rBack" data-i18n="e.home"></button>
          </div>
        </form>
      </div>
    </section>`;
  applyI18n(app);

  const padInput = $<HTMLInputElement>("#rPad", app);
  const cat = $<HTMLSelectElement>("#rCat", app);
  const note = $<HTMLTextAreaElement>("#rNote", app);
  const contact = $<HTMLInputElement>("#rContact", app);
  const padError = $("#rPadErr", app);
  const contactError = $("#rContactErr", app);
  const count = $("#rCount", app);
  const err = $("#rErr", app);
  const send = $<HTMLButtonElement>("#rSend", app);
  let disposed = false;

  function setFieldError(input: HTMLInputElement, error: HTMLElement, message = "") {
    if (message) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
    error.textContent = message;
  }

  const renderCount = () => {
    count.textContent = `${note.value.length}/${NOTE_MAX}`;
  };
  renderCount();
  note.addEventListener("input", renderCount);
  padInput.addEventListener("input", () => {
    if (padError.textContent && checkSlug(normalizeSlug(padInput.value)) === "ok") {
      setFieldError(padInput, padError);
    }
  });
  contact.addEventListener("input", () => {
    if (contactError.textContent && contact.validity.valid) setFieldError(contact, contactError);
  });
  $("#rHome", app).addEventListener("click", home);
  $("#rBack", app).addEventListener("click", home);

  $("#rForm", app).addEventListener("submit", async (e) => {
    // The page's CSP has form-action 'none': the report goes out by fetch.
    e.preventDefault();
    err.textContent = "";
    const slug = normalizeSlug(padInput.value);
    const validPad = checkSlug(slug) === "ok";
    const validContact = contact.validity.valid;
    setFieldError(padInput, padError, validPad ? "" : t("r.err.pad"));
    setFieldError(contact, contactError, validContact ? "" : t("r.err.contact"));
    if (!validPad || !validContact) {
      (validPad ? contact : padInput).focus();
      return;
    }
    send.disabled = true;
    send.textContent = t("r.sending");
    try {
      const res = await fetch("/api/report", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          slug,
          category: cat.value,
          note: note.value,
          contact: contact.value,
        }),
      });
      if (!res.ok) throw new Error(String(res.status));
      if (disposed) return;
      renderNotice(app, {
        title: t("r.done.t"),
        body: t("r.done.b"),
        actions: [{ label: t("e.home"), primary: true, run: home }],
      });
    } catch {
      if (disposed) return;
      err.textContent = t("r.err");
      send.disabled = false;
      send.textContent = t("r.send");
    }
  });

  padInput.focus({ preventScroll: true });
  return () => { disposed = true; };
}
