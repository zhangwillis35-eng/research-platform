import {
  generateOutline,
  generateReviewStream,
  type ReviewOutline,
} from "@/lib/research/storm-review";
import { setAIContext } from "@/lib/ai";
import type { AIProvider } from "@/lib/ai";
import type { UnifiedPaper } from "@/lib/sources/types";
import { requireAuth } from "@/lib/auth";
import { NextResponse } from "next/server";

export async function POST(request: Request) {
  try {
    const auth = await requireAuth();
    if (auth instanceof NextResponse) return auth;
    setAIContext(auth.id, "/api/research/review");
    const body = await request.json();
    const {
      topic,
      papers,
      perspectives,
      provider = "deepseek-fast",
      wordCount,
      outlineOnly = false,
      outline: providedOutline,
      stormContext,
    } = body as {
      topic: string;
      papers: UnifiedPaper[];
      perspectives?: string[];
      provider?: AIProvider;
      wordCount?: { min: number; max: number };
      outlineOnly?: boolean;
      outline?: ReviewOutline;
      stormContext?: string;
    };

    if (!topic || !papers?.length) {
      return new Response(
        JSON.stringify({ error: "Topic and papers are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    const encoder = new TextEncoder();
    let keepalive: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    const readable = new ReadableStream({
      async start(controller) {
        const enqueue = (payload: Record<string, unknown>) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            closed = true;
          }
        };
        // Keepalive: prevent SSE timeout during long generation phases
        keepalive = setInterval(() => enqueue({ type: "ping" }), 10000);

        try {
          let outline: ReviewOutline;

          if (providedOutline) {
            outline = providedOutline;
          } else {
            enqueue({ type: "phase", phase: "outline", message: "正在生成综述大纲..." });

            outline = await generateOutline(
              { topic, papers, perspectives, provider, wordCount }
            );
          }

          enqueue({ type: "outline", outline });

          if (outlineOnly) {
            enqueue({ type: "done" });
            return;
          }

          enqueue({ type: "phase", phase: "writing", message: "正在撰写综述..." });

          const stream = generateReviewStream(outline, papers, provider, wordCount, stormContext, (message) => {
            enqueue({ type: "phase", phase: "writing", message });
          });
          for await (const chunk of stream) {
            enqueue({ type: "text", text: chunk });
          }

          enqueue({ type: "done" });
        } catch (err) {
          console.error("[review] Generation error:", err);
          enqueue({ type: "error", error: String(err) });
        } finally {
          if (keepalive) clearInterval(keepalive);
          if (!closed) {
            closed = true;
            try { controller.close(); } catch { /* already closed */ }
          }
        }
      },
      cancel() {
        closed = true;
        if (keepalive) clearInterval(keepalive);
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
  } catch (error) {
    return new Response(
      JSON.stringify({ error: "Review generation failed", details: String(error) }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
}

export const maxDuration = 300;
