import { NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { streamAI, setAIContext } from "@/lib/ai";
import type { AIProvider } from "@/lib/ai";
import type { GraphNode, GraphEdge } from "@/generated/prisma/client";

export async function POST(request: Request) {
  const auth = await requireAuth();
  if (auth instanceof NextResponse) return auth;
  setAIContext(auth.id, "/api/graph/query");

  const { projectId, question, provider = "deepseek-fast" } = await request.json();

  if (!projectId || !question) {
    return NextResponse.json(
      { error: "projectId and question required" },
      { status: 400 },
    );
  }

  // Step 1: Fetch graph nodes/edges from relational tables, falling back to saved analysis JSON
  const [dbNodes, dbEdges] = await Promise.all([
    prisma.graphNode.findMany({
      where: { projectId },
      select: { id: true, label: true, nodeType: true, frequency: true },
    }),
    prisma.graphEdge.findMany({
      where: { projectId },
      include: { fromNode: true, toNode: true },
    }),
  ]);

  let graphContext = "";
  let nodeCount = dbNodes.length;
  let edgeCount = dbEdges.length;

  if (dbNodes.length > 0) {
    graphContext = buildGraphContext(dbNodes, dbEdges);
  } else {
    const saved = await prisma.chatHistory.findUnique({
      where: { projectId_query: { projectId, query: "__analysis:graph" } },
      select: { messages: true },
    });
    const payload = saved?.messages as {
      nodes?: Array<{ id: string; type?: string; frequency?: number }>;
      edges?: Array<{ source: string | { id: string }; target: string | { id: string }; type?: string; direction?: string; weight?: number; papers?: unknown[] }>;
    } | null;
    const savedNodes = Array.isArray(payload?.nodes) ? payload.nodes : [];
    const savedEdges = Array.isArray(payload?.edges) ? payload.edges : [];
    if (savedNodes.length === 0) {
      return NextResponse.json(
        { error: "No knowledge graph data. Generate the graph first." },
        { status: 404 },
      );
    }
    nodeCount = savedNodes.length;
    edgeCount = savedEdges.length;
    graphContext = buildSavedGraphContext(savedNodes, savedEdges);
  }

  // Step 3: Use LLM to answer the question based on graph evidence
  const systemPrompt = `You are a management research expert. Answer the user's question based ONLY on the knowledge graph evidence provided below.

The knowledge graph was extracted from academic papers and contains:
- Variables (IV, DV, Mediator, Moderator, Control) and their relationships
- Effect directions (positive/negative/mixed/nonsignificant)
- Supporting evidence (paper counts, frequency of appearance)

RULES:
- Only cite relationships that exist in the graph data
- Mention specific effect directions when available
- If the graph doesn't contain relevant information, say so
- Answer in Chinese, use academic language
- Reference variable names exactly as they appear in the graph

KNOWLEDGE GRAPH DATA:
${graphContext}`;

  // Stream the answer for faster user feedback
  const encoder = new TextEncoder();
  const readable = new ReadableStream({
    async start(controller) {
      try {
        // Send graph stats immediately
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "stats", nodes: nodeCount, edges: edgeCount })}\n\n`));

        const stream = streamAI({
          provider: provider as AIProvider,
          signal: request.signal,
          system: systemPrompt,
          messages: [{ role: "user", content: question }],
          noThinking: true,
          temperature: 0.3,
        });

        for await (const chunk of stream) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "text", text: chunk })}\n\n`));
        }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "done" })}\n\n`));
      } catch (err) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "error", error: String(err) })}\n\n`));
      }
      controller.close();
    },
  });

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

type NodeSubset = Pick<GraphNode, "id" | "label" | "nodeType" | "frequency">;

type EdgeWithNodes = GraphEdge & {
  fromNode: GraphNode;
  toNode: GraphNode;
};

function buildGraphContext(
  nodes: NodeSubset[],
  edges: EdgeWithNodes[],
): string {
  // Format nodes by type
  const typeLabels: Record<string, string> = {
    INDEPENDENT_VAR: "自变量",
    DEPENDENT_VAR: "因变量",
    MEDIATOR: "中介变量",
    MODERATOR: "调节变量",
    CONTROL_VAR: "控制变量",
  };

  const byType: Record<string, string[]> = {};
  for (const n of nodes) {
    const type = n.nodeType as string;
    if (!byType[type]) byType[type] = [];
    byType[type].push(`${n.label} (频率: ${n.frequency})`);
  }

  let context = "## Variables\n";
  for (const [type, vars] of Object.entries(byType)) {
    const label = typeLabels[type] ?? type;
    context += `- ${label}: ${vars.join(", ")}\n`;
  }

  const relationLabels: Record<string, string> = {
    DIRECT_EFFECT: "直接效应",
    MEDIATION: "中介效应",
    MODERATION: "调节效应",
  };

  const directionSymbols: Record<string, string> = {
    positive: "+",
    negative: "\u2212",
    mixed: "\u00b1",
    nonsignificant: "n.s.",
  };

  context += "\n## Relationships\n";
  for (const e of edges) {
    const dir =
      directionSymbols[(e.direction as string) ?? ""] ?? "?";
    const relLabel = relationLabels[e.relationType] ?? e.relationType;
    const fromLabel = e.fromNode.label;
    const toLabel = e.toNode.label;
    const paperCount =
      Array.isArray(e.supportPapers)
        ? (e.supportPapers as unknown[]).length
        : 0;
    context += `- ${fromLabel} \u2192 ${toLabel} (${relLabel}, ${dir}, 权重: ${e.weight}, 支撑论文数: ${paperCount})\n`;
  }

  return context;
}

function buildSavedGraphContext(
  nodes: Array<{ id: string; type?: string; frequency?: number }>,
  edges: Array<{ source: string | { id: string }; target: string | { id: string }; type?: string; direction?: string; weight?: number; papers?: unknown[] }>,
): string {
  const typeLabels: Record<string, string> = {
    IV: "自变量",
    DV: "因变量",
    MEDIATOR: "中介变量",
    MODERATOR: "调节变量",
    CONTROL: "控制变量",
  };
  const byType: Record<string, string[]> = {};
  for (const n of nodes) {
    const t = n.type ?? "OTHER";
    if (!byType[t]) byType[t] = [];
    byType[t].push(`${n.id} (频率: ${n.frequency ?? 1})`);
  }
  let context = "## Variables\n";
  for (const [type, vars] of Object.entries(byType)) {
    context += `- ${typeLabels[type] ?? type}: ${vars.join(", ")}\n`;
  }
  const directionSymbols: Record<string, string> = {
    positive: "+",
    negative: "\u2212",
    mixed: "\u00b1",
    nonsignificant: "n.s.",
  };
  context += "\n## Relationships\n";
  for (const e of edges) {
    const src = typeof e.source === "string" ? e.source : e.source?.id ?? "";
    const tgt = typeof e.target === "string" ? e.target : e.target?.id ?? "";
    const dir = directionSymbols[e.direction ?? ""] ?? "?";
    const paperCount = Array.isArray(e.papers) ? e.papers.length : 0;
    context += `- ${src} \u2192 ${tgt} (${e.type ?? "DIRECT"}, ${dir}, 权重: ${e.weight ?? 1}, 支撑论文数: ${paperCount})\n`;
  }
  return context;
}

export const maxDuration = 60;
