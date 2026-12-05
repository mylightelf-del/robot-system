"use client";

import { useState } from "react";
import { followupCloseAction, followupModeAction, followupReplyAction, followupSettingsAction, followupShadowRunAction } from "@/app/actions";
import { btn, ResultLine, useAction } from "./ActionButton";

type Mode = "off" | "shadow" | "draft" | "send";
const MODES: { v: Mode; label: string; hint: string }[] = [
  { v: "off", label: "끔", hint: "돌지 않음" },
  { v: "shadow", label: "모의 실행", hint: "수집·판정 결과만 이 화면에(메일·Teams 없음)" },
  { v: "draft", label: "초안만", hint: "Teams 게시 + Gmail 임시보관함 초안(사람이 보냄)" },
  { v: "send", label: "자동 발송", hint: "Teams 게시 + 정해진 양식으로 자동 발송" },
];

export function ModeSwitch({ mode }: { mode: Mode }) {
  const { pending, result, run } = useAction();
  return (
    <div>
      <div className="flex flex-wrap gap-2">
        {MODES.map((m) => (
          <button
            key={m.v}
            type="button"
            title={m.hint}
            disabled={pending || m.v === mode}
            className={m.v === mode ? btn.primary : btn.secondary}
            onClick={() => {
              if (m.v === "send" && !confirm("자동 발송으로 바꾸면 07·14·16시에 로봇사·현장 담당자에게 메일이 바로 나갑니다. 클라우드 예약 작업을 끈 뒤에 켜 주세요. 바꿀까요?")) return;
              run(() => followupModeAction(m.v));
            }}
          >
            {m.label}
          </button>
        ))}
      </div>
      <div className="text-xs text-slate-500 mt-1">{MODES.find((m) => m.v === mode)?.hint}</div>
      <ResultLine result={result} />
    </div>
  );
}

export function ShadowRunButtons() {
  const { pending, result, run } = useAction();
  return (
    <div>
      <div className="flex flex-wrap gap-2">
        {(["morning", "midday", "evening"] as const).map((s) => (
          <button key={s} type="button" className={btn.small} disabled={pending} onClick={() => run(() => followupShadowRunAction(s))}>
            {({ morning: "07시", midday: "14시", evening: "16시" } as const)[s]} 모의 실행
          </button>
        ))}
      </div>
      <div className="text-xs text-slate-500 mt-1">메일·Teams 없이 지금 데이터로 돌려 아래 「실행 기록」에 결과를 남깁니다.</div>
      <ResultLine result={result} />
    </div>
  );
}

export function IssueRow({ issue }: { issue: { id: string; site: string; zone: string; robot: string; title: string; status: string; first: string; count: number; cause?: string; action: string; eta: string; ask: string; age: number; overdue: boolean } }) {
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ status: "조치예정", cause: issue.cause ?? "", action: issue.action ?? "", eta: issue.eta ?? "" });
  const { pending, result, run } = useAction();
  return (
    <tr className="border-t align-top">
      <td className="py-1.5 pr-2 font-mono text-xs">{issue.id}</td>
      <td className="py-1.5 pr-2">
        <div className="text-xs text-slate-500">{issue.site} {`${issue.zone} ${issue.robot}`.trim()}</div>
        <div>{issue.title}</div>
        <div className="text-xs text-slate-500">처음 {issue.first}{issue.count > 1 ? ` · 재발생 ${issue.count}일` : ""} · <span className={issue.overdue ? "text-red-700 font-medium" : ""}>{issue.age}일째</span></div>
        <div className="text-xs text-slate-500">AS 요청: {issue.ask}</div>
      </td>
      <td className="py-1.5 pr-2 text-xs">
        <div className="font-medium">{issue.status}</div>
        {issue.cause ? <div>원인: {issue.cause}</div> : null}
        {issue.action ? <div>조치: {issue.action}</div> : null}
        {issue.eta ? <div>완료(예정): {issue.eta}</div> : null}
      </td>
      <td className="py-1.5">
        {!open ? (
          <button type="button" className={btn.small} onClick={() => setOpen(true)}>회신 입력·종결</button>
        ) : (
          <div className="space-y-1 text-xs min-w-[16rem]">
            <select className="border rounded px-1 py-0.5 w-full" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
              <option>조치완료</option>
              <option>조치예정</option>
              <option>원인확인중</option>
            </select>
            <input className="border rounded px-1 py-0.5 w-full" placeholder="원인(회신에 없으면 비움)" value={f.cause} onChange={(e) => setF({ ...f, cause: e.target.value })} />
            <input className="border rounded px-1 py-0.5 w-full" placeholder="조치 내용" value={f.action} onChange={(e) => setF({ ...f, action: e.target.value })} />
            <input className="border rounded px-1 py-0.5 w-24" placeholder="MM/DD" value={f.eta} onChange={(e) => setF({ ...f, eta: e.target.value })} />
            <div className="flex gap-1">
              <button type="button" className={btn.small} disabled={pending} onClick={() => run(() => followupReplyAction({ issueId: issue.id, ...f }))}>저장(16시 반영)</button>
              <button
                type="button"
                className={btn.small}
                disabled={pending}
                onClick={() => {
                  const reason = prompt("종결 사유(예: 운영상 문제 — 문의 불필요)");
                  if (reason) run(() => followupCloseAction(issue.id, reason));
                }}
              >
                종결
              </button>
              <button type="button" className={btn.small} onClick={() => setOpen(false)}>닫기</button>
            </div>
            <ResultLine result={result} />
          </div>
        )}
      </td>
    </tr>
  );
}

type SettingsView = { escalateDays: number; escalateTo: string; weekly: boolean; vendors: { key: string; name: string; to: string; greet: string; label: string }[]; sites: { name: string; key: string; to: string; greet: string }[]; siteNames: string[]; sign: string; senderIntro: string; alertTo: string; times: Record<"morning" | "midday" | "evening", string> };

export function SettingsForm({ initial }: { initial: SettingsView }) {
  const [v, setV] = useState(initial);
  const { pending, result, run } = useAction();
  const inp = "border rounded px-1.5 py-1 text-sm w-full";
  const sites = [...v.sites, ...(v.sites.length < v.siteNames.length ? [{ name: "", key: "", to: "", greet: "" }] : [])];
  return (
    <div className="space-y-3 text-sm">
      <div>
        <div className="font-medium mb-1">로봇사(문의 메일)</div>
        {v.vendors.map((x, i) => (
          <div key={x.key} className="grid sm:grid-cols-[10rem_1fr_10rem] gap-1 mb-1 items-center">
            <span className="text-xs">{x.name}</span>
            <input className={inp} placeholder="받는 사람 메일(여럿은 쉼표)" value={x.to} onChange={(e) => setV({ ...v, vendors: v.vendors.map((y, j) => (j === i ? { ...y, to: e.target.value } : y)) })} />
            <input className={inp} placeholder="인사말(예: ○○○ 님)" value={x.greet} onChange={(e) => setV({ ...v, vendors: v.vendors.map((y, j) => (j === i ? { ...y, greet: e.target.value } : y)) })} />
          </div>
        ))}
      </div>
      <div>
        <div className="font-medium mb-1">현장 담당자(자기 현장 결과 메일)</div>
        {sites.map((x, i) => (
          <div key={i} className="grid sm:grid-cols-[10rem_1fr_10rem] gap-1 mb-1 items-center">
            <select className={inp} value={x.name} onChange={(e) => setV({ ...v, sites: upd(v.sites, i, { ...x, name: e.target.value }) })}>
              <option value="">(현장 선택 — 비우면 삭제)</option>
              {v.siteNames.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
            <input className={inp} placeholder="담당자 메일" value={x.to} onChange={(e) => setV({ ...v, sites: upd(v.sites, i, { ...x, to: e.target.value }) })} />
            <input className={inp} placeholder="인사말(예: ○○○ 대리님)" value={x.greet} onChange={(e) => setV({ ...v, sites: upd(v.sites, i, { ...x, greet: e.target.value }) })} />
          </div>
        ))}
      </div>
      <div className="grid sm:grid-cols-3 gap-2">
        <label className="text-xs">보내는 사람(인사말 「…입니다」 앞)<input className={inp} value={v.senderIntro} onChange={(e) => setV({ ...v, senderIntro: e.target.value })} /></label>
        <label className="text-xs">서명<input className={inp} value={v.sign} onChange={(e) => setV({ ...v, sign: e.target.value })} /></label>
        <label className="text-xs">Teams 실패 시 보고받을 메일<input className={inp} value={v.alertTo} onChange={(e) => setV({ ...v, alertTo: e.target.value })} /></label>
      </div>
      <div className="grid sm:grid-cols-[12rem_1fr] gap-2 items-start">
        <label className="text-xs">
          미조치 알림 기준(일)
          <input className={inp} type="number" min={1} max={30} value={v.escalateDays} onChange={(e) => setV({ ...v, escalateDays: Number(e.target.value) })} />
          <span className="flex items-center gap-1 mt-2">
            <input type="checkbox" checked={v.weekly} onChange={(e) => setV({ ...v, weekly: e.target.checked })} /> 금요일 16시 주간 정리 게시
          </span>
        </label>
        <label className="text-xs">
          미조치 알림 받는 사람(한 줄에 한 명 — 회사 메일 주소면 Teams 개인 알림, 「메일:주소」면 메일)
          <textarea className={inp} rows={3} value={v.escalateTo} onChange={(e) => setV({ ...v, escalateTo: e.target.value })} />
        </label>
      </div>
      <div className="flex flex-wrap gap-2 text-xs items-center">
        실행 시각(월~금):
        {(["morning", "midday", "evening"] as const).map((k) => (
          <input key={k} className="border rounded px-1 py-0.5 w-16" value={v.times[k]} onChange={(e) => setV({ ...v, times: { ...v.times, [k]: e.target.value } })} />
        ))}
      </div>
      <button
        type="button"
        className={btn.primary}
        disabled={pending}
        onClick={() => run(() => followupSettingsAction({ vendors: Object.fromEntries(v.vendors.map((x) => [x.key, { to: x.to, greet: x.greet }])), sites: v.sites, sign: v.sign, senderIntro: v.senderIntro, alertTo: v.alertTo, times: v.times, escalateDays: v.escalateDays, escalateTo: v.escalateTo, weekly: v.weekly }))}
      >
        저장
      </button>
      <ResultLine result={result} />
    </div>
  );
}
function upd<T>(arr: T[], i: number, x: T): T[] {
  const out = [...arr];
  out[i] = x;
  return out;
}
