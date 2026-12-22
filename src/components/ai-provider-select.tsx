"use client";

import { useEffect } from "react";
import type { AIProvider } from "@/lib/ai/types";

export type { AIProvider };

export function AIProviderSelect({
  value,
  onChange,
}: {
  value: AIProvider;
  onChange: (value: AIProvider) => void;
}) {
  // Normalize any stale cached provider from previous sessions to deepseek-fast
  useEffect(() => {
    if (value !== "deepseek-fast" && value !== "deepseek" && value !== "deepseek-pro") {
      onChange("deepseek-fast");
    }
  }, [value, onChange]);

  return (
    <div
      className="inline-flex items-center gap-2 h-9 px-3 rounded-md border border-border bg-muted/30 text-xs text-foreground select-none shrink-0"
      title="当前统一使用 DeepSeek-V4.1-Flash-1017 模型"
    >
      <span className="w-1.5 h-1.5 rounded-full bg-teal shrink-0" />
      <span className="font-medium">DeepSeek-V4.1-Flash-1017</span>
    </div>
  );
}
