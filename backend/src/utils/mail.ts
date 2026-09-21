import nodemailer from "nodemailer";

function smtpConfigured() {
  return Boolean(
    process.env.SMTP_HOST &&
      process.env.SMTP_USER &&
      process.env.SMTP_PASS &&
      process.env.ADMIN_EMAIL
  );
}

export async function sendAdminPreviewRequestEmail(input: {
  previewId: string;
  adminToken: string;
  username: string;
  repoFullName: string;
  repoId: string;
}) {
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!smtpConfigured() || !adminEmail) {
    console.warn("SMTP not configured — skipping admin preview email");
    return { sent: false as const };
  }

  const apiUrl = (process.env.API_URL || "http://localhost:4000").replace(/\/$/, "");
  const approveUrl = `${apiUrl}/api/previews/admin/approve/${input.adminToken}`;
  const denyUrl = `${apiUrl}/api/previews/admin/deny/${input.adminToken}`;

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
    to: adminEmail,
    subject: `Live preview request: ${input.repoFullName}`,
    text: [
      `User ${input.username} requested a 5-minute live preview.`,
      "",
      `Repository: ${input.repoFullName}`,
      `Preview ID: ${input.previewId}`,
      "",
      `Approve: ${approveUrl}`,
      `Deny: ${denyUrl}`,
      "",
      "After approve, the preview stays live for 5 minutes, then auto-deletes.",
    ].join("\n"),
    html: `
      <p><strong>${input.username}</strong> requested a 5-minute live preview.</p>
      <p>Repository: <code>${input.repoFullName}</code></p>
      <p>
        <a href="${approveUrl}" style="background:#16a34a;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;margin-right:8px;">Approve</a>
        <a href="${denyUrl}" style="background:#dc2626;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;">Deny</a>
      </p>
      <p style="color:#64748b;font-size:12px;">After approve, preview auto-expires in 5 minutes.</p>
    `,
  });

  return { sent: true as const };
}
