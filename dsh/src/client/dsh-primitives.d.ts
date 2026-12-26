declare module "@deepseek-ai/dsh-client-ui-primitives/client" {
  import type {
    ButtonHTMLAttributes,
    ComponentType,
    ForwardRefExoticComponent,
    InputHTMLAttributes,
    JSX,
    KeyboardEventHandler,
    ReactNode,
    ReactPortal,
    RefAttributes,
    SVGAttributes,
  } from "react";

  export type ButtonVariant = "primary" | "ghost" | "outline" | "toolbar";

  export const Button: ForwardRefExoticComponent<
    {
      variant?: ButtonVariant;
      size?: "md" | "sm";
      icon?: ReactNode;
      className?: string | undefined;
      children?: ReactNode;
    } & ButtonHTMLAttributes<HTMLButtonElement> &
      RefAttributes<HTMLButtonElement>
  >;

  export function Switch(props: {
    checked: boolean;
    onChange: (next: boolean) => void;
    label: string;
    disabled?: boolean;
    title?: string | undefined;
    className?: string | undefined;
    autoFocus?: boolean;
    describedBy?: string | undefined;
  }): JSX.Element;

  export const Input: ForwardRefExoticComponent<
    {
      icon?: ReactNode;
      className?: string;
    } & InputHTMLAttributes<HTMLInputElement> &
      RefAttributes<HTMLInputElement>
  >;

  export interface SegmentedControlOption<Value extends string> {
    value: Value;
    label: string;
    disabled?: boolean;
    title?: string;
  }

  export function SegmentedControl<Value extends string>(props: {
    id: string;
    value: Value;
    options: readonly SegmentedControlOption<Value>[];
    onChange: (next: Value) => void;
    label: string;
    disabled?: boolean;
    className?: string | undefined;
  }): JSX.Element;

  export interface SegmentedTab<Value extends string> {
    value: Value;
    label: ReactNode;
    id?: string;
    disabled?: boolean;
    title?: string;
  }

  export function SegmentedTabs<Value extends string>(props: {
    items: readonly [SegmentedTab<Value>, ...SegmentedTab<Value>[]];
    value: Value;
    onChange: (next: Value) => void;
    label: string;
    className?: string | undefined;
    size?: "sm" | "md";
  }): JSX.Element;

  export type TagTone =
    | "outline"
    | "solid"
    | "neutral"
    | "quiet"
    | "success"
    | "info"
    | "warning"
    | "danger";

  export function Tag(props: {
    tone?: TagTone;
    className?: string | undefined;
    children?: ReactNode;
  }): JSX.Element;

  interface ModalBaseProps {
    open: boolean;
    onClose: () => void;
    title: string;
    tone?: "warning";
    description?: string;
    children?: ReactNode;
    footer?: ReactNode;
    className?: string;
    contentClassName?: string;
    shortcutModal?: string;
    onKeyDownCapture?: KeyboardEventHandler<HTMLDivElement>;
    backdropBlur?: boolean;
  }

  export type ModalProps = ModalBaseProps &
    (
      | {
          headless: true;
          closeLabel?: never;
        }
      | {
          headless?: false;
          closeLabel: string;
        }
    );

  export function Modal(props: ModalProps): ReactPortal | null;

  export type StateDotState = "done" | "warning" | "ongoing" | "error" | "idle";

  export function StateDot(props: {
    state: StateDotState;
    size?: number | undefined;
    className?: string | undefined;
    appearance?: "dot" | "step";
  }): JSX.Element;

  export type MenuEntry =
    | {
        id: string;
        label: ReactNode;
        icon?: ReactNode;
        shortcut?: readonly string[];
        danger?: boolean;
        disabled?: boolean;
      }
    | {
        type: "separator";
        id: string;
      }
    | {
        type: "label";
        id: string;
        text: string;
      };

  export function Menu(props: {
    open: boolean;
    onClose: () => void;
    anchor: ReactNode;
    items: readonly MenuEntry[];
    selectedIds?: readonly string[];
    onSelect?: (id: string) => void;
    portal?: boolean;
    side?: "top" | "bottom";
    align?: "start" | "end";
    className?: string;
  }): JSX.Element;

  export type DshIconProps = SVGAttributes<SVGSVGElement> & {
    size?: number | string;
  };

  export const IconChevronDownOutlineRegular: ComponentType<DshIconProps>;
  export const IconGlobeOutlineRegular: ComponentType<DshIconProps>;
  export const IconCopyOutlineRegular: ComponentType<DshIconProps>;
  export const IconLinkOutlineRegular: ComponentType<DshIconProps>;
  export const IconCheckOutlineRegular: ComponentType<DshIconProps>;
  export const IconShieldOutlineRegular: ComponentType<DshIconProps>;
}
