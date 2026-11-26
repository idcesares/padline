import { describe, expect, it } from "vitest";
import { renderPreview } from "../../src/preview";

function render(md: string): HTMLDivElement {
  const host = document.createElement("div");
  renderPreview(host, md);
  return host;
}

describe("renderPreview", () => {
  it("renders headings, emphasis, code, blockquotes, lists and tasks", () => {
    const root = render(
      [
        "# Heading One",
        "## Heading Two",
        "",
        "Some *italic*, **bold**, ~~strike~~ and `inline()`.",
        "",
        "> Quoted text",
        "",
        "3. Third",
        "4. Fourth",
        "",
        "- [ ] Open task",
        "- [x] Done task",
        "",
        "```ts",
        "const x = 1 < 2;",
        "```",
      ].join("\n"),
    );

    expect(root.querySelector("h1")?.textContent).toBe("Heading One");
    expect(root.querySelector("h2")?.textContent).toBe("Heading Two");
    expect(root.querySelector("em")?.textContent).toBe("italic");
    expect(root.querySelector("strong")?.textContent).toBe("bold");
    expect(root.querySelector("del")?.textContent).toBe("strike");
    expect(root.querySelector("p code")?.textContent).toBe("inline()");
    expect(root.querySelector("blockquote p")?.textContent).toBe("Quoted text");
    expect(root.querySelector<HTMLOListElement>("ol")?.start).toBe(3);

    const tasks = root.querySelectorAll("li.task");
    expect(tasks).toHaveLength(2);
    expect(tasks[0].classList.contains("done")).toBe(false);
    expect(tasks[1].classList.contains("done")).toBe(true);

    expect(root.querySelector("pre code")?.textContent).toBe("const x = 1 < 2;");
  });

  it("renders tables including empty cells and pads short rows", () => {
    const root = render(
      [
        "| A | B | C |",
        "| --- | --- | --- |",
        "| 1 |  | 3 |",
        "| only-first |",
      ].join("\n"),
    );
    const headers = [...root.querySelectorAll("thead th")].map((th) => th.textContent);
    expect(headers).toEqual(["A", "B", "C"]);
    const rows = [...root.querySelectorAll("tbody tr")].map((tr) =>
      [...tr.querySelectorAll("td")].map((td) => td.textContent),
    );
    expect(rows).toEqual([
      ["1", "", "3"],
      ["only-first", "", ""],
    ]);
  });

  it("hardens safe links and neutralizes unsafe protocols, HTML and images", () => {
    const root = render(
      [
        "[safe](https://example.com/path) and www.example.org and user@example.com",
        "",
        "[js](javascript:alert(1)) [data](data:text/html,<script>alert(1)</script>)",
        "",
        "![tracker alt](https://evil.example/pixel.png)",
        "",
        "<script>alert('xss')</script>",
        "",
        "<img src=x onerror=alert(1)>",
      ].join("\n"),
    );

    // No executable elements or images ever enter the DOM (ADR-0001).
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("[onerror]")).toBeNull();

    // Every rendered anchor uses a safe scheme and hardened rel/target.
    const links = [...root.querySelectorAll("a")];
    expect(links.map((a) => a.href)).toEqual([
      "https://example.com/path",
      "https://www.example.org/",
      "mailto:user@example.com",
    ]);
    for (const a of links) {
      expect(a.target).toBe("_blank");
      expect(a.rel).toBe("noopener noreferrer nofollow ugc");
    }

    // Raw HTML and image alt text survive as harmless text nodes.
    expect(root.textContent).toContain("tracker alt");
    expect(root.textContent).toContain("<script>alert('xss')</script>");
    expect(root.textContent).toContain("js");
    expect(root.textContent).toContain("data");
  });

  it("shows a quiet empty hint when the pad is blank", () => {
    const host = document.createElement("div");
    renderPreview(host, "   \n  ", "Nothing to preview yet.");
    const hint = host.querySelector("p.md-empty");
    expect(hint?.textContent).toBe("Nothing to preview yet.");
  });
});
