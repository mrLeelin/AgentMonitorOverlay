import { useRef, useState } from "react";

export function TopBarName({ name, className }: { name: string; className: string }) {
  const text = useRef<HTMLSpanElement>(null);
  const [showFullName, setShowFullName] = useState(false);

  return <span className={`topbar-name ${className}`}
    onPointerEnter={() => {
      const label = text.current;
      setShowFullName(!!label && label.scrollWidth > label.clientWidth);
    }}
    onPointerLeave={() => setShowFullName(false)}
    onPointerDown={() => setShowFullName(false)}>
    <span ref={text} className="topbar-name-text">{name}</span>
    {showFullName && <span className="topbar-name-tip" aria-hidden="true">{name}</span>}
  </span>;
}
