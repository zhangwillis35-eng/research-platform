/**
 * Email service — QQ Mail SMTP.
 *
 * Required env vars:
 *   SMTP_USER   — QQ邮箱地址
 *   SMTP_PASS   — QQ邮箱授权码 (非登录密码)
 *   ADMIN_EMAIL — 接收新用户注册通知的管理员邮箱（默认同 SMTP_USER）
 */

import nodemailer from "nodemailer";
import { getEnv } from "@/lib/env";

const SITE_URL = () => (getEnv("APP_URL") || "https://www.scholarflow-willis.cn").replace(/\/$/, "");

let cachedTransport: nodemailer.Transporter | null = null;
let cachedCredKey = "";

function getTransport(): { transport: nodemailer.Transporter; user: string } | null {
  const user = getEnv("SMTP_USER")?.trim();
  const pass = getEnv("SMTP_PASS")?.trim();

  if (!user || !pass) return null;

  const credKey = `${user}:${pass.length}`;
  if (cachedTransport && cachedCredKey === credKey) {
    return { transport: cachedTransport, user };
  }

  cachedTransport = nodemailer.createTransport({
    host: "smtp.qq.com",
    port: 465,
    secure: true,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    auth: { user, pass },
  });
  cachedCredKey = credKey;

  return { transport: cachedTransport, user };
}

/** Verify SMTP configuration and connectivity */
export async function verifySmtpConnection(): Promise<{ ok: boolean; user?: string; error?: string }> {
  const ctx = getTransport();
  if (!ctx) {
    return { ok: false, error: "SMTP_USER 或 SMTP_PASS 未配置" };
  }
  try {
    await ctx.transport.verify();
    return { ok: true, user: ctx.user };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[Email] SMTP verify failed:", msg);
    return { ok: false, user: ctx.user, error: msg };
  }
}

/** Notify admin when a new user submits registration */
export async function notifyAdminNewApplication(params: {
  name: string;
  email: string;
  createdAt: string;
}): Promise<boolean> {
  const ctx = getTransport();
  const adminEmail = getEnv("ADMIN_EMAIL")?.trim() || ctx?.user;

  if (!ctx || !adminEmail) {
    console.warn("[Email] SMTP_USER/SMTP_PASS 未配置，无法发送新用户注册管理员通知:", params.email);
    return false;
  }

  const adminUrl = `${SITE_URL()}/admin`;

  try {
    await ctx.transport.sendMail({
      from: `"ScholarFlow" <${ctx.user}>`,
      to: adminEmail,
      subject: `[ScholarFlow] 新用户注册申请 — ${params.name}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 500px; margin: 0 auto; padding: 24px;">
          <h2 style="color: #1a1a2e; margin-bottom: 16px;">新用户注册申请</h2>
          <div style="background: #fef3c7; border: 1px solid #f59e0b33; border-radius: 8px; padding: 16px; margin-bottom: 16px;">
            <p style="margin: 0 0 8px 0;"><strong>姓名:</strong> ${params.name}</p>
            <p style="margin: 0 0 8px 0;"><strong>邮箱:</strong> ${params.email}</p>
            <p style="margin: 0; color: #666; font-size: 13px;">提交时间: ${params.createdAt}</p>
          </div>
          <a href="${adminUrl}" style="display: inline-block; background: #0d9488; color: white; padding: 10px 24px; border-radius: 8px; text-decoration: none; font-weight: 500;">前往审批</a>
          <hr style="border: none; border-top: 1px solid #eee; margin: 24px 0;" />
          <p style="color: #bbb; font-size: 11px;">ScholarFlow Admin Notification</p>
        </div>
      `,
    });
    console.log(`[Email] Admin notified (${adminEmail}) for registration: ${params.email}`);
    return true;
  } catch (err) {
    console.error("[Email] Admin notification failed:", err);
    return false;
  }
}

/** Send invite code to user after admin approval (with error details) */
export async function sendInviteCodeWithDetail(params: {
  name: string;
  email: string;
  inviteCode: string;
}): Promise<{ ok: boolean; error?: string }> {
  const ctx = getTransport();

  if (!ctx) {
    const error = "SMTP_USER 或 SMTP_PASS 未配置";
    console.warn("[Email]", error, "— cannot send invite code to", params.email);
    return { ok: false, error };
  }

  const loginUrl = `${SITE_URL()}/login`;

  try {
    await ctx.transport.sendMail({
      from: `"ScholarFlow" <${ctx.user}>`,
      to: params.email,
      subject: `你的 ScholarFlow 邀请码`,
      html: `
        <div style="font-family: -apple-system, sans-serif; max-width: 500px; margin: 0 auto; padding: 24px;">
          <div style="text-align: center; margin-bottom: 24px;">
            <div style="display: inline-block; width: 48px; height: 48px; border-radius: 12px; background: #0d9488; line-height: 48px; text-align: center; color: white; font-weight: bold; font-size: 20px;">S</div>
          </div>
          <h2 style="color: #1a1a2e; text-align: center; margin-bottom: 8px;">欢迎加入 ScholarFlow</h2>
          <p style="color: #666; text-align: center; margin-bottom: 32px;">Hi ${params.name}，你的注册申请已通过审批</p>
          <div style="background: #f0fdfa; border: 2px solid #0d948833; border-radius: 12px; padding: 24px; text-align: center; margin-bottom: 24px;">
            <p style="color: #666; font-size: 14px; margin: 0 0 8px 0;">你的邀请码</p>
            <p style="font-family: monospace; font-size: 32px; font-weight: bold; color: #0d9488; letter-spacing: 4px; margin: 0;">${params.inviteCode}</p>
          </div>
          <div style="text-align: center; margin-bottom: 24px;">
            <a href="${loginUrl}" style="display: inline-block; background: #0d9488; color: white; padding: 12px 32px; border-radius: 8px; text-decoration: none; font-weight: 500;">前往登录</a>
          </div>
          <p style="color: #999; font-size: 12px; text-align: center;">
            在登录页点击「已有邀请码」，输入上方邀请码即可完成注册。
          </p>
          <hr style="border: none; border-top: 1px solid #eee; margin: 24px 0;" />
          <p style="color: #bbb; font-size: 11px; text-align: center;">ScholarFlow · AI-Powered Research Platform</p>
        </div>
      `,
    });
    console.log(`[Email] Invite code sent to ${params.email}`);
    return { ok: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error("[Email] Send invite code failed:", error);
    return { ok: false, error };
  }
}

/** Send invite code to user after admin approval */
export async function sendInviteCode(params: {
  name: string;
  email: string;
  inviteCode: string;
}): Promise<boolean> {
  const res = await sendInviteCodeWithDetail(params);
  return res.ok;
}
