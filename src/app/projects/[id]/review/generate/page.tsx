"use client";

import { useState, useEffect, useRef } from "react";
import { usePersistedState } from "@/hooks/use-persisted-state";
import { useSavedAnalysis } from "@/hooks/use-saved-analysis";
import { useThrottledStream } from "@/hooks/use-throttled-stream";
import { useParams } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ErrorBoundary } from "@/components/error-boundary";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { ReviewEditor } from "@/components/review-editor";
import {
  AIProviderSelect,
  type AIProvider,
} from "@/components/ai-provider-select";
import {
  AnalysisEngineSelect,
  type AnalysisEngine,
} from "@/components/analysis-engine-select";
import { useAbort } from "@/hooks/use-abort";
import { StopButton } from "@/components/stop-button";
import { consumeCrossFeatureData } from "@/lib/cross-feature";
import { generateReviewDocx, downloadBlob } from "@/lib/docx-export";
import { AnalysisChat } from "@/components/analysis-chat";
import { toast } from "@/components/toast";

interface Paper {
  id: string;
  title: string;
  abstract?: string;
  authors: { name: string }[];
  year?: number;
  venue?: string;
  citationCount: number;
  isSelected: boolean;
  fullText?: string | null;
  pdfFileName?: string | null;
}

interface OutlineSection {
  heading: string;
  perspective: string;
  keyFindings: string[];
  paperRefs: number[];
}

interface ReviewOutline {
  title: string;
  perspectives: string[];
  sections: OutlineSection[];
  gaps: string[];
  futureDirections: string[];
}

type Phase = "idle" | "outlining" | "outline-review" | "writing" | "done";

export default function ReviewGeneratePage() {
  const params = useParams();
  const projectId = params.id as string;

  const NS = `review-${projectId}`;
  const [topic, setTopic] = usePersistedState<string>(NS, "topic", "");
  const [provider, setProvider] = usePersistedState<AIProvider>(NS, "provider", "deepseek-fast");
  const [outline, setOutline] = usePersistedState<ReviewOutline | null>(NS, "outline", null);
  const [reviewText, setReviewText] = usePersistedState<string>(NS, "reviewText", "");
  const [papers, setPapers] = usePersistedState<Paper[]>(NS, "papers", []);
  const [analysisEngine, setAnalysisEngine] = usePersistedState<AnalysisEngine>(NS, "engine", "builtin");
  const [wordCountMin, setWordCountMin] = usePersistedState<number>(NS, "wcMin", 6000);
  const [wordCountMax, setWordCountMax] = usePersistedState<number>(NS, "wcMax", 8000);

  const reviewStream = useThrottledStream(setReviewText);

  const {
    savedData: savedReview,
    savedAt: reviewSavedAt,
    save: saveReview,
    loaded: reviewLoaded,
  } = useSavedAnalysis<{
    topic: string;
    outline: ReviewOutline | null;
    reviewText: string;
    analysisEngine?: AnalysisEngine;
    wordCountMin?: number;
    wordCountMax?: number;
  }>(projectId, "review");

  // Transient state
  const [phase, setPhase] = useState<Phase>("idle");

  // Restore saved review from DB on mount
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!reviewLoaded || !savedReview) return;
    if (!reviewText && !outline) {
      if (savedReview.topic) setTopic(savedReview.topic);
      if (savedReview.outline) setOutline(savedReview.outline);
      if (savedReview.reviewText) setReviewText(savedReview.reviewText);
      if (savedReview.analysisEngine) setAnalysisEngine(savedReview.analysisEngine);
      if (savedReview.wordCountMin) setWordCountMin(savedReview.wordCountMin);
      if (savedReview.wordCountMax) setWordCountMax(savedReview.wordCountMax);
      if (savedReview.reviewText) setPhase("done");
      else if (savedReview.outline) setPhase("outline-review");
    }
  }, [reviewLoaded, savedReview]);
  const [papersLoading, setPapersLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [crossFeatureBanner, setCrossFeatureBanner] = useState<string | null>(null);
  // Outline modification chat
  const [outlineModInput, setOutlineModInput] = useState("");
  const [outlineModLoading, setOutlineModLoading] = useState(false);
  const [outlineModError, setOutlineModError] = useState<string | null>(null);
  // Keep papers reference stable for writing phase
  const papersForReviewRef = useRef<Paper[]>([]);

  const xAbort = useAbort();

  // Load papers with full text from project library
  useEffect(() => {
    setPapersLoading(true);
    fetch(`/api/papers?projectId=${projectId}&source=fulltext`)
      .then((r) => r.json())
      .then((d) => setPapers(d.papers ?? []))
      .catch(() => toast.error("加载文献列表失败，请刷新重试"))
      .finally(() => setPapersLoading(false));
  }, [projectId]);

  // Check for cross-feature data (field takeaways context)
  useEffect(() => {
    const data = consumeCrossFeatureData("review", projectId);
    if (data) {
      setCrossFeatureBanner("来自「领域要点」的分析结果已导入，可作为综述撰写的参考");
      sessionStorage.setItem(`${NS}:crossContext`, data.content);
    }
  }, [projectId]);

  const activePapers = papers;

  const stormContextRef = useRef<string>("");
  const stormPromiseRef = useRef<Promise<void> | null>(null);
  const [stormReady, setStormReady] = useState(false);

  async function handleGenerate(e: React.FormEvent) {
    e.preventDefault();
    if (!topic.trim() || activePapers.length === 0) return;

    const signal = xAbort.reset();
    setError(null);
    setOutline(null);
    setReviewText("");
    setOutlineModInput("");
    setOutlineModError(null);
    stormContextRef.current = "";
    setStormReady(false);
    stormPromiseRef.current = null;

    // STORM runs in BACKGROUND while outline generates in foreground
    // Result is paper-level analysis (independent of outline structure),
    // so it remains valid even if user modifies the outline.
    if (analysisEngine === "storm") {
      stormPromiseRef.current = import("@/lib/storm-client").then(({ callStormAPI }) =>
        callStormAPI({
          action: "analyze", topic,
          papers: activePapers.map((p) => ({
            title: p.title, abstract: p.abstract, year: p.year, venue: p.venue,
            fullText: p.fullText,
          })),
        }, signal).then(data => {
          if (data.article) stormContextRef.current = data.article;
          setStormReady(true);
        }).catch(() => { setStormReady(true); })
      );
    }

    setPhase("outlining");

    const papersForReview = activePapers.map((p) => ({
      ...p,
      fullText: p.fullText,
    }));
    papersForReviewRef.current = papersForReview;

    try {
      const reviewRes = await fetch("/api/research/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topic,
          papers: papersForReview,
          provider,
          wordCount: { min: wordCountMin, max: wordCountMax },
          outlineOnly: true,
        }),
        signal,
      });

      if (!reviewRes.ok) throw new Error("大纲生成失败");

      const reader = reviewRes.body?.getReader();
      const decoder = new TextDecoder();

      if (reader) {
        let buffer = "";
        let latestOutline: ReviewOutline | null = null;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            try {
              const data = JSON.parse(line.slice(6));
              if (data.type === "outline") {
                latestOutline = data.outline;
                setOutline(data.outline);
              } else if (data.type === "done") {
                // Outline phase complete — move to review phase
                setPhase("outline-review");
                if (latestOutline) {
                  saveReview({ topic, outline: latestOutline, reviewText: "", analysisEngine, wordCountMin, wordCountMax });
                }
              } else if (data.type === "error") {
                throw new Error(data.error);
              }
            } catch (parseErr) {
              if (parseErr instanceof Error && parseErr.message !== "Unexpected end of JSON input") {
                throw parseErr;
              }
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") { setPhase("idle"); return; }
      setError(String(err));
      setPhase("idle");
    }
  }

  async function handleConfirmAndWrite() {
    if (!outline) return;

    const signal = xAbort.reset();
    setError(null);
    setReviewText("");
    setPhase("writing");

    // Wait for STORM if it's still running (typically finishes during outline review)
    if (stormPromiseRef.current && !stormReady) {
      try { await stormPromiseRef.current; } catch { /* continue */ }
    }

    const papersForReview = papersForReviewRef.current.length > 0
      ? papersForReviewRef.current
      : activePapers.map((p) => ({ ...p, fullText: p.fullText }));

    try {
      const reviewRes = await fetch("/api/research/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topic,
          papers: papersForReview,
          provider,
          wordCount: { min: wordCountMin, max: wordCountMax },
          outline,
          stormContext: stormContextRef.current || undefined,
        }),
        signal,
      });

      if (!reviewRes.ok) throw new Error("综述撰写失败");

      const reader = reviewRes.body?.getReader();
      const decoder = new TextDecoder();

      if (reader) {
        reviewStream.reset();
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            try {
              const data = JSON.parse(line.slice(6));
              if (data.type === "text") {
                reviewStream.append(data.text);
              } else if (data.type === "done") {
                reviewStream.flush();
                setPhase("done");
                const finalText = reviewStream.getText();
                if (finalText) {
                  saveReview({ topic, outline, reviewText: finalText, analysisEngine, wordCountMin, wordCountMax });
                }
              } else if (data.type === "error") {
                throw new Error(data.error);
              }
            } catch (parseErr) {
              if (parseErr instanceof Error && parseErr.message !== "Unexpected end of JSON input") {
                throw parseErr;
              }
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") { setPhase("outline-review"); return; }
      setError(String(err));
      setPhase("outline-review");
    }
  }

  async function handleOutlineModify() {
    if (!outlineModInput.trim() || !outline) return;

    setOutlineModLoading(true);
    setOutlineModError(null);

    const systemPrompt = `You are an academic outline editor. The user has a review outline in JSON format and wants to modify it.
Apply the user's requested changes to the outline and return ONLY valid JSON matching the original structure.
Do not add commentary. Output only the modified JSON object.`;

    const userMessage = `Current outline:
${JSON.stringify(outline, null, 2)}

Modification request: ${outlineModInput}

Return the modified outline as JSON only.`;

    try {
      const res = await fetch("/api/ai/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider,
          system: systemPrompt,
          messages: [{ role: "user", content: userMessage }],
        }),
      });

      if (!res.ok) throw new Error("AI 请求失败");

      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let fullText = "";
      let buffer = "";

      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            try {
              const data = JSON.parse(line.slice(6));
              if (data.text) fullText += data.text;
            } catch { /* skip */ }
          }
        }
      }

      // Extract JSON from the response (may be wrapped in markdown code blocks)
      const jsonMatch = fullText.match(/```(?:json)?\s*([\s\S]*?)```/) ?? null;
      const jsonStr = jsonMatch ? jsonMatch[1].trim() : fullText.trim();
      const newOutline = JSON.parse(jsonStr) as ReviewOutline;
      setOutline(newOutline);
      setOutlineModInput("");
    } catch (err) {
      setOutlineModError(`大纲修改失败：${String(err)}`);
    } finally {
      setOutlineModLoading(false);
    }
  }

  async function handleExportWord() {
    if (!reviewText) return;
    try {
      const blob = await generateReviewDocx(outline?.title ?? topic, reviewText);
      downloadBlob(blob, `综述-${topic.slice(0, 20)}.docx`);
    } catch {
      toast.error("导出 Word 失败，请重试");
    }
  }

  const phaseLabels: Record<Phase, string> = {
    idle: "",
    outlining: "正在生成大纲...",
    "outline-review": "大纲已生成，请审阅",
    writing: "正在撰写综述...",
    done: "综述生成完成",
  };

  const progressPhases: Phase[] = ["outlining", "outline-review", "writing", "done"];

  return (
    <ErrorBoundary onReset={() => { setReviewText(""); setOutline(null); setError(null); }}>
    <div className="space-y-6">
      {crossFeatureBanner && (
        <div className="flex items-center justify-between px-4 py-2 rounded-lg bg-blue-50 border border-blue-200 text-sm text-blue-700">
          <span>{crossFeatureBanner}</span>
          <button onClick={() => setCrossFeatureBanner(null)} className="text-blue-400 hover:text-blue-600">&times;</button>
        </div>
      )}
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <Link href={`/projects/${projectId}/review`} className="text-xs text-muted-foreground hover:text-foreground">
              ← 文献综述
            </Link>
          </div>
          <h1 className="font-heading text-2xl font-bold">
            综述初稿生成
          </h1>
          <p className="text-muted-foreground mt-1 text-sm">
            STORM 式多视角综述 · 自动大纲 · 流式撰写
          </p>
        </div>
        {reviewSavedAt && (
          <span className="text-[10px] text-muted-foreground">
            已保存 {new Date(reviewSavedAt).toLocaleString("zh-CN")}
          </span>
        )}
        <AnalysisEngineSelect value={analysisEngine} onChange={setAnalysisEngine} />
        <AIProviderSelect value={provider} onChange={setProvider} />
      </div>

      {/* Paper source panel */}
      <Card className="border-teal/20 bg-teal/[0.02]">
        <CardContent className="p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-teal">数据来源：项目文献库（已上传原文）</span>
              {papersLoading ? (
                <Skeleton className="h-5 w-20" />
              ) : (
                <Badge variant="secondary" className="text-[10px]">
                  {papers.length} 篇文献{papers.filter((p) => p.isSelected).length > 0 &&
                    ` · ${papers.filter((p) => p.isSelected).length} 篇核心`}
                </Badge>
              )}
            </div>
            <Link href={`/projects/${projectId}/papers/search`}>
              <Button size="sm" variant="outline" className="h-7 text-xs">
                去检索更多文献
              </Button>
            </Link>
          </div>

          {papers.length > 0 && (
            <div className="flex items-center gap-4 text-xs">
              <span className="text-muted-foreground ml-auto">
                将分析 {activePapers.length} 篇文献
              </span>
            </div>
          )}

          {!papersLoading && (
            <p className="text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded px-3 py-1.5">
              {papers.length === 0
                ? "暂无已上传原文的文献。"
                : `当前 ${papers.length} 篇已上传原文。`}
              本功能仅基于已上传 PDF 原文的文献进行分析，请确保在{" "}
              <Link href={`/projects/${projectId}/papers`} className="underline font-medium">文献库</Link>{" "}
              中上传所需文献的 PDF 全文。
            </p>
          )}
        </CardContent>
      </Card>

      {/* Input */}
      <form onSubmit={handleGenerate} className="space-y-3">
        <div className="flex gap-3">
          <Input
            placeholder="输入研究主题，如：数字化转型与组织韧性"
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            className="flex-1"
            disabled={phase !== "idle" && phase !== "done"}
          />
          <div className="flex items-center gap-1 shrink-0">
            <input
              type="number"
              value={wordCountMin}
              onChange={(e) => setWordCountMin(Number(e.target.value) || 3000)}
              className="w-16 h-9 px-2 text-xs border border-input rounded bg-background text-center"
              min={1000}
              max={30000}
              step={1000}
              title="最少字数"
            />
            <span className="text-xs text-muted-foreground">-</span>
            <input
              type="number"
              value={wordCountMax}
              onChange={(e) => setWordCountMax(Number(e.target.value) || 10000)}
              className="w-16 h-9 px-2 text-xs border border-input rounded bg-background text-center"
              min={2000}
              max={50000}
              step={1000}
              title="最多字数"
            />
            <span className="text-xs text-muted-foreground">字</span>
          </div>
          <Button
            type="submit"
            disabled={(phase !== "idle" && phase !== "done") || activePapers.length === 0}
            className="bg-teal text-teal-foreground hover:bg-teal/90"
          >
            生成综述 <span className="text-[10px] opacity-60">~20s</span>
          </Button>
          <StopButton show={phase !== "idle" && phase !== "done" && phase !== "outline-review"} onClick={xAbort.abort} />
        </div>
      </form>

      {/* Progress */}
      {phase !== "idle" && (
        <div className="flex items-center gap-3 text-sm">
          <div className="flex gap-1">
            {progressPhases.map((p, i) => (
              <div
                key={p}
                className={`h-1.5 w-10 rounded-full transition-colors ${
                  progressPhases.indexOf(phase) >= i ? "bg-teal" : "bg-border"
                }`}
              />
            ))}
          </div>
          <span className={`${phase === "done" ? "text-teal" : "text-muted-foreground animate-pulse"}`}>
            {phaseLabels[phase]}
          </span>
          {activePapers.length > 0 && (
            <Badge variant="secondary" className="text-xs">
              {activePapers.length} 篇文献
            </Badge>
          )}
        </div>
      )}

      {error && (
        <div className="p-4 bg-destructive/10 text-destructive rounded-lg text-sm">
          {error}
        </div>
      )}

      {/* Outline Review Phase */}
      {phase === "outline-review" && outline && (
        <div className="space-y-4">
          {/* Outline title + perspectives */}
          <Card className="border-teal/30 bg-teal/[0.02]">
            <CardContent className="p-5">
              <h2 className="text-lg font-bold text-foreground mb-2">{outline.title}</h2>
              {outline.perspectives.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {outline.perspectives.map((p) => (
                    <Badge key={p} variant="secondary" className="text-xs px-2.5 py-0.5">{p}</Badge>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Outline sections — full width, detailed */}
          <div className="space-y-3">
            {outline.sections.map((s, i) => (
              <Card key={i} className="border-l-4 border-l-teal/60">
                <CardContent className="p-4">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex gap-3 flex-1">
                      <span className="text-teal font-bold text-lg shrink-0 mt-0.5">{i + 1}</span>
                      <div className="flex-1">
                        <p className="font-semibold text-base leading-snug">{s.heading}</p>
                        <div className="flex items-center gap-2 mt-1">
                          <Badge variant="outline" className="text-[10px] px-1.5">{s.perspective}</Badge>
                          <span className="text-xs text-muted-foreground">{s.paperRefs.length} 篇引用</span>
                        </div>
                        {s.keyFindings?.length > 0 && (
                          <ul className="mt-2 space-y-1">
                            {s.keyFindings.map((f, j) => (
                              <li key={j} className="text-sm text-muted-foreground flex gap-1.5">
                                <span className="text-teal/60 shrink-0">•</span>
                                <span>{f}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>

          {/* Gaps + Future directions side by side */}
          <div className="grid md:grid-cols-2 gap-4">
            {outline.gaps.length > 0 && (
              <Card className="border-amber-200/50">
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm font-semibold text-amber-600">研究空白</CardTitle>
                </CardHeader>
                <CardContent className="space-y-2">
                  {outline.gaps.map((gap, i) => (
                    <p key={i} className="text-sm text-muted-foreground flex gap-1.5">
                      <span className="text-amber-400 shrink-0">▸</span>
                      <span>{gap}</span>
                    </p>
                  ))}
                </CardContent>
              </Card>
            )}

            {outline.futureDirections.length > 0 && (
              <Card className="border-teal/30">
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm font-semibold text-teal">未来方向</CardTitle>
                </CardHeader>
                <CardContent className="space-y-2">
                  {outline.futureDirections.map((dir, i) => (
                    <p key={i} className="text-sm text-muted-foreground flex gap-1.5">
                      <span className="text-teal/60 shrink-0">▸</span>
                      <span>{dir}</span>
                    </p>
                  ))}
                </CardContent>
              </Card>
            )}
          </div>

          {/* Outline modification chat */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-sm">修改大纲（可选）</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex gap-2">
                <Textarea
                  placeholder="描述你想要的修改，例如：增加一节关于方法论比较的内容，删除未来方向第2条..."
                  value={outlineModInput}
                  onChange={(e) => setOutlineModInput(e.target.value)}
                  className="flex-1 min-h-[80px] text-sm"
                  disabled={outlineModLoading}
                />
              </div>
              {outlineModError && (
                <p className="text-xs text-destructive">{outlineModError}</p>
              )}
              <div className="flex justify-end">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={handleOutlineModify}
                  disabled={outlineModLoading || !outlineModInput.trim()}
                  className="text-xs"
                >
                  {outlineModLoading ? "AI 正在修改..." : "发送修改请求"}
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* STORM status indicator */}
          {analysisEngine === "storm" && (
            <div className={`flex items-center gap-2 text-xs px-3 py-1.5 rounded-md ${stormReady ? "bg-green-50 text-green-700" : "bg-amber-50 text-amber-700"}`}>
              {stormReady ? (
                <>
                  <span>✓</span>
                  <span>STORM 深度分析完成（{stormContextRef.current ? `${Math.round(stormContextRef.current.length / 1000)}k 字符` : "无结果"}），将注入综述写作</span>
                </>
              ) : (
                <>
                  <span className="animate-pulse">●</span>
                  <span>STORM 正在后台分析全文... 您可以同时修改大纲，STORM 结果将在写作阶段自动注入</span>
                </>
              )}
            </div>
          )}

          {/* Action buttons */}
          <div className="flex items-center gap-3">
            <Button
              onClick={handleConfirmAndWrite}
              className="bg-green-600 text-white hover:bg-green-700"
            >
              {analysisEngine === "storm" && !stormReady ? "确认大纲（等待 STORM 完成后开始）" : "确认大纲，开始撰写完整综述"} <span className="text-[10px] opacity-60">~170s</span>
            </Button>
            <Button
              variant="outline"
              onClick={() => { setPhase("idle"); setOutline(null); }}
            >
              重新生成大纲
            </Button>
          </div>
        </div>
      )}

      {/* Writing / Done phases */}
      {(phase === "writing" || phase === "done") && (
        <div className="grid lg:grid-cols-[280px_1fr] gap-6">
          {/* Outline sidebar */}
          {outline && (
            <div className="space-y-4">
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="text-sm">综述大纲</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3 text-sm">
                  {outline.sections.map((s, i) => (
                    <div key={i} className="flex gap-2">
                      <span className="text-teal font-bold shrink-0">{i + 1}.</span>
                      <div>
                        <p className="font-medium leading-snug">{s.heading}</p>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          {s.perspective} · {s.paperRefs.length} 篇引用
                        </p>
                      </div>
                    </div>
                  ))}
                </CardContent>
              </Card>

              {outline.gaps.length > 0 && (
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-sm text-amber-600">研究空白</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    {outline.gaps.map((gap, i) => (
                      <p key={i} className="text-xs text-muted-foreground">• {gap}</p>
                    ))}
                  </CardContent>
                </Card>
              )}

              {outline.futureDirections.length > 0 && (
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-sm text-teal">未来方向</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    {outline.futureDirections.map((dir, i) => (
                      <p key={i} className="text-xs text-muted-foreground">• {dir}</p>
                    ))}
                  </CardContent>
                </Card>
              )}

              {outline.perspectives.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {outline.perspectives.map((p) => (
                    <Badge key={p} variant="secondary" className="text-[10px]">{p}</Badge>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Review text */}
          {phase === "done" && reviewText ? (
            <ReviewEditor
              text={reviewText}
              onChange={setReviewText}
              provider={provider}
              title={outline?.title ?? topic}
              onExportWord={handleExportWord}
            />
          ) : (
            <Card className="min-h-[400px]">
              <CardHeader className="pb-3">
                <CardTitle className="text-base font-heading">
                  {outline?.title ?? topic}
                </CardTitle>
              </CardHeader>
              <Separator />
              <CardContent className="pt-4">
                {reviewText ? (
                  <div className="prose prose-sm max-w-none text-foreground leading-relaxed whitespace-pre-wrap">
                    {reviewText}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground animate-pulse">
                    正在撰写综述，请稍候...
                  </p>
                )}
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* Outlining spinner (no outline yet) */}
      {phase === "outlining" && !outline && (
        <Card className="min-h-[200px] flex items-center justify-center">
          <CardContent className="text-center text-muted-foreground">
            <p className="text-sm animate-pulse">正在生成大纲，请稍候...</p>
          </CardContent>
        </Card>
      )}

      {/* Empty state */}
      {phase === "idle" && !outline && (
        <Card className="min-h-[400px] flex items-center justify-center lg:col-span-2">
          <CardContent className="text-center text-muted-foreground">
            <div className="text-4xl mb-4">📝</div>
            {papers.length > 0 ? (
              <>
                <p className="font-medium">输入研究主题，基于 {activePapers.length} 篇已上传原文的文献生成综述</p>
                <p className="text-sm mt-2 max-w-md mx-auto">
                  基于文献库全文 → 识别研究视角 → 生成结构化大纲 → 审阅确认 → 流式撰写带引文的完整综述
                </p>
              </>
            ) : (
              <>
                <p className="font-medium">暂无已上传原文的文献</p>
                <p className="text-sm mt-2 max-w-md mx-auto">
                  请先在「文献库」中上传 PDF 文献，然后返回此页面生成综述。
                </p>
              </>
            )}
          </CardContent>
        </Card>
      )}

      <AnalysisChat
        namespace={`review-${projectId}`}
        projectId={projectId}
        analysisContext={reviewText.slice(0, 8000)}
        systemPrompt="你是学术文献综述分析助手。用户可以对综述内容提出问题、优化意见，或探讨综述中的理论观点和研究空白。"
        provider={provider}
        paperTitles={papers.map(p => p.title)}
      />
    </div>
    </ErrorBoundary>
  );
}
