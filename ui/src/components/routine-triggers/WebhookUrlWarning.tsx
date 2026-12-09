import { InlineBanner } from "@/components/InlineBanner";
import { webhookUrlWarningReason } from "@/lib/webhook-url-warning";
import { BRAND_NAME, brandDocsUrl } from "@/lib/brand";

const warnings = {
  loopback: {
    title: "Other apps can’t reach this localhost URL",
    message: `This address points back to the machine sending the request. Services such as GitHub can’t use it to reach ${BRAND_NAME} on your computer.`,
  },
  private: {
    title: "This webhook URL appears to be private",
    message: "Only senders with access to this network can reach this address. Apps on the public internet, such as GitHub, usually can’t deliver webhooks here.",
  },
  tailscale: {
    title: "This Tailscale URL may not be public",
    message: "Tailscale Serve is private to your tailnet, even with HTTPS. Apps outside your tailnet need Tailscale Funnel or another public HTTPS address. If Funnel is already enabled for this URL, you can continue.",
  },
  https: {
    title: "Use HTTPS for webhooks from other apps",
    message: "This URL uses HTTP. Many apps require HTTPS, and HTTP does not encrypt webhook credentials or payloads.",
  },
  invalid: {
    title: "Check the webhook URL",
    message: "This is not a valid HTTP or HTTPS URL. Your sending app needs a complete address it can reach.",
  },
};

const HTTPS_GUIDE_URL = brandDocsUrl("reference/deploy/https/");

export function WebhookUrlWarning({ url }: { url: string }) {
  const reason = webhookUrlWarningReason(url);
  if (!reason) return null;
  const warning = warnings[reason];
  return <InlineBanner tone="warning" title={warning.title}>
    <div className="space-y-2">
      <p>{warning.message}</p>
      <p>You can continue for local or private-network use. For public senders, use a publicly reachable HTTPS URL.</p>
      {HTTPS_GUIDE_URL ? <a className="underline underline-offset-4" href={HTTPS_GUIDE_URL} target="_blank" rel="noopener noreferrer">Learn how to set up HTTPS and public access</a> : null}
    </div>
  </InlineBanner>;
}
