import antigravityIcon from "@lobehub/icons-static-svg/icons/antigravity-color.svg";
import claudeCodeIcon from "@lobehub/icons-static-svg/icons/claudecode-color.svg";
import codebuddyIcon from "@lobehub/icons-static-svg/icons/codebuddy-color.svg";
import codexIcon from "@lobehub/icons-static-svg/icons/codex-color.svg";
import cursorIcon from "@lobehub/icons-static-svg/icons/cursor.svg";
import deepseekIcon from "@lobehub/icons-static-svg/icons/deepseek-color.svg";
import devinIcon from "@lobehub/icons-static-svg/icons/devin-color.svg";
import geminiCliIcon from "@lobehub/icons-static-svg/icons/geminicli-color.svg";
import grokIcon from "@lobehub/icons-static-svg/icons/grok.svg";
import kimiIcon from "@lobehub/icons-static-svg/icons/kimi-color.svg";
import museIcon from "@lobehub/icons-static-svg/icons/muse-color.svg";
import opencodeIcon from "@lobehub/icons-static-svg/icons/opencode.svg";
import piIcon from "@lobehub/icons-static-svg/icons/pi.svg";
import qoderIcon from "@lobehub/icons-static-svg/icons/qoder-color.svg";
import qwenIcon from "@lobehub/icons-static-svg/icons/qwen-color.svg";
import { RobotIcon as BotIcon } from "@phosphor-icons/react";
import { cn } from "@/lib/utils";

interface AgentIconEntry {
  src: string;
  monochrome?: boolean;
}

const AGENT_ICONS: Record<string, AgentIconEntry> = {
  antigravity: { src: antigravityIcon },
  claude: { src: claudeCodeIcon },
  codebuddy: { src: codebuddyIcon },
  codex: { src: codexIcon },
  cursor: { src: cursorIcon, monochrome: true },
  devin: { src: devinIcon },
  dsh: { src: deepseekIcon },
  gemini: { src: geminiCliIcon },
  grok: { src: grokIcon, monochrome: true },
  kimi: { src: kimiIcon },
  muse: { src: museIcon },
  opencode: { src: opencodeIcon, monochrome: true },
  pi: { src: piIcon, monochrome: true },
  qoder: { src: qoderIcon },
  qwen: { src: qwenIcon },
};

export function AgentIcon({
  agentId,
  name,
  className,
}: {
  agentId: string;
  name?: string;
  className?: string;
}) {
  const entry = AGENT_ICONS[agentId.toLowerCase()];
  if (!entry) {
    return <BotIcon className={cn("size-5 text-muted-foreground", className)} aria-hidden="true" />;
  }

  return (
    <img
      src={entry.src}
      alt={name ?? agentId}
      className={cn(
        "size-5 shrink-0 object-contain select-none",
        entry.monochrome && "dark:invert",
        className,
      )}
      draggable={false}
    />
  );
}
