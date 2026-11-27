import { randomUUID } from "node:crypto";
import { expect, test, type Locator } from "@playwright/test";

test.use({
  baseURL: async ({}, use) => {
    await use(process.env.PADLINE_BROWSER_URL);
  },
});

const newSlug = () => `smoke-${randomUUID()}`;

// The editor renders collaborators' names inside the textbox as cursor widgets.
const padText = (pad: Locator) => pad.evaluate((editor) => {
  const copy = editor.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(".cm-ySelectionCaret").forEach((cursor) => cursor.remove());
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
  } finally {
    await otherContext.close();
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
  await expect(page.getByRole("heading", { name: "This pad was removed" })).toBeVisible();
  await expect(page.getByText(/content policy \(spam\)/)).toBeVisible();
});
