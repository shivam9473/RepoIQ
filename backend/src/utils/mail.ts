function mailConfigured() {
  return Boolean(
    process.env.ADMIN_EMAIL &&
      (process.env.RESEND_API_KEY ||
        (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS))
  );
}

async function sendViaResend(input: {
  to: string;
  subject: string;
  text: string;
  html: string;
}) {
  const apiKey = process.env.RESEND_API_KEY!;
  const from =
    process.env.RESEND_FROM || "CodeAtlas AI <onboarding@resend.dev>";

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [input.to],
      subject: input.subject,
      text: input.text,
      html: input.html,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend HTTP ${res.status}: ${body.slice(0, 500)}`);
  }
}

async function sendViaSmtp(input: {
  to: string;
  subject: string;
  text: string;
  html: string;
}) {
  const nodemailer = await import("nodemailer");
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: false,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });

  await transporter.sendMail({
    from: `"CodeAtlas AI" <${process.env.SMTP_USER}>`,
    to: input.to,
    subject: input.subject,
    text: input.text,
    html: input.html,
  });
}

export async function sendAdminPreviewRequestEmail(input: {
  previewId: string;
  adminToken: string;
  username: string;
  repoFullName: string;
  repoId: string;
}) {
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!mailConfigured() || !adminEmail) {
    console.warn("Mail not configured — skipping admin preview email");
    return { sent: false as const };
  }

  // Prefer the live Render hostname; API_URL may be mis-set in env.
  const apiUrl = (
    process.env.API_URL ||
    "https://codeatlas-api-znit.onrender.com"
  ).replace(/\/$/, "");
  const approveUrl = `${apiUrl}/api/previews/admin/approve/${input.adminToken}`;
  const denyUrl = `${apiUrl}/api/previews/admin/deny/${input.adminToken}`;

  const subject = `Live preview request: ${input.repoFullName}`;
  const text = [
    `User ${input.username} requested a 5-minute live preview.`,
    "",
    `Repository: ${input.repoFullName}`,
    `Preview ID: ${input.previewId}`,
    "",
    `Approve: ${approveUrl}`,
    `Deny: ${denyUrl}`,
    "",
    "After approve, the preview stays live for 5 minutes, then auto-deletes.",
  ].join("\n");
  const html = `
      <p><strong>${input.username}</strong> requested a 5-minute live preview.</p>
      <p>Repository: <code>${input.repoFullName}</code></p>
      <p>
        <a href="${approveUrl}" style="background:#16a34a;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;margin-right:8px;">Approve</a>
        <a href="${denyUrl}" style="background:#dc2626;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;">Deny</a>
      </p>
      <p style="color:#64748b;font-size:12px;">After approve, preview auto-expires in 5 minutes.</p>
    `;

  try {
    if (process.env.RESEND_API_KEY) {
      await sendViaResend({ to: adminEmail, subject, text, html });
    } else {
      await sendViaSmtp({ to: adminEmail, subject, text, html });
    }
    return { sent: true as const };
  } catch (error) {
    console.error(
      "Admin preview email failed",
      error instanceof Error ? error.message : error
    );
    return { sent: false as const };
  }
}
