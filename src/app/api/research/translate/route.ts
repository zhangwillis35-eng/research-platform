import { NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth";
import { setAIContext } from "@/lib/ai";
import type { AIProvider } from "@/lib/ai";
import {
  translatePaperStream,
  extractAndVerifyTerms,
  analyzePaper,
} from "@/lib/research/paper-translator";

export const maxDuration = 300;

export async function POST(request: Request) {
  const auth = await requireAuth();
  if (auth instanceof NextResponse) return auth;
  setAIContext(auth.id, "/api/research/translate");

  // ── Multipart fallback: server-side PDF text extraction when client CDN pdf.js is unavailable ──
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    try {
      const formData = await request.formData();
      const file = formData.get("file") as File | null;
      if (!file) {
        return NextResponse.json({ error: "PDF file is required" }, { status: 400 });
      }
      const { extractText } = await import("unpdf");
      const uint8 = new Uint8Array(await file.arrayBuffer());
      const { text } = await extractText(uint8, { mergePages: true });
      const clean = (text ?? "").replace(/\x00/g, "").trim();
      return NextResponse.json({ text: clean, charCount: clean.length });
    } catch (err) {
      console.error("[translate] Server PDF extract failed:", err);
      return NextResponse.json({ error: "PDF 文本提取失败" }, { status: 422 });
    }
  }

  let body: {
    action: "translate" | "extract-terms" | "analyze";
    text: string;
    title?: string;
    provider?: AIProvider;
  };

  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { action, text, title = "", provider = "deepseek-fast" } = body;

  if (!text?.trim()) {
    return NextResponse.json({ error: "text is required" }, { status: 400 });
  }

  const encoder = new TextEncoder();

  // ── Streaming actions ──────────────────────────────────────────────────
  if (action === "translate") {
    let keepalive: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    const readable = new ReadableStream({
      async start(controller) {
        keepalive = setInterval(() => {
          if (closed) return;
          try { controller.enqueue(encoder.encode(`: keepalive\n\n`)); } catch { closed = true; }
        }, 10000);
        try {
          for await (const event of translatePaperStream(text, title, provider)) {
            if (closed) break;
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
            );
          }
        } catch (err) {
          if (!closed) {
            try {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ phase: "error", error: String(err) })}\n\n`
                )
              );
            } catch { /* closed */ }
          }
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
  }

  // ── Blocking actions ───────────────────────────────────────────────────
  if (action === "extract-terms") {
    const terms = await extractAndVerifyTerms(text, title, provider);
    return NextResponse.json({ terms });
  }

  if (action === "analyze") {
    const analysis = await analyzePaper(text, title, provider);
    if (!analysis) {
      return NextResponse.json({ error: "Analysis failed" }, { status: 500 });
    }
    return NextResponse.json({ analysis });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
