import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { ToastProvider } from "../toast";
import { resolvedIncludeAttachments, SendEmailModal } from "./SendEmailModal";

function renderModal(
  props: Partial<Parameters<typeof SendEmailModal>[0]> = {},
  emailTemplates?: Record<string, unknown>,
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (emailTemplates) qc.setQueryData(["email-templates"], emailTemplates);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <SendEmailModal
          open={true}
          onClose={() => {}}
          documentType="Invoice"
          documentNumber="0001"
          recipientEmail="jane@example.com"
          {...props}
        />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("SendEmailModal attachment controls", () => {
  it("shows an unnumbered Include attachments checkbox when pending receipts exist on a 0-attachment invoice", () => {
    const html = renderModal({ attachmentCount: 0, hasPendingAttachments: true });
    expect(html).toContain("Include attachments");
    expect(html).not.toContain("Include 0");
    expect(resolvedIncludeAttachments(0, true, false)).toBe(false);
    expect(resolvedIncludeAttachments(0, true, true)).toBe(true);
    expect(resolvedIncludeAttachments(undefined, true, false)).toBe(false);
    expect(resolvedIncludeAttachments(undefined, false, true)).toBeUndefined();
  });

  it("shows numbered attachments when saved attachments exist without pending ones, and hides when neither exist", () => {
    expect(renderModal({ attachmentCount: 2, hasPendingAttachments: false })).toContain(
      "Include 2 attachments",
    );
    expect(renderModal({ attachmentCount: 0, hasPendingAttachments: false })).not.toContain(
      "Include ",
    );
  });

  it("disables Send while attachments are still loading", () => {
    const html = renderModal({ attachmentCount: undefined, attachmentsLoading: true });
    expect(html).toContain("Loading attachments…");
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>/);
  });

  it("keeps an unnumbered Include attachments control visible when loading the attachment list fails", () => {
    const newInvHtml = renderModal({
      attachmentCount: undefined,
      attachmentsLoading: false,
      attachmentsError: true,
    });
    expect(newInvHtml).toContain("Include attachments");
    expect(newInvHtml).toContain("Couldn&#x27;t load the attachment count");
    expect(resolvedIncludeAttachments(undefined, false, false, true)).toBe(false);
    expect(resolvedIncludeAttachments(undefined, false, true, true)).toBe(true);

    const editInvHtml = renderModal({
      attachmentCount: 0,
      hasPendingAttachments: false,
      attachmentsLoading: false,
      attachmentsError: true,
    });
    expect(editInvHtml).toContain("Include attachments");
    expect(resolvedIncludeAttachments(0, false, false, true)).toBe(false);
  });

  it("leaves Estimate and Statement dialogs unchanged when optional attachment props are omitted", () => {
    const estimateHtml = renderModal({
      documentType: "Estimate",
      documentNumber: "E-001",
      attachmentCount: 1,
    });
    expect(estimateHtml).toContain("Include 1 attachment");
    expect(estimateHtml).toContain("Send Estimate");
    expect(estimateHtml).not.toContain("Loading attachments…");

    const statementHtml = renderModal({
      documentType: "Statement",
      documentNumber: "Acme Inc.",
    });
    expect(statementHtml).not.toContain("Include ");
    expect(statementHtml).toContain("Send Statement");
    expect(statementHtml).not.toMatch(/<button type="submit"[^>]*disabled=""[^>]*>/);
  });

  it("preserves PDF-disabled template defaults on the invoice list until the user explicitly toggles attachments", () => {
    const html = renderModal(
      {
        attachmentCount: 2,
        attachmentsFollowPdfDefault: true,
      },
      { attachPdf: false },
    );
    expect(html).toContain("Include 2 attachments");
    // Both Attach PDF and Include 2 attachments start unchecked when the template disables PDFs.
    expect(html).not.toContain('checked=""');

    // Until the user edits the attachment checkbox, includeAttachments stays undefined so the
    // server applies its existing `includeAttachments ?? attachPdf ?? true` default.
    expect(
      resolvedIncludeAttachments(2, false, false, false, {
        followPdfDefault: true,
        userEdited: false,
      }),
    ).toBeUndefined();
    expect(
      resolvedIncludeAttachments(2, false, true, false, {
        followPdfDefault: true,
        userEdited: false,
      }),
    ).toBeUndefined();

    // Once the user explicitly toggles the checkbox, their explicit boolean is forwarded.
    expect(
      resolvedIncludeAttachments(2, false, true, false, {
        followPdfDefault: true,
        userEdited: true,
      }),
    ).toBe(true);
    expect(
      resolvedIncludeAttachments(2, false, false, false, {
        followPdfDefault: true,
        userEdited: true,
      }),
    ).toBe(false);
  });
});
