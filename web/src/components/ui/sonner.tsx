import type * as React from "react";
import {
  CheckCircleIcon,
  CircleNotchIcon,
  InfoIcon,
  WarningCircleIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { Toaster as Sonner, type ToasterProps } from "sonner";

export function Toaster({ ...props }: ToasterProps) {
  return (
    <Sonner
      className="toaster group"
      position="top-right"
      duration={2400}
      gap={8}
      icons={{
        success: <CheckCircleIcon className="size-4 text-sidebar-primary" />,
        error: <WarningCircleIcon className="size-4 text-destructive" />,
        warning: <WarningIcon className="size-4 text-amber-500" />,
        info: <InfoIcon className="size-4 text-foreground" />,
        loading: <CircleNotchIcon className="size-4 animate-spin text-muted-foreground" />,
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "0px",
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          toast:
            "rounded-none! border! border-border! bg-background! text-foreground! shadow-md! font-sans! text-sm!",
          title: "font-medium!",
          description: "text-xs! text-muted-foreground!",
          success: "border-l-2! border-l-sidebar-primary!",
          error: "border-l-2! border-l-destructive!",
          closeButton:
            "rounded-none! border-border! bg-background! text-muted-foreground! hover:text-foreground!",
        },
      }}
      {...props}
    />
  );
}
