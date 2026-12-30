// Archived tasks and sessions (stage 14): the date they were archived and their icon.

/** "3 月 5 日 14:20" (this year) or "2025 年 3 月 5 日". */
export function formatDay(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.getFullYear() === now.getFullYear() ? `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${time}` : `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

export function ArchiveIcon({ size = 16 }: { size?: number }) {
  return (
    <svg className="archive-icon" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.8" y="2.5" width="12.4" height="3.2" rx="0.8" />
      <path d="M2.8 5.7v7a.8.8 0 0 0 .8.8h8.8a.8.8 0 0 0 .8-.8v-7M6.3 8.3h3.4" />
    </svg>
  );
}
