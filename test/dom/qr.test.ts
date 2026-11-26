import { describe, expect, it } from "vitest";
import { renderQr } from "../../src/qr";

describe("renderQr", () => {
  it("renders a self-contained accessible SVG QR code and replaces prior content", () => {
    const host = document.createElement("div");
    host.textContent = "placeholder";

    renderQr(host, "https://padline.page/mellow-otter-42", "QR code for pad");

    expect(host.children).toHaveLength(1);
    const svg = host.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("role")).toBe("img");
    expect(svg?.getAttribute("aria-label")).toBe("QR code for pad");
    expect(svg?.getAttribute("shape-rendering")).toBe("crispEdges");

    const rect = svg?.querySelector("rect");
    expect(rect?.getAttribute("fill")).toBe("#fff");

    const path = svg?.querySelector("path");
    expect(path?.getAttribute("fill")).toBe("#0b0d12");
    expect((path?.getAttribute("d") ?? "").length).toBeGreaterThan(50);
  });
});
