import nodemailer from "nodemailer";

const transporter = nodemailer.createTransport({
  host: "smtp.zoho.eu",
  port: 465,
  secure: true,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

function assertSmtpConfigured() {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    throw new Error("SMTP credentials missing");
  }
}

function getClientBaseUrl() {
  return String(process.env.CLIENT_APP_URL || "").trim().replace(/\/$/, "") || "http://localhost:5173";
}

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function sendTemplateEmail({ to, subject, html, attachments }) {
  assertSmtpConfigured();
  await transporter.sendMail({
    from: process.env.SMTP_USER,
    to,
    subject,
    html,
    ...(attachments ? { attachments } : {}),
  });
}

export async function sendOtpEmail(email, code) {
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 420px; margin: 0 auto; color: #0b1f6b; border: 1px solid #e6e6e6; border-radius: 8px; padding: 16px;">
      <h2 style="margin: 0 0 8px; font-weight: 700; font-size: 20px;">Your ZenDoc verification code</h2>
      <p style="margin: 0 0 12px; color: #555;">Enter the code below to verify your email address.</p>
      <div style="font-size: 32px; letter-spacing: 6px; font-weight: 700; background: #f5f7fb; padding: 16px; text-align: center; border-radius: 10px; border: 1px solid #d8deec;">${code}</div>
      <p style="margin: 14px 0 0; color: #777;">This code expires in 10 minutes.</p>
    </div>
  `;
  await sendTemplateEmail({
    to: email,
    subject: "Your ZenDoc verification code",
    html,
  });
}

export async function sendPasswordResetEmail(email, resetLink) {
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 420px; margin: 0 auto; color: #0b1f6b; border: 1px solid #e6e6e6; border-radius: 8px; padding: 16px;">
      <h2 style="margin: 0 0 8px; font-weight: 700; font-size: 20px;">Reset your ZenDoc password</h2>
      <p style="margin: 0 0 12px; color: #555;">Use the button below to set a new password.</p>
      <a href="${resetLink}" style="display: inline-block; background: #0b1f6b; color: #fff; text-decoration: none; font-weight: 700; padding: 12px 18px; border-radius: 8px;">Reset Password</a>
      <p style="margin: 14px 0 0; color: #777;">This link expires in 30 minutes.</p>
      <p style="margin: 8px 0 0; color: #777; word-break: break-all;">${resetLink}</p>
    </div>
  `;
  await sendTemplateEmail({
    to: email,
    subject: "Reset your ZenDoc password",
    html,
  });
}

export async function sendAuditChainAlertEmail({ email, problems = [], checked = 0 }) {
  if (!email) return;
  const rows = problems
    .slice(0, 10)
    .map((p) => `<tr><td style="padding:4px 8px 4px 0;">${escapeHtml(p.type)}</td><td style="padding:4px 0;">sequence ${escapeHtml(String(p.sequence ?? p.foundSequence ?? ""))}</td></tr>`)
    .join("");
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; color: #0b1f6b; border: 1px solid #f0c2c2; border-radius: 8px; padding: 16px;">
      <h2 style="margin: 0 0 8px; font-weight: 700; font-size: 20px; color: #b4232a;">Audit log integrity check failed</h2>
      <p style="margin: 0 0 12px; color: #555;">${problems.length} problem(s) found across ${checked} chained entries. The audit log may have been altered.</p>
      <table style="border-collapse: collapse; font-size: 14px; color: #333;">${rows}</table>
      <p style="margin: 14px 0 0; color: #777;">Investigate who has database access and review recent administrative activity.</p>
    </div>
  `;
  await sendTemplateEmail({ to: email, subject: "ZenDoc: audit log integrity check FAILED", html });
}

export async function sendBreakGlassAlertEmail({ email, actorEmail, targetEmail, reason, expiresAt }) {
  if (!email) return;
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; color: #0b1f6b; border: 1px solid #f0c2c2; border-radius: 8px; padding: 16px;">
      <h2 style="margin: 0 0 8px; font-weight: 700; font-size: 20px; color: #b4232a;">Emergency records access was opened</h2>
      <p style="margin: 0 0 12px; color: #555;">An administrator opened emergency access to another user's clinical records.</p>
      <table style="width: 100%; border-collapse: collapse; font-size: 14px; color: #333;">
        <tr><td style="padding: 6px 0; color: #777;">Administrator</td><td style="padding: 6px 0;">${escapeHtml(actorEmail)}</td></tr>
        <tr><td style="padding: 6px 0; color: #777;">Records of</td><td style="padding: 6px 0;">${escapeHtml(targetEmail)}</td></tr>
        <tr><td style="padding: 6px 0; color: #777;">Expires</td><td style="padding: 6px 0;">${escapeHtml(new Date(expiresAt).toUTCString())}</td></tr>
      </table>
      <p style="margin: 14px 0 4px; color: #777;">Stated reason</p>
      <div style="background: #f7f8fb; border: 1px solid #e2e6f0; border-radius: 8px; padding: 12px; color: #333;">${escapeHtml(reason)}</div>
      <p style="margin: 14px 0 0; color: #777;">If this was not expected, revoke the grant from the admin dashboard and investigate.</p>
    </div>
  `;
  await sendTemplateEmail({ to: email, subject: "ZenDoc: emergency records access opened", html });
}

export async function sendBaaEmail({ email, pdfBuffer, signatoryName }) {
  if (!email || !pdfBuffer) return;
  const safeName = escapeHtml(signatoryName || "there");
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 460px; margin: 0 auto; color: #0b1f6b; border: 1px solid #e6e6e6; border-radius: 8px; padding: 16px;">
      <h2 style="margin: 0 0 8px; font-weight: 700; font-size: 20px;">Your signed Business Associate Agreement</h2>
      <p style="margin: 0 0 12px; color: #555;">Hi ${safeName}, thank you for signing the ZenDoc Business Associate Agreement (BAA).</p>
      <p style="margin: 0 0 12px; color: #555;">A copy of your fully executed agreement is attached to this email as a PDF for your records.</p>
      <p style="margin: 14px 0 0; color: #777;">Please retain this document. If you did not sign this agreement, contact us immediately.</p>
    </div>
  `;
  await sendTemplateEmail({
    to: email,
    subject: "Your signed ZenDoc Business Associate Agreement",
    html,
    attachments: [
      {
        filename: "Zendoc-BAA-signed.pdf",
        content: pdfBuffer,
        contentType: "application/pdf",
      },
    ],
  });
}

export async function sendTeamInviteEmail({ email, inviterName, joinLink }) {
  if (!email || !joinLink) return;
  const safeInviter = escapeHtml(inviterName || "A ZenDoc user");
  const safeLink = escapeHtml(joinLink);
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 460px; margin: 0 auto; color: #0b1f6b; border: 1px solid #e6e6e6; border-radius: 8px; padding: 16px;">
      <h2 style="margin: 0 0 8px; font-weight: 700; font-size: 20px;">You're invited to a ZenDoc team plan</h2>
      <p style="margin: 0 0 12px; color: #555;">${safeInviter} has invited you to join their ZenDoc team plan. Accept to unlock premium features under their subscription.</p>
      <a href="${safeLink}" style="display: inline-block; background: #0b1f6b; color: #fff; text-decoration: none; font-weight: 700; padding: 12px 18px; border-radius: 8px;">Accept invitation</a>
      <p style="margin: 14px 0 0; color: #777;">If you don't have a ZenDoc account yet, you'll be able to create one first.</p>
      <p style="margin: 8px 0 0; color: #777; word-break: break-all;">${safeLink}</p>
    </div>
  `;
  await sendTemplateEmail({
    to: email,
    subject: `${inviterName || "Someone"} invited you to a ZenDoc team plan`,
    html,
  });
}

export async function sendWaitingRoomAlertEmail({ email, requesterName = "A user", roomId }) {
  if (!email) return;
  const roomLink = `${getClientBaseUrl()}/room/${roomId}`;
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 460px; margin: 0 auto; color: #0b1f6b; border: 1px solid #e6e6e6; border-radius: 8px; padding: 16px;">
      <h2 style="margin: 0 0 8px; font-weight: 700; font-size: 20px;">Patient waiting in your room</h2>
      <p style="margin: 0 0 12px; color: #555;">${requesterName} has requested to join your waiting room.</p>
      <a href="${roomLink}" style="display: inline-block; background: #0b1f6b; color: #fff; text-decoration: none; font-weight: 700; padding: 12px 18px; border-radius: 8px;">Open Room</a>
      <p style="margin: 14px 0 0; color: #777;">Room ID: ${roomId}</p>
    </div>
  `;
  await sendTemplateEmail({
    to: email,
    subject: "Someone is waiting in your ZenDoc room",
    html,
  });
}

export async function sendPatientMeetingInviteEmail({
  email,
  patientName,
  providerName,
  meetingTitle,
  scheduledFor,
  roomId,
  joinLink,
}) {
  if (!email) return;
  const safePatientName = escapeHtml(patientName || "there");
  const safeProviderName = escapeHtml(providerName || "Your healthcare provider");
  const safeMeetingTitle = escapeHtml(meetingTitle || "ZenDoc consultation");
  const safeRoomId = escapeHtml(roomId);
  const safeJoinLink = escapeHtml(joinLink);
  const scheduledDate = scheduledFor ? new Date(scheduledFor) : null;
  const scheduleText =
    scheduledDate && !Number.isNaN(scheduledDate.getTime())
      ? `<p style="margin: 0 0 12px; color: #555;"><strong>Scheduled:</strong> ${escapeHtml(scheduledDate.toLocaleString("en-US", { dateStyle: "full", timeStyle: "short", timeZone: "UTC" }))} UTC</p>`
      : "";
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 460px; margin: 0 auto; color: #0b1f6b; border: 1px solid #e6e6e6; border-radius: 8px; padding: 16px;">
      <h2 style="margin: 0 0 8px; font-weight: 700; font-size: 20px;">You are invited to a ZenDoc meeting</h2>
      <p style="margin: 0 0 12px; color: #555;">Hi ${safePatientName}, ${safeProviderName} invited you to join ${safeMeetingTitle}.</p>
      ${scheduleText}
      <a href="${safeJoinLink}" style="display: inline-block; background: #0b1f6b; color: #fff; text-decoration: none; font-weight: 700; padding: 12px 18px; border-radius: 8px;">Join Meeting</a>
      <p style="margin: 14px 0 0; color: #777;">Room ID: ${safeRoomId}</p>
      <p style="margin: 8px 0 0; color: #777; word-break: break-all;">${safeJoinLink}</p>
    </div>
  `;
  await sendTemplateEmail({
    to: email,
    subject: `Invitation: ${meetingTitle || "ZenDoc consultation"}`,
    html,
  });
}

export async function sendSessionEndedEmail({ email, roomId }) {
  if (!email) return;
  const notesLink = `${getClientBaseUrl()}/meeting-notes`;
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 460px; margin: 0 auto; color: #0b1f6b; border: 1px solid #e6e6e6; border-radius: 8px; padding: 16px;">
      <h2 style="margin: 0 0 8px; font-weight: 700; font-size: 20px;">Session ended</h2>
      <p style="margin: 0 0 12px; color: #555;">Your consultation session has ended successfully.</p>
      <p style="margin: 0 0 12px; color: #555;">Room ID: ${roomId}</p>
      <a href="${notesLink}" style="display: inline-block; background: #0b1f6b; color: #fff; text-decoration: none; font-weight: 700; padding: 12px 18px; border-radius: 8px;">Open Dashboard</a>
    </div>
  `;
  await sendTemplateEmail({
    to: email,
    subject: "ZenDoc session ended",
    html,
  });
}

export async function sendSoapReadyEmail({ email, roomId }) {
  if (!email) return;
  const notesLink = `${getClientBaseUrl()}/meeting-notes`;
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 460px; margin: 0 auto; color: #0b1f6b; border: 1px solid #e6e6e6; border-radius: 8px; padding: 16px;">
      <h2 style="margin: 0 0 8px; font-weight: 700; font-size: 20px;">SOAP note is ready</h2>
      <p style="margin: 0 0 12px; color: #555;">Your automated SOAP note is now available for review.</p>
      <p style="margin: 0 0 12px; color: #555;">Room ID: ${roomId}</p>
      <a href="${notesLink}" style="display: inline-block; background: #0b1f6b; color: #fff; text-decoration: none; font-weight: 700; padding: 12px 18px; border-radius: 8px;">Review SOAP Note</a>
    </div>
  `;
  await sendTemplateEmail({
    to: email,
    subject: "Your ZenDoc SOAP note is ready",
    html,
  });
}

export async function sendWelcomeEmail({ email, firstName }) {
  if (!email) return;
  const name = String(firstName || "").trim();
  const html = `
    <p>Hi ${escapeHtml(name) || "there"},</p>
    <p><strong>Welcome to ZenDoc!</strong></p>
    <p>We're glad to have you with us. ZenDoc makes healthcare consultations simpler with secure video calls, AI-powered clinical notes, and seamless patient communication.</p>
    <p>Your account is ready, and you can start exploring everything ZenDoc has to offer.</p>
    <p>Thank you for choosing ZenDoc. We're looking forward to being part of your journey.</p>
    <p>Best regards,<br/>ZenDoc Team</p>
  `;
  await sendTemplateEmail({ to: email, subject: "Welcome to ZenDoc", html });
}

export async function sendEnterpriseEnquiryEmail(fields = {}) {
  const to = String(process.env.SALES_EMAIL || "info@myzendoc.com").trim();
  const rows = Object.entries(fields)
    .filter(([, value]) => String(value || "").trim())
    .map(([key, value]) => `<tr><td><strong>${escapeHtml(key)}</strong></td><td>${escapeHtml(String(value))}</td></tr>`)
    .join("");
  await sendTemplateEmail({
    to,
    subject: `ZenDoc Enterprise enquiry — ${escapeHtml(String(fields.organisation || "Unknown organisation"))}`,
    html: `<p>A new Enterprise enquiry was submitted.</p><table>${rows}</table>`,
  });
}
