import Link from "next/link";

/** 오류 후속조치 탭: 현황 / 설정 */
export function FollowupTabs({ active }: { active: "status" | "settings" }) {
  const tab = (href: string, label: string, on: boolean) => (
    <Link href={href} className={`px-3 py-1.5 rounded-t border-b-2 text-sm ${on ? "border-navy font-semibold text-navy" : "border-transparent text-slate-500 hover:text-slate-800"}`}>
      {label}
    </Link>
  );
  return (
    <div className="flex gap-1 border-b mb-4">
      {tab("/followup", "현황", active === "status")}
      {tab("/followup/settings", "설정", active === "settings")}
    </div>
  );
}
