import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReviewFields } from "./generate-invoice-modal";
import { DEFAULT_REVIEW } from "./generate-invoice-review";

describe("ReviewFields Include receipts checkbox", () => {
  it("renders Include receipts checked by default with client-visibility note when expenses are included", () => {
    const html = renderToStaticMarkup(
      <ReviewFields
        state={DEFAULT_REVIEW}
        onChange={() => {}}
        projects={[]}
        currency="USD"
        idPrefix="unbilled"
      />,
    );
    expect(html).toContain("Include receipts");
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""[^>]*\/>Include receipts/);
    expect(html).toContain(
      "Receipts are added to the invoice attachments so clients can download them.",
    );
    expect(html).toContain("remove it from the invoice&#x27;s attachments separately.");
  });

  it("renders Include receipts unchecked when turned off", () => {
    const html = renderToStaticMarkup(
      <ReviewFields
        state={{ ...DEFAULT_REVIEW, includeReceipts: false }}
        onChange={() => {}}
        projects={[]}
        currency="USD"
        idPrefix="unbilled"
      />,
    );
    expect(html).toContain("Include receipts");
    expect(html).not.toMatch(/<input[^>]*type="checkbox"[^>]*checked=""[^>]*\/>Include receipts/);
  });

  it("hides Include receipts and its note when No expenses is selected", () => {
    const html = renderToStaticMarkup(
      <ReviewFields
        state={{ ...DEFAULT_REVIEW, expenses: "none" }}
        onChange={() => {}}
        projects={[]}
        currency="USD"
        idPrefix="unbilled"
      />,
    );
    expect(html).not.toContain("Include receipts");
    expect(html).not.toContain("clients can download them");
  });
});
