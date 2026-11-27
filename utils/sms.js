// Twilio over its REST API, so no SDK is added. Credentials come from the
// environment, never the repo. The message body carries no clinical detail.
import { logError } from "./logging.js";

const SEND_TIMEOUT_MS = 15000;

function credentials() {
  return {
    accountSid: String(process.env.TWILIO_ACCOUNT_SID || "").trim(),
    keySid: String(process.env.TWILIO_API_KEY_SID || "").trim(),
    secret: String(process.env.TWILIO_API_KEY_SECRET || process.env.TWILIO_AUTH_TOKEN || "").trim(),
    from: String(process.env.TWILIO_FROM_NUMBER || "").trim(),
  };
}

export function isSmsConfigured() {
  const { accountSid, keySid, secret, from } = credentials();
  // An API key (SK…) still needs the account SID for the REST path.
  return Boolean(accountSid && secret && from && (keySid || secret));
}

// E.164 is what Twilio requires: a leading + and 8 to 15 digits.
export function normalizePhoneNumber(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const digits = raw.replace(/[^\d+]/g, "");
  const normalized = digits.startsWith("+") ? `+${digits.slice(1).replace(/\D/g, "")}` : digits.replace(/\D/g, "");
  if (!normalized.startsWith("+")) return "";
  return /^\+\d{8,15}$/.test(normalized) ? normalized : "";
}

// The client's wording, used verbatim for every invite.
export function buildInviteMessage({ joinLink }) {
  return `Hello, you have received a ZenDoc invitation. Please click the link below to continue.\n\n${joinLink}\n\nThank you.`;
}

export async function sendSms({ to, body }) {
  const { accountSid, keySid, secret, from } = credentials();
  if (!isSmsConfigured()) throw new Error("SMS is not configured on this server");

  const number = normalizePhoneNumber(to);
  if (!number) throw new Error("Enter a valid phone number in international format");

  const username = keySid || accountSid;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${username}:${secret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ To: number, From: from, Body: body }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      logError("sms.send_failed", new Error(`Twilio returned ${response.status}: ${detail?.message || ""}`));
      throw new Error(
        response.status === 400
          ? detail?.message || "That number could not be reached"
          : "Could not send the text message"
      );
    }
    return { sid: (await response.json())?.sid || "" };
  } catch (err) {
    if (err?.name === "AbortError") throw new Error("Sending the text message timed out");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
