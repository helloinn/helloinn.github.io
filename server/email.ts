// Transactional email.
//
// Delivery is only attempted when a provider key is configured in the Netlify
// environment (RESEND_API_KEY + TAXIPIC_EMAIL_FROM). Without them this module
// returns { sent: false, reason: "not_configured" } so the API and the UI can
// tell the truth instead of pretending an email went out.

export type EmailResult = {
  sent: boolean;
  reason?: "not_configured" | "provider_error";
};

const PROVIDER_URL = "https://api.resend.com/emails";

export function emailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY && process.env.TAXIPIC_EMAIL_FROM);
}

export async function sendEmail(to: string, subject: string, text: string): Promise<EmailResult> {
  if (!emailConfigured()) return { sent: false, reason: "not_configured" };
  try {
    const response = await fetch(PROVIDER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: process.env.TAXIPIC_EMAIL_FROM,
        to: [to],
        subject,
        text,
      }),
    });
    if (!response.ok) {
      console.error("Confirmation email rejected by provider", response.status);
      return { sent: false, reason: "provider_error" };
    }
    return { sent: true };
  } catch (error) {
    console.error("Confirmation email failed", error);
    return { sent: false, reason: "provider_error" };
  }
}

const roleLabels: Record<string, string> = {
  CUSTOMER: "customer",
  TAXI_CAPTAIN: "taxi driver",
  DELIVERY_CAPTAIN: "delivery captain",
  MERCHANT: "service provider",
};

// Never include the password or any secret in this message.
export function signupConfirmation(name: string, role: string) {
  const label = roleLabels[role] ?? "user";
  return {
    subject: "Taxipic: confirm your signup",
    text: [
      `Hello ${name},`,
      "",
      `Your Taxipic account was created as a ${label}.`,
      "If this was not you, reply to this email and we will remove the account.",
      "",
      "Taxipic",
    ].join("\n"),
  };
}
