"use client";

import { useState } from "react";
import { followupRunNowAction, followupSecretAction, followupSectionAction, followupShadowRunAction, followupTestConnAction, followupTestSendAction } from "@/app/actions";
import { btn, ResultLine, useAction } from "./ActionButton";

type Stage = "morning" | "midday" | "evening";
type Mode = "off" | "shadow" | "draft" | "send";
const STAGES: [Stage, string][] = [["morning", "07시 리포트"], ["midday", "14시 중간 경과"], ["evening", "16시 처리 결과"]];
const MODE_LABEL: Record<Mode, string> = { off: "끔", shadow: "모의", draft: "초안만", send: "자동 발송" };
const DAYS = ["월", "화", "수", "목", "금", "토", "일"];
const inp = "border rounded px-1.5 py-1 text-sm w-full";
const small = "border rounded px-1 py-0.5 text-xs";

function SaveBar({ onSave, pending, result }: { onSave: () => void; pending: boolean; result: Parameters<typeof ResultLine>[0]["result"] }) {
  return (
    <div className="flex items-center gap-2 mt-3">
      <button type="button" className={btn.primary} disabled={pending} onClick={onSave}>저장</button>
      <ResultLine result={result} />
    </div>
  );
}
const lines = (a: string[] | undefined) => (a ?? []).join(", ");

// ------------------------------------------------------------------ A. 운영
export function OpsCard({ initial }: { initial: { mode: Mode; stageModes: Partial<Record<Stage, Mode>>; stageEnabled: Partial<Record<Stage, boolean>>; times: Record<Stage, string>; days: number[]; holidays: string[] } }) {
  const [v, setV] = useState({ ...initial, holidays: initial.holidays.join("\n") });
  const { pending, result, run } = useAction();
  const act = useAction();
  return (
    <div className="space-y-3 text-sm">
      <label className="block">
        기본 모드
        <select className={inp} value={v.mode} onChange={(e) => setV({ ...v, mode: e.target.value as Mode })}>
          {(Object.keys(MODE_LABEL) as Mode[]).map((m) => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}
        </select>
      </label>
      <table className="w-full text-xs">
        <thead><tr className="text-left text-slate-500"><th>단계</th><th>실행</th><th>시각</th><th>모드</th></tr></thead>
        <tbody>
          {STAGES.map(([st, label]) => (
            <tr key={st} className="border-t">
              <td className="py-1">{label}</td>
              <td><input type="checkbox" checked={v.stageEnabled[st] !== false} onChange={(e) => setV({ ...v, stageEnabled: { ...v.stageEnabled, [st]: e.target.checked } })} /></td>
              <td><input className={`${small} w-16`} value={v.times[st]} onChange={(e) => setV({ ...v, times: { ...v.times, [st]: e.target.value } })} /></td>
              <td>
                <select className={small} value={v.stageModes[st] ?? "same"} onChange={(e) => setV({ ...v, stageModes: { ...v.stageModes, [st]: e.target.value === "same" ? undefined : (e.target.value as Mode) } })}>
                  <option value="same">기본 모드와 같게</option>
                  {(Object.keys(MODE_LABEL) as Mode[]).map((m) => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="text-xs">
        실행 요일:{" "}
        {DAYS.map((d, i) => (
          <label key={d} className="mr-2"><input type="checkbox" checked={v.days.includes(i)} onChange={(e) => setV({ ...v, days: e.target.checked ? [...v.days, i] : v.days.filter((x) => x !== i) })} /> {d}</label>
        ))}
      </div>
      <label className="block text-xs">
        쉬는 날(공휴일·회사 휴무, 한 줄에 YYYY-MM-DD) — 그날은 건너뛰고 다음 실행일 07시에 묶어서 보고
        <textarea className={inp} rows={3} value={v.holidays} onChange={(e) => setV({ ...v, holidays: e.target.value })} />
      </label>
      <SaveBar pending={pending} result={result} onSave={() => {
        if (v.mode === "send" && initial.mode !== "send" && !confirm("자동 발송으로 바꾸면 정해진 시각에 로봇사·현장 담당자에게 메일이 바로 나갑니다. 클라우드 예약 작업을 끈 뒤에 저장하세요.")) return;
        run(() => followupSectionAction("ops", { ...v, holidays: v.holidays }));
      }} />
      <div className="border-t pt-2 space-y-1">
        <div className="text-xs text-slate-500">지금 돌리기</div>
        {STAGES.map(([st, label]) => (
          <div key={st} className="flex flex-wrap gap-1 items-center text-xs">
            <span className="w-28">{label}</span>
            <button type="button" className={btn.small} disabled={act.pending} onClick={() => act.run(() => followupShadowRunAction(st))}>모의 실행(미리보기)</button>
            <button type="button" className={btn.small} disabled={act.pending} onClick={() => act.run(() => followupTestSendAction(st))}>나에게 시험 발송</button>
            <button type="button" className={btn.small} disabled={act.pending} onClick={async () => {
              if (!confirm(`${label}을(를) 지금 실제로 실행합니다(설정 모드대로 메일·Teams). 계속할까요?`)) return;
              act.run(async () => {
                const r = await followupRunNowAction(st, false);
                if (!r.ok && r.error.includes("이미 실행") && confirm(r.error)) return followupRunNowAction(st, true);
                return r;
              });
            }}>지금 실제 실행</button>
          </div>
        ))}
        <ResultLine result={act.result} />
        <div className="text-xs text-slate-500">모의 실행 결과·메일 본문은 「현황」 탭 실행 기록에서 봅니다. 시험 발송은 내 계정 메일로만 갑니다.</div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ B. 로봇 표
type Row = [string, string, string, "pudu" | "cz" | "bib", Record<string, string | number>, { excluded?: boolean; excludeFrom?: string; excludeTo?: string }?];
export function RowsCard({ initial, puduRobots }: { initial: Row[]; puduRobots: string[] }) {
  const [rows, setRows] = useState<Row[]>(initial);
  const { pending, result, run } = useAction();
  const set = (i: number, r: Row) => setRows(rows.map((x, j) => (j === i ? r : x)));
  const move = (i: number, d: number) => {
    const j = i + d;
    if (j < 0 || j >= rows.length) return;
    const n = [...rows];
    [n[i], n[j]] = [n[j], n[i]];
    setRows(n);
  };
  return (
    <div className="text-xs">
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead><tr className="text-left text-slate-500"><th>현장</th><th>구역</th><th>로봇 표기</th><th>데이터</th><th>연결 대상</th><th>제외</th><th /></tr></thead>
          <tbody>
            {rows.map((r, i) => {
              const [site, zone, robot, src, id, o = {}] = r;
              return (
                <tr key={i} className="border-t align-top">
                  <td><input className={`${small} w-28`} value={site} onChange={(e) => set(i, [e.target.value, zone, robot, src, id, o])} /></td>
                  <td><input className={`${small} w-20`} value={zone} onChange={(e) => set(i, [site, e.target.value, robot, src, id, o])} /></td>
                  <td><input className={`${small} w-28`} value={robot} onChange={(e) => set(i, [site, zone, e.target.value, src, id, o])} /></td>
                  <td>
                    <select className={small} value={src} onChange={(e) => set(i, [site, zone, robot, e.target.value as Row[3], {}, o])}>
                      <option value="pudu">PUDU(Wide One)</option>
                      <option value="cz">CENOBOT(CZ)</option>
                      <option value="bib">BIB</option>
                    </select>
                  </td>
                  <td>
                    {src === "pudu" ? (
                      <select className={small} value={String(id.name ?? "")} onChange={(e) => set(i, [site, zone, robot, src, { name: e.target.value }, o])}>
                        <option value="">(Wide One 로봇 선택)</option>
                        {[...new Set([String(id.name ?? ""), ...puduRobots])].filter(Boolean).map((n) => <option key={n}>{n}</option>)}
                      </select>
                    ) : src === "cz" ? (
                      <span className="inline-flex gap-1">
                        <input className={`${small} w-36`} placeholder="장비 ID" value={String(id.deviceId ?? "")} onChange={(e) => set(i, [site, zone, robot, src, { ...id, deviceId: e.target.value }, o])} />
                        <input className={`${small} w-20`} placeholder="번호판" value={String(id.plate ?? "")} onChange={(e) => set(i, [site, zone, robot, src, { ...id, plate: e.target.value }, o])} />
                      </span>
                    ) : (
                      <span className="inline-flex gap-1">
                        <input className={`${small} w-24`} placeholder="표기 이름(예: CG_1)" value={String(id.deviceName ?? "")} onChange={(e) => set(i, [site, zone, robot, src, { ...id, deviceName: e.target.value }, o])} />
                        <input className={`${small} w-36`} placeholder="일련번호(SN)" title="BIB 앱의 기기 일련번호. 있으면 이름 대신 이것으로 찾습니다(앱에서 이름을 바꿔도 안전)." value={String(id.deviceSn ?? "")} onChange={(e) => set(i, [site, zone, robot, src, { ...id, deviceSn: e.target.value }, o])} />
                      </span>
                    )}
                  </td>
                  <td>
                    <label className="block"><input type="checkbox" checked={!!o.excluded} onChange={(e) => set(i, [site, zone, robot, src, id, { ...o, excluded: e.target.checked }])} /> 리포트 제외</label>
                    <span className="inline-flex gap-1">
                      <input className={`${small} w-24`} placeholder="기간 시작" value={o.excludeFrom ?? ""} onChange={(e) => set(i, [site, zone, robot, src, id, { ...o, excludeFrom: e.target.value }])} />
                      <input className={`${small} w-24`} placeholder="기간 끝" value={o.excludeTo ?? ""} onChange={(e) => set(i, [site, zone, robot, src, id, { ...o, excludeTo: e.target.value }])} />
                    </span>
                  </td>
                  <td className="whitespace-nowrap">
                    <button type="button" className={btn.small} onClick={() => move(i, -1)}>↑</button>
                    <button type="button" className={btn.small} onClick={() => move(i, 1)}>↓</button>
                    <button type="button" className={btn.small} onClick={() => setRows(rows.filter((_, j) => j !== i))}>삭제</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <button type="button" className={`${btn.small} mt-2`} onClick={() => setRows([...rows, ["", "", "", "pudu", {}]])}>행 추가</button>
      <div className="text-slate-500 mt-1">표 순서대로 Teams 표·메일에 나옵니다. 제외 기간(YYYY-MM-DD)과 겹치는 보고에서는 그 행을 빼고(운행 기록 없음으로 보지 않음), 「리포트 제외」는 늘 뺍니다. 현장 이름을 바꾸면 현장 담당자 연결도 따라 바뀝니다.</div>
      <SaveBar pending={pending} result={result} onSave={() => run(() => followupSectionAction("rows", { rows }))} />
    </div>
  );
}

// ------------------------------------------------------------------ C. 로봇사
type Vendor = { name: string; label: string; to: string[]; cc?: string[]; greet: string; enabled?: boolean; replyDomains?: string[] };
export function VendorsCard({ initial, subjectPrefix }: { initial: Record<string, Vendor>; subjectPrefix: string }) {
  const [v, setV] = useState(Object.fromEntries(Object.entries(initial).map(([k, x]) => [k, { ...x, to: lines(x.to), cc: lines(x.cc), replyDomains: lines(x.replyDomains), enabled: x.enabled !== false }])));
  const [prefix, setPrefix] = useState(subjectPrefix);
  const { pending, result, run } = useAction();
  return (
    <div className="space-y-3 text-sm">
      {Object.entries(v).map(([k, x]) => (
        <div key={k} className="border rounded p-2 space-y-1">
          <label className="text-xs flex gap-1 items-center"><input type="checkbox" checked={x.enabled} onChange={(e) => setV({ ...v, [k]: { ...x, enabled: e.target.checked } })} /> 문의 메일 보내기(끄면 표에만 표시)</label>
          <div className="grid sm:grid-cols-2 gap-1">
            <label className="text-xs">표시 이름<input className={inp} value={x.name} onChange={(e) => setV({ ...v, [k]: { ...x, name: e.target.value } })} /></label>
            <label className="text-xs">메일 제목의 로봇 이름<input className={inp} value={x.label} onChange={(e) => setV({ ...v, [k]: { ...x, label: e.target.value } })} /></label>
            <label className="text-xs">받는 사람(쉼표로 여럿)<input className={inp} value={x.to} onChange={(e) => setV({ ...v, [k]: { ...x, to: e.target.value } })} /></label>
            <label className="text-xs">참조(CC)<input className={inp} value={x.cc} onChange={(e) => setV({ ...v, [k]: { ...x, cc: e.target.value } })} /></label>
            <label className="text-xs">인사말(예: ○○○ 님)<input className={inp} value={x.greet} onChange={(e) => setV({ ...v, [k]: { ...x, greet: e.target.value } })} /></label>
            <label className="text-xs">회신으로 인정할 도메인 추가(예: rhinos.ai)<input className={inp} value={x.replyDomains} onChange={(e) => setV({ ...v, [k]: { ...x, replyDomains: e.target.value } })} /></label>
          </div>
        </div>
      ))}
      <label className="text-xs block">문의 메일 제목 앞머리<input className={inp} value={prefix} onChange={(e) => setPrefix(e.target.value)} /></label>
      <SaveBar pending={pending} result={result} onSave={() => run(() => followupSectionAction("vendors", { vendors: v, subjectPrefix: prefix }))} />
    </div>
  );
}

// ------------------------------------------------------------------ D. 현장 담당자
type Site = { name: string; key: string; to: string[]; cc?: string[]; greet: string; morning?: boolean; evening?: boolean };
export function SitesCard({ initial, siteNames, siteSubject }: { initial: Site[]; siteNames: string[]; siteSubject: string }) {
  const [list, setList] = useState(initial.map((s) => ({ ...s, to: lines(s.to), cc: lines(s.cc), morning: s.morning !== false, evening: s.evening !== false })));
  const [subject, setSubject] = useState(siteSubject);
  const { pending, result, run } = useAction();
  const set = (i: number, x: (typeof list)[number]) => setList(list.map((y, j) => (j === i ? x : y)));
  return (
    <div className="space-y-2 text-sm">
      {list.map((s, i) => (
        <div key={i} className="border rounded p-2 grid sm:grid-cols-2 gap-1">
          <label className="text-xs">현장
            <select className={inp} value={s.name} onChange={(e) => set(i, { ...s, name: e.target.value })}>
              <option value="">(비우면 삭제)</option>
              {[...new Set([s.name, ...siteNames])].filter(Boolean).map((n) => <option key={n}>{n}</option>)}
            </select>
          </label>
          <label className="text-xs">인사말(예: ○○○ 대리님)<input className={inp} value={s.greet} onChange={(e) => set(i, { ...s, greet: e.target.value })} /></label>
          <label className="text-xs">받는 사람<input className={inp} value={s.to} onChange={(e) => set(i, { ...s, to: e.target.value })} /></label>
          <label className="text-xs">참조(CC, 예: 상급자)<input className={inp} value={s.cc} onChange={(e) => set(i, { ...s, cc: e.target.value })} /></label>
          <span className="text-xs">
            <label className="mr-3"><input type="checkbox" checked={s.morning} onChange={(e) => set(i, { ...s, morning: e.target.checked })} /> 07시 특이사항 메일</label>
            <label><input type="checkbox" checked={s.evening} onChange={(e) => set(i, { ...s, evening: e.target.checked })} /> 16시 처리 결과 메일</label>
          </span>
        </div>
      ))}
      <button type="button" className={btn.small} onClick={() => setList([...list, { name: "", key: "", to: "", cc: "", greet: "", morning: true, evening: true }])}>현장 담당자 추가</button>
      <label className="text-xs block">현장 메일 제목 앞머리<input className={inp} value={subject} onChange={(e) => setSubject(e.target.value)} /></label>
      <SaveBar pending={pending} result={result} onSave={() => run(() => followupSectionAction("sites", { sites: list, siteSubject: subject }))} />
    </div>
  );
}

// ------------------------------------------------------------------ E. 판정 기준
type Judge = { opsKeywords: string[]; noRunDays: Record<string, number[]>; nearOpsMinutes: number; bibTaskFailFault: boolean; czStopMessageFault: boolean; puduShowIncomplete: boolean };
export function JudgeCard({ initial, closeAfterDays, defaults }: { initial: Judge; closeAfterDays: number; defaults: Judge }) {
  const [j, setJ] = useState({ ...initial, opsKeywords: initial.opsKeywords.join("\n") });
  const [close, setClose] = useState(closeAfterDays);
  const { pending, result, run } = useAction();
  return (
    <div className="space-y-2 text-sm">
      <label className="block text-xs">
        「운영」으로 보는 단어(한 줄에 하나 — 이 단어가 들어간 경보·사유는 로봇사 문의 대상이 아님)
        <textarea className={inp} rows={6} value={j.opsKeywords} onChange={(e) => setJ({ ...j, opsKeywords: e.target.value })} />
        <button type="button" className="underline text-slate-500" onClick={() => setJ({ ...j, opsKeywords: defaults.opsKeywords.join("\n") })}>기본 단어로</button>
      </label>
      <div className="text-xs">
        정기 휴무(이날만 기간이면 「운행 기록 없음」으로 보지 않음)
        {(["bib", "cz", "pudu"] as const).map((k) => (
          <div key={k}>
            <span className="inline-block w-16">{k.toUpperCase()}</span>
            {DAYS.map((d, i) => (
              <label key={d} className="mr-2"><input type="checkbox" checked={(j.noRunDays[k] ?? []).includes(i)} onChange={(e) => setJ({ ...j, noRunDays: { ...j.noRunDays, [k]: e.target.checked ? [...(j.noRunDays[k] ?? []), i] : (j.noRunDays[k] ?? []).filter((x) => x !== i) } })} /> {d}</label>
            ))}
          </div>
        ))}
      </div>
      <div className="grid sm:grid-cols-2 gap-1 text-xs">
        <label>원인 불명 이상을 운영으로 보는 시간 차(분)<input className={inp} type="number" value={j.nearOpsMinutes} onChange={(e) => setJ({ ...j, nearOpsMinutes: Number(e.target.value) })} /></label>
        <label>조치완료 뒤 며칠 재발생 없으면 종결<input className={inp} type="number" value={close} onChange={(e) => setClose(Number(e.target.value))} /></label>
      </div>
      <div className="text-xs space-y-0.5">
        <label className="block"><input type="checkbox" checked={j.bibTaskFailFault} onChange={(e) => setJ({ ...j, bibTaskFailFault: e.target.checked })} /> BIB 경보 없는 작업 실패·부분 성공을 고장(문의)으로</label>
        <label className="block"><input type="checkbox" checked={j.czStopMessageFault} onChange={(e) => setJ({ ...j, czStopMessageFault: e.target.checked })} /> CZ 수동 중지라도 고장 메시지가 남으면 고장(문의)으로</label>
        <label className="block"><input type="checkbox" checked={j.puduShowIncomplete} onChange={(e) => setJ({ ...j, puduShowIncomplete: e.target.checked })} /> PUDU 작업 중단(완료율 미달)을 표에 (운영)으로 표시</label>
      </div>
      <SaveBar pending={pending} result={result} onSave={() => run(() => followupSectionAction("judge", { ...j, closeAfterDays: close }))} />
    </div>
  );
}

// ------------------------------------------------------------------ F. 메일 양식
type Templates = { vendorAsk: string; reAsk: string; siteMorning: string; siteEvening: string };
const TPL_LABEL: Record<keyof Templates, string> = { vendorAsk: "로봇사 문의(07시)", reAsk: "로봇사 재문의(14시)", siteMorning: "현장 특이사항(07시)", siteEvening: "현장 처리 결과(16시)" };
export function MailCard({ initial, defaults, vars }: { initial: { templates: Templates; senderIntro: string; sign: string; reAsk: { enabled: boolean; max: number | null } }; defaults: Templates; vars: string[] }) {
  const [v, setV] = useState({ ...initial, reAskMax: initial.reAsk.max === null ? "" : String(initial.reAsk.max), reAskEnabled: initial.reAsk.enabled });
  const { pending, result, run } = useAction();
  return (
    <div className="space-y-2 text-sm">
      <div className="grid sm:grid-cols-2 gap-1 text-xs">
        <label>보내는 사람(「…입니다」 앞)<input className={inp} value={v.senderIntro} onChange={(e) => setV({ ...v, senderIntro: e.target.value })} /></label>
        <label>서명<input className={inp} value={v.sign} onChange={(e) => setV({ ...v, sign: e.target.value })} /></label>
      </div>
      <div className="text-xs text-slate-500">자리표시자: {vars.map((x) => `{${x}}`).join(" ")} — {"{목록}"}은 꼭 넣어야 합니다.</div>
      {(Object.keys(TPL_LABEL) as (keyof Templates)[]).map((k) => (
        <label key={k} className="block text-xs">
          {TPL_LABEL[k]} <button type="button" className="underline text-slate-500 ml-1" onClick={() => setV({ ...v, templates: { ...v.templates, [k]: defaults[k] } })}>기본 문구로</button>
          <textarea className={`${inp} font-mono`} rows={7} value={v.templates[k]} onChange={(e) => setV({ ...v, templates: { ...v.templates, [k]: e.target.value } })} />
        </label>
      ))}
      <div className="text-xs flex flex-wrap gap-3 items-center">
        <label><input type="checkbox" checked={v.reAskEnabled} onChange={(e) => setV({ ...v, reAskEnabled: e.target.checked })} /> 14시 미회신 재문의 보내기</label>
        <label>재문의 최대 횟수(비우면 제한 없음) <input className={`${small} w-14`} value={v.reAskMax} onChange={(e) => setV({ ...v, reAskMax: e.target.value })} /></label>
      </div>
      <SaveBar pending={pending} result={result} onSave={() => run(() => followupSectionAction("mail", { templates: v.templates, senderIntro: v.senderIntro, sign: v.sign, reAskEnabled: v.reAskEnabled, reAskMax: v.reAskMax }))} />
    </div>
  );
}

// ------------------------------------------------------------------ G. 알림
type Level = { days: number; to: { channel: "TEAMS" | "EMAIL"; address: string }[] };
export function AlertsCard({ initial }: { initial: { levels: Level[]; weeklyDay: number | null; monthly: boolean; alertTo: string; card: { hideNormal: boolean; showOps: boolean } } }) {
  const [levels, setLevels] = useState(initial.levels.map((l) => ({ days: String(l.days), to: l.to.map((r) => (r.channel === "EMAIL" ? `메일:${r.address}` : r.address)).join("\n") })));
  const [v, setV] = useState({ weeklyDay: initial.weeklyDay === null ? "" : String(initial.weeklyDay), monthly: initial.monthly, alertTo: initial.alertTo, ...initial.card });
  const { pending, result, run } = useAction();
  return (
    <div className="space-y-2 text-sm">
      <div className="text-xs">미조치 알림 단계(14시, 조치완료·종결 아닌 건이 기준일 이상이면) — 받는 사람은 한 줄에 한 명: 회사 메일 주소 = Teams 개인 알림, 「메일:주소」 = 메일</div>
      {levels.map((l, i) => (
        <div key={i} className="grid sm:grid-cols-[6rem_1fr_auto] gap-1 items-start">
          <label className="text-xs">기준일<input className={inp} type="number" value={l.days} onChange={(e) => setLevels(levels.map((x, j) => (j === i ? { ...x, days: e.target.value } : x)))} /></label>
          <label className="text-xs">받는 사람<textarea className={inp} rows={2} value={l.to} onChange={(e) => setLevels(levels.map((x, j) => (j === i ? { ...x, to: e.target.value } : x)))} /></label>
          <button type="button" className={`${btn.small} mt-4`} onClick={() => setLevels(levels.filter((_, j) => j !== i))}>삭제</button>
        </div>
      ))}
      <button type="button" className={btn.small} onClick={() => setLevels([...levels, { days: String((Number(levels.at(-1)?.days) || 0) + 4 || 3), to: "" }])}>단계 추가(예: 7일 → 상급자)</button>
      <div className="grid sm:grid-cols-3 gap-2 text-xs">
        <label>주간 정리(그 요일 16시)
          <select className={inp} value={v.weeklyDay} onChange={(e) => setV({ ...v, weeklyDay: e.target.value })}>
            <option value="">끔</option>
            {DAYS.map((d, i) => <option key={d} value={String(i)}>{d}요일</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1 mt-4"><input type="checkbox" checked={v.monthly} onChange={(e) => setV({ ...v, monthly: e.target.checked })} /> 월간 정리(매월 첫 실행일 16시, 지난달)</label>
        <label>Teams 게시 실패 시 보고받을 메일<input className={inp} value={v.alertTo} onChange={(e) => setV({ ...v, alertTo: e.target.value })} /></label>
      </div>
      <div className="text-xs space-y-0.5">
        <label className="block"><input type="checkbox" checked={v.hideNormal} onChange={(e) => setV({ ...v, hideNormal: e.target.checked })} /> Teams 표에서 「정상 운행」 로봇 숨기기</label>
        <label className="block"><input type="checkbox" checked={v.showOps} onChange={(e) => setV({ ...v, showOps: e.target.checked })} /> Teams 표에 운영 사유(주황) 표시</label>
      </div>
      <SaveBar pending={pending} result={result} onSave={() => run(() => followupSectionAction("alerts", { levels, weeklyDay: v.weeklyDay, monthly: v.monthly, alertTo: v.alertTo, hideNormal: v.hideNormal, showOps: v.showOps }))} />
    </div>
  );
}

// ------------------------------------------------------------------ H. 계정·연결
type Secret = { name: string; label: string; set: boolean; source: "화면" | "서버" | null; at: string | null; hint: string | null };
export function SecretsCard({ secrets, keyReady }: { secrets: Secret[]; keyReady: boolean }) {
  const conn = useAction();
  return (
    <div className="space-y-2 text-sm">
      {!keyReady ? <div className="text-xs text-red-700">서버에 암호화 키가 아직 없어 화면에서 바꿀 수 없습니다(지금 값은 서버 설정 파일).</div> : null}
      <table className="w-full text-xs">
        <tbody>
          {secrets.map((s) => <SecretRow key={s.name} s={s} disabled={!keyReady} />)}
        </tbody>
      </table>
      <div className="flex flex-wrap gap-1 items-center">
        <span className="text-xs text-slate-500">연결 시험:</span>
        {(["gmail", "teams", "bib", "cz"] as const).map((w) => (
          <button key={w} type="button" className={btn.small} disabled={conn.pending} onClick={() => conn.run(() => followupTestConnAction(w))}>{{ gmail: "Gmail", teams: "Teams(시험 게시)", bib: "BIB", cz: "CZ" }[w]}</button>
        ))}
      </div>
      <ResultLine result={conn.result} />
      <div className="text-xs text-slate-500">값은 화면에 다시 보이지 않습니다. 바꿀 때만 새 값을 넣고 저장하세요(암호화 저장). 「지우기」는 화면 값을 지우고 서버 기본값으로 돌아갑니다.</div>
    </div>
  );
}
function SecretRow({ s, disabled }: { s: Secret; disabled: boolean }) {
  const [val, setVal] = useState("");
  const { pending, result, run } = useAction();
  return (
    <tr className="border-t align-top">
      <td className="py-1 pr-2">{s.label}</td>
      <td className="pr-2 whitespace-nowrap">{s.set ? `설정됨(${s.source})${s.hint ? ` ${s.hint}` : ""}` : <span className="text-slate-400">없음</span>}{s.at ? <div className="text-slate-400">{new Date(s.at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}</div> : null}</td>
      <td>
        <span className="inline-flex gap-1">
          <input className={`${small} w-48`} type={s.name.toLowerCase().includes("password") || s.name.startsWith("teams") ? "password" : "text"} placeholder="새 값" value={val} disabled={disabled} onChange={(e) => setVal(e.target.value)} autoComplete="off" />
          <button type="button" className={btn.small} disabled={disabled || pending || !val.trim()} onClick={() => run(async () => {
            const r = await followupSecretAction(s.name, val);
            if (r.ok) setVal("");
            return r;
          })}>저장</button>
          {s.source === "화면" ? <button type="button" className={btn.small} disabled={disabled || pending} onClick={() => confirm("화면 값을 지우고 서버 기본값으로 돌아갈까요?") && run(() => followupSecretAction(s.name, ""))}>지우기</button> : null}
        </span>
        <ResultLine result={result} />
      </td>
    </tr>
  );
}
