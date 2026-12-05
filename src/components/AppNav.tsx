"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { Role } from "@/lib/domain/types";

const ITEMS: { href: string; label: string; staffOnly?: boolean; adminOnly?: boolean }[] = [
  { href: "/", label: "종합 대시보드" },
  { href: "/sites", label: "사업장 관제" },
  { href: "/robots", label: "로봇" },
  { href: "/tasks", label: "작업·일정" },
  { href: "/incidents", label: "장애·조치" },
  { href: "/inspections", label: "점검", staffOnly: true },
  { href: "/reports", label: "실적·보고서" },
  { href: "/delivery", label: "배송", staffOnly: true },
  { href: "/followup", label: "오류 후속조치", adminOnly: true },
  { href: "/admin", label: "관리 설정", adminOnly: true },
];

export function AppNav({ role, isCustomer }: { role: Role; isCustomer: boolean }) {
  const pathname = usePathname();
  return (
    <nav className="border-t border-white/10">
      <div className="max-w-7xl mx-auto px-2 sm:px-3 flex gap-0.5 overflow-x-auto text-sm py-1.5 [scrollbar-width:none]">
        {ITEMS.filter((i) => !(i.adminOnly && role !== "HQ_ADMIN") && !(i.staffOnly && isCustomer)).map((i) => {
          const active = i.href === "/" ? pathname === "/" : pathname.startsWith(i.href);
          return (
            <Link
              key={i.href}
              href={i.href}
              className={`px-3 py-1.5 rounded-full whitespace-nowrap transition ${active ? "bg-white/15 text-white font-semibold shadow-inner" : "text-white/75 hover:text-white hover:bg-white/10"}`}
            >
              {i.label}
              {isCustomer && i.href === "/tasks" ? <span className="ml-1 text-[10px] opacity-70">조회</span> : null}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
