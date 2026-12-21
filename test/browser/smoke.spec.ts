import { randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { expect, test, type Locator } from "@playwright/test";
import { CUSTOM_PREFIX, MESSAGE_SYNC_PART, PAD_SAVED_STATE_PREFIX } from "../../shared/protocol";
import { MAX_MESSAGE_BYTES, MSG_PAD_FULL, MSG_PAD_OK } from "../../shared/limits";

test.use({
  baseURL: async ({}, use) => {
    await use(process.env.PADLINE_BROWSER_URL);
  },
});

const newSlug = () => `smoke-${randomUUID()}`;

// CodeMirror renders presence and placeholders inside the textbox alongside the pad text.
const padText = (pad: Locator) => pad.evaluate((editor) => {
  const copy = editor.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(".cm-ySelectionCaret, .cm-placeholder").forEach((widget) => widget.remove());
  return copy.textContent;
});

test("two devices converge and save after an offline edit", async ({ page, browser, baseURL }) => {
  const slug = newSlug();
  const otherContext = await browser.newContext({ baseURL, locale: "en-US" });
  try {
    const other = await otherContext.newPage();
    let offline = false;
    let disconnect: (() => Promise<void[]>) | undefined;
    let connections = 0;
    // Chromium's offline mode can leave an established WebSocket open.
    await other.routeWebSocket("**/parties/pad-room/**", (route) => {
      if (offline) return route.close({ code: 1000 });
      const server = route.connectToServer();
      disconnect = () => Promise.all([route.close({ code: 1000 }), server.close({ code: 1000 })]);
      connections++;
    });
    await Promise.all([page.goto(`/${slug}`), other.goto(`/${slug}`)]);
    const onlinePad = page.getByRole("textbox", { name: "Pad text" });
    const offlinePad = other.getByRole("textbox", { name: "Pad text" });
    const status = (tab: typeof page) => tab.getByRole("status").filter({ hasText: /^(Saved|Saving|Offline)$/ });

    await expect(status(page)).toHaveText("Saved");
    await onlinePad.pressSequentially("Shared");
    await expect.poll(() => padText(offlinePad)).toBe("Shared");
    await expect(status(page)).toHaveText("Saved");

    offline = true;
    await otherContext.setOffline(true);
    if (!disconnect) throw new Error("The second browser did not connect to the room.");
    await disconnect();
    await expect(status(other)).toHaveText("Offline");
    await expect(other.getByText(/Changes stay on this device/)).toBeVisible();
    await offlinePad.press("End");
    await offlinePad.pressSequentially(" offline edit");
    await expect.poll(() => padText(offlinePad)).toBe("Shared offline edit");
    expect(await padText(onlinePad)).toBe("Shared");

    offline = false;
    await otherContext.setOffline(false);
    await expect.poll(() => connections).toBeGreaterThan(1);
    await expect.poll(() => padText(onlinePad), { timeout: 15_000 }).toBe("Shared offline edit");
    await expect.poll(() => padText(offlinePad)).toBe("Shared offline edit");
    await expect(status(page)).toHaveText("Saved");
    await expect(status(other)).toHaveText("Saved");
    await expect(other.getByText(/Changes stay on this device/)).toBeHidden();
  } finally {
    await otherContext.close();
  }
});

test("large offline edits survive an interrupted transfer and reach a fresh device", async ({ page, browser, baseURL }) => {
  const slug = newSlug();
  let offline = false;
  let interrupted = false;
  let largest = 0;
  let disconnect!: () => Promise<void[]>;
  await page.routeWebSocket(`**/parties/pad-room/${slug}`, (client) => {
    if (offline) return client.close({ code: 1000 });
    const room = client.connectToServer();
    const close = () => Promise.all([client.close({ code: 1000 }), room.close({ code: 1000 })]);
    disconnect = close;
    let cut = false;
    client.onMessage((message) => {
      if (cut) return;
      room.send(message);
      if (typeof message === "string") return;
      largest = Math.max(largest, message.length);
      if (!interrupted && message[0] === MESSAGE_SYNC_PART) {
        interrupted = cut = true;
        void close();
      }
    });
  });
  await page.goto(`/${slug}`);
  const status = page.locator("#status");
  await expect(status).toHaveAttribute("data-s", "saved");
  offline = true;
  await page.context().setOffline(true);
  await disconnect();
  await expect(status).toHaveAttribute("data-s", "offline");
  const pad = page.getByRole("textbox", { name: "Pad text" });
  await pad.focus();
  let expected = "";
  for (let i = 0; i < 5; i++) {
    const chunk = (`${i}` + "x".repeat(62) + "\n").repeat(1024);
    await pad.evaluate((editor, value) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", value);
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, chunk);
    expected += chunk;
  }
  offline = false;
  await page.context().setOffline(false);
  await expect.poll(() => interrupted).toBe(true);
  await expect(status).toHaveAttribute("data-s", "saved", { timeout: 15_000 });
  expect(largest).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
  const fresh = await browser.newContext({ baseURL });
  try {
    const other = await fresh.newPage();
    await other.goto(`/${slug}`);
    await expect(other.locator("#status")).toHaveAttribute("data-s", "saved");
    // Download reads all of Y.Text, including lines outside CodeMirror's viewport.
    await other.locator("#moreBtn").click();
    const download = other.waitForEvent("download");
    await other.locator('[data-act="txt"]').click();
    const received = await text(await (await download).createReadStream());
    expect(received.length).toBe(expected.length);
    expect(received).toBe(expected);
  } finally {
    await fresh.close();
  }
});

test("sibling tabs wait for the same durable revision and respect the full warning", async ({ page, context }) => {
  const slug = newSlug();
  const sibling = await context.newPage();
  const confirmations: (() => void)[] = [];
  const notify: ((message: string) => void)[] = [];
  await context.routeWebSocket(`**/parties/pad-room/${slug}`, (client) => {
    const room = client.connectToServer();
    notify.push((message) => client.send(CUSTOM_PREFIX + message));
    room.onMessage((message) => {
      if (typeof message === "string" && message.startsWith(CUSTOM_PREFIX + PAD_SAVED_STATE_PREFIX)) {
        confirmations.push(() => client.send(message));
      } else client.send(message);
    });
  });
  const tabs = [page, sibling];
  const check = async (state: string) => {
    for (const tab of tabs) await expect(tab.locator("#status")).toHaveAttribute("data-s", state);
  };
  await Promise.all(tabs.map((tab) => tab.goto(`/${slug}`)));
  await check("saved");
  const pad = page.getByRole("textbox", { name: "Pad text" });
  await pad.pressSequentially("A");
  await expect.poll(() => padText(sibling.getByRole("textbox", { name: "Pad text" }))).toBe("A");
  await check("saving");
  await expect.poll(() => confirmations.length).toBe(2);
  await pad.pressSequentially("B");
  await expect.poll(() => confirmations.length).toBe(4);
  confirmations.splice(0, 2).forEach((send) => send());
  await check("saving");
  notify.forEach((send) => send(MSG_PAD_FULL));
  await check("error");
  notify.forEach((send) => send(MSG_PAD_OK));
  await check("saving");
  confirmations.forEach((send) => send());
  await check("saved");
});

test("the editor waits for the room to confirm the latest edit", async ({ page }) => {
  const slug = newSlug();
  const confirmations: (() => void)[] = [];
  let reconnect: (() => Promise<void[]>) | undefined;
  let holdConfirmations = true;
  await page.clock.install();
  await page.routeWebSocket(`**/parties/pad-room/${slug}`, (browserSocket) => {
    const room = browserSocket.connectToServer();
    reconnect = () => Promise.all([browserSocket.close({ code: 1000 }), room.close({ code: 1000 })]);
    room.onMessage((message) => {
      if (
        holdConfirmations &&
        typeof message === "string" &&
        message.startsWith(CUSTOM_PREFIX + PAD_SAVED_STATE_PREFIX)
      ) {
        confirmations.push(() => browserSocket.send(message));
        return;
      }
      browserSocket.send(message);
    });
  });

  await page.goto(`/${slug}`);
  const status = page.locator("#status");
  const pad = page.getByRole("textbox", { name: "Pad text" });
  await expect(status).toHaveAttribute("data-s", "saved");
  await pad.pressSequentially("A");
  await expect.poll(() => confirmations.length).toBe(1);
  await page.clock.fastForward(7_000);
  await expect(status).toHaveAttribute("data-s", "saving");

  await pad.press("Backspace");
  await expect.poll(() => padText(pad)).toBe("");
  await expect.poll(() => confirmations.length).toBe(2);
  confirmations.shift()!();
  await page.clock.fastForward(500);
  await expect(status).toHaveAttribute("data-s", "saving");
  confirmations.shift()!();
  await expect(status).toHaveAttribute("data-s", "saved");

  await pad.pressSequentially("B");
  await expect.poll(() => confirmations.length).toBe(1);
  await expect(status).toHaveAttribute("data-s", "saving");
  holdConfirmations = false;
  if (!reconnect) throw new Error("The editor did not connect to the room.");
  await reconnect();
  await expect(status).toHaveAttribute("data-s", "saved");
  await expect.poll(() => padText(pad)).toBe("B");
});

test("a slower moderation detail response cannot replace a newer one", async ({ page }) => {
  const slug = newSlug();
  const pad = { slug, size: 40, created: 1, last_edit: 1, edits: 1, status: "live", reports: 0 };
  const oldDetail = Promise.withResolvers<void>();
  let requests = 0;
  await page.route("**/api/admin/pads?*", (route) => route.fulfill({ json: { pads: [pad] } }));
  await page.route(`**/api/admin/pads/${slug}`, async (route) => {
    const older = ++requests === 1;
    if (older) await oldDetail.promise;
    const excerpt = older ? "Older excerpt" : "Newer excerpt";
    await route.fulfill({
      headers: { "x-fixture-detail": older ? "older" : "newer" },
      json: { pad, reports: [], excerpt: { excerpt, length: excerpt.length, size: pad.size } },
    });
  });

  try {
    await page.goto("/admin");
    await page.getByRole("button", { name: slug, exact: true }).click();
    await expect.poll(() => requests).toBe(1);
    await page.getByRole("button", { name: "Refresh" }).click();
    const detail = page.getByRole("region", { name: "Pad details" });
    await expect(detail.getByText("Newer excerpt")).toBeVisible();

    const oldResponse = page.waitForResponse((response) => response.headers()["x-fixture-detail"] === "older");
    oldDetail.resolve();
    await (await oldResponse).finished();
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await expect(detail.getByText("Newer excerpt")).toBeVisible();
  } finally {
    oldDetail.resolve();
  }
});

test("a public report reaches moderation and blocking removes the pad", async ({ page }) => {
  const slug = newSlug();
  await page.goto(`/${slug}`);
  await page.getByRole("textbox", { name: "Pad text" }).pressSequentially("Smoke test pad");
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

  await page.goto(`/report?pad=${slug}`);
  await expect(page.getByRole("textbox", { name: "Pad address" })).toHaveValue(slug);
  await page.getByRole("combobox", { name: "Reason" }).selectOption("spam");
  await page.getByRole("button", { name: "Send report" }).click();
  await expect(page.getByRole("heading", { name: "Report received" })).toBeVisible();

  await page.goto("/admin");
  await page.getByRole("button", { name: /^Reported/ }).click();
  await page.getByRole("table").getByRole("button", { name: slug, exact: true }).click();
  const detail = page.getByRole("region", { name: "Pad details" });
  await expect(detail.getByRole("heading", { name: "Reports", exact: true })).toBeVisible();
  await expect(detail.getByText("Smoke test pad", { exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "Block", exact: true }).click();
  await detail.getByRole("button", { name: "Block pad", exact: true }).click();
  await expect(page.getByText("Pad blocked.", { exact: true })).toBeVisible();
  const logEntry = page.getByRole("region", { name: "Action log" })
    .getByRole("listitem").filter({ has: page.getByRole("button", { name: slug, exact: true }) });
  await expect(logEntry).toHaveCount(1);
  await expect(logEntry).toContainText("block");
  await expect(logEntry).toContainText("spam");

  await page.goto(`/${slug}`);
  const notice = page.getByRole("heading", { name: "This pad was removed" });
  await expect(notice).toBeFocused();
  await expect(notice).toHaveAccessibleDescription(/content policy \(spam\)/);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Back to start" })).toBeFocused();
});

test("a narrow editor keeps the pad address and save status readable", async ({ page, browser, baseURL }) => {
  const slug = `${newSlug()}-release-notes`;
  const peerContext = await browser.newContext({ baseURL });
  try {
    const peer = await peerContext.newPage();
    await peer.goto(`/${slug}`);
    await page.addInitScript(() => localStorage.setItem("padline:lang", "de"));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(`/${slug}`);
    const status = page.locator("#statusText");
    const address = page.locator("#slugBtn b");
    await expect(page.locator("#avatars .av")).toHaveCount(2);
    await expect(status).toHaveText("Gespeichert");
    await page.evaluate(() => document.fonts.ready.then(() => undefined));

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 640 });
      await expect(status).toBeInViewport({ ratio: 1 });
      expect((await status.boundingBox())?.width).toBeGreaterThan(40);
      expect((await address.boundingBox())?.width).toBeGreaterThan(80);
    }
  } finally {
    await peerContext.close();
  }
});

test("the landing address has a useful name and report errors follow their fields", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Pad address", exact: true })).toBeVisible();

  await page.goto("/report");
  const address = page.getByRole("textbox", { name: "Pad address" });
  const contact = page.getByRole("textbox", { name: "Your email (optional)" });
  const send = page.getByRole("button", { name: "Send report" });
  await send.click();
  await expect(address).toBeFocused();
  await expect(address).toHaveAttribute("aria-invalid", "true");
  await expect(address).toHaveAccessibleDescription("Enter a valid pad address.");

  await address.fill(newSlug());
  await contact.fill("invalid-email");
  await send.click();
  await expect(address).not.toHaveAttribute("aria-invalid", "true");
  await expect(contact).toBeFocused();
  await expect(contact).toHaveAttribute("aria-invalid", "true");
  await expect(contact).toHaveAccessibleDescription("Enter a valid email address.");
  await contact.clear();
  await expect(contact).not.toHaveAttribute("aria-invalid", "true");
  await send.click();
  await expect(page.getByRole("heading", { name: "Report received" })).toBeVisible();
});

test("a report completion leaves the landing page in place after leaving the form", async ({ page }) => {
  const pending = Promise.withResolvers<void>();
  const requestStarted = Promise.withResolvers<void>();
  await page.route("**/api/report", async (route) => {
    requestStarted.resolve();
    await pending.promise;
    await route.fulfill({ json: { ok: true } });
  });
  try {
    await page.goto(`/report?pad=${newSlug()}`);
    await page.getByRole("button", { name: "Send report" }).click();
    await requestStarted.promise;
    await page.getByRole("button", { name: "Back to start" }).click();
    const heading = page.getByRole("heading", { name: "Open an address. Start typing." });
    await expect(heading).toBeVisible();
    const response = page.waitForResponse("**/api/report");
    pending.resolve();
    await (await response).finished();
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await expect(heading).toBeVisible();
  } finally {
    pending.resolve();
  }
});

test("share and menu controls remain reachable in short windows", async ({ page }) => {
  await page.goto(`/${newSlug()}`);
  const share = page.getByRole("button", { name: "Share" });
  const more = page.getByRole("button", { name: "More" });
  const dialog = page.getByRole("dialog", { name: "Share this pad" });
  const address = dialog.getByRole("textbox", { name: "Pad address" });
  const close = dialog.getByRole("button", { name: "Done" });
  const language = page.getByRole("combobox", { name: "Language" });

  for (const viewport of [{ width: 568, height: 250 }, { width: 740, height: 300 }]) {
    await page.setViewportSize(viewport);
    await share.click();
    await expect(dialog).toHaveAccessibleDescription("Anyone with the address can read and edit.");
    await expect(address).toBeFocused();
    await expect(close).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Shift+Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.getByRole("button", { name: "Copy link" })).toBeFocused();
    const code = dialog.getByRole("img", { name: /^QR code for/ });
    await code.scrollIntoViewIfNeeded();
    await expect(code).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(share).toBeFocused();

    await more.click();
    for (let i = 0; i < 6; i++) await page.keyboard.press("Tab");
    await expect(language).toBeFocused();
    await expect(language).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
  }
});

test("printing a long pad includes every line and leaves out the editor controls", async ({ page }) => {
  const slug = newSlug();
  await page.goto(`/${slug}`);
  const pad = page.getByRole("textbox", { name: "Pad text" });
  const lines = Array.from({ length: 300 }, (_, i) => `Line ${i + 1}`);
  await pad.click();
  await page.keyboard.insertText(`# Printed\n\n${lines.join("\n")}`);
  await expect(page.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();

  const sheet = page.locator(".print-sheet");
  const print = async () => {
    await page.emulateMedia({ media: "print" });
    await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
  };
  const endPrint = async () => {
    await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
    await page.emulateMedia({ media: "screen" });
  };

  // Editing mode prints the raw text, every line, not only CodeMirror's viewport.
  await print();
  await expect(sheet).toBeVisible();
  await expect(page.locator("#bar")).toBeHidden();
  await expect(page.locator("#panes")).toBeHidden();
  await expect(sheet.locator(".print-head")).toHaveText(new RegExp(`/${slug}$`));
  const raw = await sheet.locator(".print-text").textContent();
  expect(raw?.startsWith("# Printed\n\nLine 1\n")).toBe(true);
  expect(raw?.endsWith("Line 300")).toBe(true);
  await endPrint();
  await expect(sheet).toBeEmpty();

  // Preview mode prints the rendered Markdown, also in full.
  await page.getByRole("button", { name: "Preview" }).click();
  await print();
  await expect(sheet.locator(".md h1")).toHaveText("Printed");
  await expect(sheet.locator(".md")).toContainText("Line 300");
  await expect(sheet.locator(".print-text")).toHaveCount(0);
  await endPrint();
});

test("Enter continues a Markdown list and Backspace ends it", async ({ page }) => {
  await page.goto(`/${newSlug()}`);
  const pad = page.getByRole("textbox", { name: "Pad text" });
  await pad.click();
  await page.keyboard.type("- one");
  await page.keyboard.press("Enter");
  await page.keyboard.type("two");
  await page.keyboard.press("Enter");
  await page.keyboard.type("[ ] task");
  await expect.poll(() => padText(pad)).toBe("- one- two- [ ] task");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("after");
  // Backspace on an empty continued item removes its marker, keeping the indent.
  await expect.poll(() => pad.evaluate((editor) =>
    Array.from(editor.querySelectorAll(".cm-line"), (line) => line.textContent).join("\n"),
  )).toMatch(/^- one\n- two\n- \[ \] task\n\s*after$/);
});

test("pasting a URL over selected text makes a Markdown link", async ({ page }) => {
  await page.goto(`/${newSlug()}`);
  const pad = page.getByRole("textbox", { name: "Pad text" });
  await pad.click();
  await page.keyboard.type("see docs");
  await page.keyboard.down("Shift");
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.up("Shift");
  await pad.evaluate((editor) => {
    const data = new DataTransfer();
    data.setData("text/plain", "https://example.com/docs");
    editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => padText(pad)).toBe("see [docs](https://example.com/docs)");
});
