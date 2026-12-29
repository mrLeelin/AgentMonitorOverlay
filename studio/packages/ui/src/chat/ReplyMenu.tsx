import { useImperativeHandle, useRef, useState, type MouseEventHandler, type Ref } from "react";
import { createPortal } from "react-dom";
import { Ellipsis } from "lucide-react";
import { copyText } from "../host/client.js";
import { ActionMenu, type MenuAction } from "../lib/ActionMenu.js";
import { showToast } from "../lib/toast.js";
import { IconCopy } from "./icons.js";

export type ReplyContextMenu = MouseEventHandler<HTMLElement>;

export function ReplyMenu({ contextMenu, className, text, secondary, action, alignEnd = false }: {
  contextMenu: Ref<ReplyContextMenu>; className: string; text: string; secondary?: MenuAction; action: MenuAction; alignEnd?: boolean;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<{ x: number; y: number; alignEnd?: boolean }>();
  // 正文和工具栏分开渲染。只在有可用操作时接管正文右键，保留选区、链接和附件自己的菜单。
  useImperativeHandle(contextMenu, () => event => {
    if (event.defaultPrevented || window.getSelection()?.toString() || !(event.target instanceof Element) ||
        event.target.closest("a,button,input,textarea,img,video,[contenteditable=true],[role=button],[role=link]")) return;
    event.preventDefault();
    setAt({ x: event.clientX, y: event.clientY });
  }, []);
  function close() {
    setAt(undefined);
    button.current?.focus({ preventScroll: true });
  }
  return <>
    <button type="button" className={className} ref={button} title="更多操作" aria-label="更多回复操作" aria-haspopup="menu" aria-expanded={!!at}
      onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        setAt(at ? undefined : { x: alignEnd ? rect.right : rect.left, y: rect.bottom + 4, alignEnd });
      }}><Ellipsis size={16}/></button>
    {at && createPortal(<ActionMenu label="更多回复操作" at={at} alignEnd={at.alignEnd} trigger={button.current ?? undefined} focus onClose={close}
      groups={[
        [{ label: "复制回复", icon: <IconCopy/>, run: () => void copyText(text).then(
          () => showToast({ text: "已复制回复" }), () => showToast({ text: "复制失败，请重试", error: true })) }, secondary],
        [action],
      ]}/>, document.body)}
  </>;
}
