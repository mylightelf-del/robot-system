"use client";

import { useState } from "react";
import { completePmAction, setPmOverrideAction, setPmSettingsAction } from "@/app/actions";
import { btn, ResultLine, useAction } from "./ActionButton";

type Row = { id: string; siteName: string; robotName: string; item: string; dueAt: string; doneAt: string | null; doneByName: string | null; note: string | null; checklist: { label: string; ok: boolean }[]; status: "OVERDUE" | "DUE" | "DONE" };
const fmt = (iso: string) => new Date(iso).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", weekday: "short" });
const STATUS = { OVERDUE: { t: "지연", c: "bg-red-100 text-red-800" }, DUE: { t: "예정", c: "bg-amber-50 text-amber-800" }, DONE: { t: "완료", c: "bg-emerald-50 text-emerald-800" } } as const;

export function PmRow({ row, canEdit }: { row: Row; canEdit: boolean }) {
  const [open, setOpen] = useState(false);
  const [checked, setChecked] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const { pending, result, run } = useAction();
  const st = STATUS[row.status];
  return (
    <tr className="border-t align-top">
      <td className="py-1.5 pr-2"><span className={`text-xs px-1.5 py-0.5 rounded ${st.c}`}>{st.t}</span></td>
      <td className="py-1.5 pr-2 text-xs">{row.siteName}<div className="font-medium text-sm">{row.robotName}</div></td>
      <td className="py-1.5 pr-2">{row.item}{row.note && !row.doneAt ? <div className="text-xs text-slate-500">{row.note}</div> : null}</td>
      <td className="py-1.5 pr-2 text-xs whitespace-nowrap">{row.doneAt ? `완료 ${fmt(row.doneAt)}` : `예정 ${fmt(row.dueAt)}`}</td>
      <td className="py-1.5">
        {row.doneAt ? (
          <div className="text-xs text-slate-600">
            {row.doneByName ?? ""} · {row.note}
            {row.checklist.some((c) => !c.ok) ? <div className="text-red-700">이상: {row.checklist.filter((c) => !c.ok).map((c) => c.label).join(", ")}</div> : null}
          </div>
        ) : canEdit ? (
          !open ? (
            <button type="button" className={btn.small} onClick={() => setOpen(true)}>완료 기록</button>
          ) : (
            <div className="space-y-1 text-xs min-w-[16rem]">
              {row.checklist.map((c) => (
                <label key={c.label} className="flex gap-1 items-start">
                  <input type="checkbox" checked={checked.includes(c.label)} onChange={(e) => setChecked(e.target.checked ? [...checked, c.label] : checked.filter((x) => x !== c.label))} />
                  <span>{c.label}</span>
                </label>
              ))}
              {row.checklist.length ? (
                <button type="button" className="underline text-slate-500" onClick={() => setChecked(row.checklist.map((c) => c.label))}>모두 이상 없음</button>
              ) : null}
              <textarea className="border rounded px-1 py-0.5 w-full" rows={2} placeholder="메모(체크 안 한 항목은 사유·이상 내용 필수)" value={note} onChange={(e) => setNote(e.target.value)} />
              <div className="flex gap-1">
                <button type="button" className={btn.small} disabled={pending} onClick={() => run(() => completePmAction(row.id, checked, note))}>완료 저장</button>
                <button type="button" className={btn.small} onClick={() => setOpen(false)}>닫기</button>
              </div>
              <ResultLine result={result} />
            </div>
          )
        ) : null}
      </td>
    </tr>
  );
}

type PlanRow = { robotId: string; robotName: string; siteName: string; model: string; plan: { stage: "WEEKLY" | "MONTHLY" | "QUARTERLY"; label: string; intervalDays: number; enabled: boolean }[] };
export function PlanTable({ rows }: { rows: PlanRow[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-slate-500">
            <th className="pr-2">사업장·로봇</th>
            <th className="pr-2">주간</th>
            <th className="pr-2">월간</th>
            <th className="pr-2">제조사 정기</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.robotId} className="border-t">
              <td className="py-1 pr-2 text-xs">{r.siteName}<div className="text-sm">{r.robotName} <span className="text-slate-400">{r.model}</span></div></td>
              {r.plan.map((p) => (
                <td key={p.stage} className="py-1 pr-2"><PlanCell robotId={r.robotId} p={p} /></td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function PlanCell({ robotId, p }: { robotId: string; p: PlanRow["plan"][number] }) {
  const [days, setDays] = useState(String(p.intervalDays));
  const { pending, result, run } = useAction();
  return (
    <span className="inline-flex flex-col text-xs">
      <span className="inline-flex items-center gap-1">
        <input type="checkbox" checked={p.enabled} disabled={pending} onChange={(e) => run(() => setPmOverrideAction(robotId, p.stage, e.target.checked, Number(days) || null))} />
        <input className="border rounded px-1 w-12" value={days} onChange={(e) => setDays(e.target.value)} onBlur={() => Number(days) !== p.intervalDays && run(() => setPmOverrideAction(robotId, p.stage, p.enabled, Number(days) || null))} />일
      </span>
      {result && !result.ok ? <ResultLine result={result} /> : null}
    </span>
  );
}

type Settings = { grace: Record<"WEEKLY" | "MONTHLY" | "QUARTERLY" | "CONSUMABLE", number>; consumablePct: number; horizonDays: number };
export function PmSettingsForm({ initial }: { initial: Settings }) {
  const [s, setS] = useState(initial);
  const { pending, result, run } = useAction();
  const n = "border rounded px-1 w-14";
  return (
    <div className="flex flex-wrap gap-3 items-end text-xs">
      {(["WEEKLY", "MONTHLY", "QUARTERLY", "CONSUMABLE"] as const).map((k) => (
        <label key={k}>
          {({ WEEKLY: "주간", MONTHLY: "월간", QUARTERLY: "제조사 정기", CONSUMABLE: "소모품" } as const)[k]} 지연 +일
          <input className={`${n} block`} type="number" value={s.grace[k]} onChange={(e) => setS({ ...s, grace: { ...s.grace, [k]: Number(e.target.value) } })} />
        </label>
      ))}
      <label>소모품 기준 %<input className={`${n} block`} type="number" value={s.consumablePct} onChange={(e) => setS({ ...s, consumablePct: Number(e.target.value) })} /></label>
      <label>미리 만들 기간(일)<input className={`${n} block`} type="number" value={s.horizonDays} onChange={(e) => setS({ ...s, horizonDays: Number(e.target.value) })} /></label>
      <button type="button" className={btn.small} disabled={pending} onClick={() => run(() => setPmSettingsAction(s))}>기준 저장</button>
      <ResultLine result={result} />
    </div>
  );
}
