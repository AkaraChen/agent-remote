import * as React from "react";
import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document !== "undefined") {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

export function CopyBlock({
  label,
  hint,
  command,
  className,
}: {
  label?: string;
  hint?: string;
  command: string;
  className?: string;
}) {
  const [copied, setCopied] = React.useState(false);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyText(command);
    if (ok) {
      setCopied(true);
      toast.success("已复制到剪贴板");
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    } else {
      toast.error("复制失败，请手动选中复制");
    }
  };

  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {(label || hint) && (
        <div className="flex items-baseline justify-between gap-2">
          {label && <span className="text-xs font-medium text-foreground">{label}</span>}
          {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
        </div>
      )}
      <div className="group flex items-start gap-2 rounded-lg border bg-muted/40 px-3 py-2.5 transition-colors hover:border-foreground/20">
        <pre className="min-w-0 flex-1 overflow-x-auto font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap break-all">
          <code>{command}</code>
        </pre>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={handleCopy}
          aria-label={label ? `复制 ${label}` : "复制命令"}
        >
          {copied ? (
            <>
              <CheckIcon className="size-3.5 text-emerald-600" />
              <span className="text-emerald-600">已复制</span>
            </>
          ) : (
            <>
              <CopyIcon className="size-3.5" />
              <span>复制</span>
            </>
          )}
        </Button>
      </div>
    </div>
  );
}
