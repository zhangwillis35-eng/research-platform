import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { prisma } from "@/lib/db";
import { sendInviteCodeWithDetail, verifySmtpConnection } from "@/lib/email";

// Verify admin token
async function verifyAdmin(): Promise<boolean> {
  const cookieStore = await cookies();
  const token = cookieStore.get("admin_token")?.value;
  return !!token;
}

export const dynamic = "force-dynamic";

// GET /api/admin/stats — dashboard data
export async function GET() {
  const isAdmin = await verifyAdmin();
  if (!isAdmin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekAgo = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);
  const monthAgo = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000);

  // Run all queries in parallel
  const [
    totalUsers,
    totalProjects,
    totalPapers,
    totalChats,
    totalSearches,
    recentUsers,
    recentProjects,
    recentPapers,
    recentChats,
    recentSearches,
    usersThisWeek,
    papersThisWeek,
    searchesThisWeek,
    // Per-user breakdown
    userDetails,
    // Daily activity (last 30 days)
    dailySearches,
    dailyChats,
    dailyPapers,
    dailyUsers,
    // Pending registrations
    pendingRegistrations,
    // API logs
    apiLogCount,
    topPaths,
    // Token usage
    tokenByProvider,
    tokenByUser,
    tokenDaily,
    tokenUserProvider,
  ] = await Promise.all([
    // Totals
    prisma.user.count(),
    prisma.researchProject.count(),
    prisma.paper.count(),
    prisma.chatHistory.count(),
    prisma.searchHistory.count(),
    // Recent (last 7 days)
    prisma.user.count({ where: { createdAt: { gte: weekAgo } } }),
    prisma.researchProject.count({ where: { createdAt: { gte: weekAgo } } }),
    prisma.paper.count({ where: { createdAt: { gte: weekAgo } } }),
    prisma.chatHistory.count({ where: { createdAt: { gte: weekAgo } } }),
    prisma.searchHistory.count({ where: { createdAt: { gte: weekAgo } } }),
    // This week counts
    prisma.user.count({ where: { createdAt: { gte: weekAgo } } }),
    prisma.paper.count({ where: { createdAt: { gte: weekAgo } } }),
    prisma.searchHistory.count({ where: { createdAt: { gte: weekAgo } } }),
    // User details with activity
    prisma.user.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        createdAt: true,
        projects: {
          select: {
            id: true,
            name: true,
            _count: { select: { papers: true, ideas: true, searchHistory: true, chatHistory: true } },
            updatedAt: true,
          },
          orderBy: { updatedAt: "desc" },
        },
      },
      orderBy: { createdAt: "desc" },
    }),
    // Daily activity — raw SQL for grouping by date
    prisma.$queryRaw`
      SELECT DATE("createdAt") as date, COUNT(*)::int as count
      FROM "SearchHistory"
      WHERE "createdAt" >= ${monthAgo}
      GROUP BY DATE("createdAt")
      ORDER BY date
    ` as Promise<Array<{ date: Date; count: number }>>,
    prisma.$queryRaw`
      SELECT DATE("createdAt") as date, COUNT(*)::int as count
      FROM "ChatHistory"
      WHERE "createdAt" >= ${monthAgo}
      GROUP BY DATE("createdAt")
      ORDER BY date
    ` as Promise<Array<{ date: Date; count: number }>>,
    prisma.$queryRaw`
      SELECT DATE("createdAt") as date, COUNT(*)::int as count
      FROM "Paper"
      WHERE "createdAt" >= ${monthAgo}
      GROUP BY DATE("createdAt")
      ORDER BY date
    ` as Promise<Array<{ date: Date; count: number }>>,
    prisma.$queryRaw`
      SELECT DATE("createdAt") as date, COUNT(*)::int as count
      FROM "User"
      WHERE "createdAt" >= ${monthAgo}
      GROUP BY DATE("createdAt")
      ORDER BY date
    ` as Promise<Array<{ date: Date; count: number }>>,
    // Pending registrations
    prisma.pendingRegistration.findMany({
      where: { status: { in: ["pending", "sent"] } },
      orderBy: { createdAt: "desc" },
    }),
    // API logs
    prisma.apiLog.count({ where: { createdAt: { gte: weekAgo } } }).catch(() => 0),
    prisma.$queryRaw`
      SELECT path, COUNT(*)::int as count, AVG(duration)::int as "avgDuration"
      FROM "ApiLog"
      WHERE "createdAt" >= ${weekAgo}
      GROUP BY path
      ORDER BY count DESC
      LIMIT 20
    `.catch(() => []) as Promise<Array<{ path: string; count: number; avgDuration: number }>>,
    // Token usage — by provider (all time)
    prisma.$queryRaw`
      SELECT provider, model,
        SUM("inputTokens")::int as "totalInput",
        SUM("outputTokens")::int as "totalOutput",
        COUNT(*)::int as calls
      FROM "TokenUsage"
      GROUP BY provider, model
      ORDER BY "totalInput" + "totalOutput" DESC
    `.catch(() => []) as Promise<Array<{ provider: string; model: string; totalInput: number; totalOutput: number; calls: number }>>,
    // Token usage — by user (all time)
    prisma.$queryRaw`
      SELECT t."userId", u.name, u.email,
        SUM(t."inputTokens")::int as "totalInput",
        SUM(t."outputTokens")::int as "totalOutput",
        COUNT(*)::int as calls
      FROM "TokenUsage" t
      LEFT JOIN "User" u ON u.id = t."userId"
      GROUP BY t."userId", u.name, u.email
      ORDER BY "totalInput" + "totalOutput" DESC
    `.catch(() => []) as Promise<Array<{ userId: string; name: string | null; email: string | null; totalInput: number; totalOutput: number; calls: number }>>,
    // Token usage — daily (last 30 days)
    prisma.$queryRaw`
      SELECT DATE("createdAt") as date, provider,
        SUM("inputTokens")::int as "totalInput",
        SUM("outputTokens")::int as "totalOutput",
        COUNT(*)::int as calls
      FROM "TokenUsage"
      WHERE "createdAt" >= ${monthAgo}
      GROUP BY DATE("createdAt"), provider
      ORDER BY date
    `.catch(() => []) as Promise<Array<{ date: Date; provider: string; totalInput: number; totalOutput: number; calls: number }>>,
    // Token usage — by user by provider (detailed)
    prisma.$queryRaw`
      SELECT t."userId", u.name, u.email, t.provider, t.model,
        SUM(t."inputTokens")::int as "totalInput",
        SUM(t."outputTokens")::int as "totalOutput",
        COUNT(*)::int as calls
      FROM "TokenUsage" t
      LEFT JOIN "User" u ON u.id = t."userId"
      GROUP BY t."userId", u.name, u.email, t.provider, t.model
      ORDER BY u.name, "totalInput" + "totalOutput" DESC
    `.catch(() => []) as Promise<Array<{ userId: string; name: string | null; email: string | null; provider: string; model: string; totalInput: number; totalOutput: number; calls: number }>>,
  ]);

  return NextResponse.json({
    overview: {
      totalUsers,
      totalProjects,
      totalPapers,
      totalChats,
      totalSearches,
    },
    recent: {
      users: recentUsers,
      projects: recentProjects,
      papers: recentPapers,
      chats: recentChats,
      searches: recentSearches,
    },
    thisWeek: {
      users: usersThisWeek,
      papers: papersThisWeek,
      searches: searchesThisWeek,
    },
    users: userDetails.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      createdAt: u.createdAt,
      projectCount: u.projects.length,
      totalPapers: u.projects.reduce((sum, p) => sum + p._count.papers, 0),
      totalSearches: u.projects.reduce((sum, p) => sum + p._count.searchHistory, 0),
      totalChats: u.projects.reduce((sum, p) => sum + p._count.chatHistory, 0),
      totalIdeas: u.projects.reduce((sum, p) => sum + p._count.ideas, 0),
      lastActive: u.projects[0]?.updatedAt ?? u.createdAt,
      projects: u.projects.map((p) => ({
        id: p.id,
        name: p.name,
        papers: p._count.papers,
        searches: p._count.searchHistory,
        chats: p._count.chatHistory,
        ideas: p._count.ideas,
        updatedAt: p.updatedAt,
      })),
    })),
    dailyActivity: {
      searches: dailySearches,
      chats: dailyChats,
      papers: dailyPapers,
      users: dailyUsers,
    },
    apiLogs: {
      totalThisWeek: apiLogCount,
      topPaths,
    },
    pendingRegistrations: pendingRegistrations.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      inviteCode: r.inviteCode,
      status: r.status,
      createdAt: r.createdAt,
    })),
    tokenUsage: {
      byProvider: tokenByProvider,
      byUser: tokenByUser,
      daily: tokenDaily,
      userProvider: tokenUserProvider,
    },
  });
}

// POST /api/admin/stats — approve or reject registration
export async function POST(request: Request) {
  const isAdmin = await verifyAdmin();
  if (!isAdmin) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { action, id } = await request.json();

  if (action === "approve" || action === "resend") {
    const pending = await prisma.pendingRegistration.findUnique({ where: { id } });
    if (!pending || (pending.status !== "pending" && pending.status !== "sent")) {
      return NextResponse.json({ error: "Registration not found or already approved" }, { status: 404 });
    }

    // Send invite code email
    const mailResult = await sendInviteCodeWithDetail({
      name: pending.name,
      email: pending.email,
      inviteCode: pending.inviteCode,
    });

    // Only mark as "sent" if the email actually succeeded so failed sends can be retried
    if (mailResult.ok && pending.status !== "sent") {
      await prisma.pendingRegistration.update({
        where: { id },
        data: { status: "sent" },
      });
    }

    return NextResponse.json({
      success: true,
      emailSent: mailResult.ok,
      emailError: mailResult.error,
      inviteCode: pending.inviteCode,
      email: pending.email,
    });
  }

  if (action === "test-smtp") {
    const result = await verifySmtpConnection();
    return NextResponse.json(result);
  }

  if (action === "reject") {
    await prisma.pendingRegistration.update({
      where: { id },
      data: { status: "rejected" },
    });
    return NextResponse.json({ success: true });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
