import { NextResponse } from "next/server";
import { requireAuth, requireProjectAccess } from "@/lib/auth";
import { prisma } from "@/lib/db";

// GET /api/papers?projectId=xxx&source=catalog|weekly|fulltext
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const projectId = searchParams.get("projectId");
  const source = searchParams.get("source"); // "catalog" | "weekly" | "fulltext"

  if (!projectId) {
    return NextResponse.json({ error: "projectId required" }, { status: 400 });
  }

  const auth = await requireAuth();
  if (auth instanceof NextResponse) return auth;

  // Build filter
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const where: any = { projectId };

  if (source === "fulltext") {
    // Only papers with uploaded PDF full text, excluding weekly digest
    where.fullText = { not: null };
    where.OR = [
      { folder: null },
      { folder: { not: { contains: "AI 前沿" } } },
    ];
  } else if (source === "catalog") {
    // All non-weekly papers (folder is null OR folder doesn't contain "AI 前沿")
    where.OR = [
      { folder: null },
      { folder: { not: { contains: "AI 前沿" } } },
    ];
  } else if (source === "weekly") {
    where.folder = { contains: "AI 前沿" };
  }

  // Exclude pdfData, rawMetadata, and fullText from list queries (too large for JSON transport)
  // Run ownership check + papers + fullText-presence check ALL IN PARALLEL (1 DB round-trip instead of 4)
  const selectFullText = source === "fulltext";
  const [project, papers, papersWithText] = await Promise.all([
    prisma.researchProject.findUnique({
      where: { id: projectId },
      select: { userId: true },
    }),
    prisma.paper.findMany({
      where,
      orderBy: { citationCount: "desc" },
      omit: { pdfData: true, rawMetadata: true, ...(!selectFullText ? { fullText: true } : {}) },
    }),
    !selectFullText
      ? prisma.paper.findMany({
          where: { projectId, fullText: { not: null } },
          select: { id: true },
        })
      : Promise.resolve([] as { id: string }[]),
  ]);

  if (!project || project.userId !== auth.id) {
    return NextResponse.json({ error: "无权访问该项目" }, { status: 403 });
  }

  if (!selectFullText && papers.length > 0) {
    const hasTextSet = new Set(papersWithText.map((p) => p.id));
    const enriched = papers.map((p) => ({
      ...p,
      fullText: hasTextSet.has(p.id) ? "__has_fulltext__" : null,
    }));
    return NextResponse.json({ papers: enriched });
  }

  return NextResponse.json({ papers });
}

// POST /api/papers — add paper to project
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { projectId, ...paperData } = body;

    if (!projectId || !paperData.title) {
      return NextResponse.json({ error: "projectId and title required" }, { status: 400 });
    }

    const auth = await requireProjectAccess(projectId);
    if (auth instanceof NextResponse) return auth;

    // Dedup check: skip if paper already exists in this project (by DOI or normalized title)
    const normTitle = paperData.title.toLowerCase().replace(/[^a-z0-9]/g, "");
    const existing = await prisma.paper.findFirst({
      where: {
        projectId,
        OR: [
          ...(paperData.doi ? [{ doi: paperData.doi }] : []),
          { title: { equals: paperData.title, mode: "insensitive" as const } },
        ],
      },
      select: { id: true },
    });

    if (existing) {
      return NextResponse.json({ paper: existing, skipped: true, message: "该论文已存在于文献库中" });
    }

    const paper = await prisma.paper.create({
      data: {
        projectId,
        title: paperData.title,
        abstract: paperData.abstract,
        authors: paperData.authors ?? [],
        year: paperData.year,
        venue: paperData.venue,
        citationCount: paperData.citationCount ?? 0,
        referenceCount: paperData.referenceCount ?? 0,
        doi: paperData.doi,
        externalId: paperData.externalId,
        source: paperData.source ?? "manual",
        pdfUrl: paperData.pdfUrl,
        openAccessPdf: paperData.openAccessPdf,
        fieldsOfStudy: paperData.fieldsOfStudy,
        isSelected: paperData.isSelected ?? false,
      },
    });

    return NextResponse.json({ paper });
  } catch (error) {
    return NextResponse.json(
      { error: "Failed to add paper", details: String(error) },
      { status: 500 }
    );
  }
}

// DELETE /api/papers?projectId=xxx&folder=AI 前沿 — bulk delete papers by folder
export async function DELETE(request: Request) {
  const { searchParams } = new URL(request.url);
  const projectId = searchParams.get("projectId");
  const folder = searchParams.get("folder");

  if (!projectId || !folder) {
    return NextResponse.json({ error: "projectId and folder required" }, { status: 400 });
  }

  const auth = await requireProjectAccess(projectId);
  if (auth instanceof NextResponse) return auth;

  const { count } = await prisma.paper.deleteMany({
    where: { projectId, folder: { contains: folder } },
  });

  return NextResponse.json({ deleted: count });
}
