import { getCurrentUser } from "@/lib/auth/session";
import Link from "next/link";
import { getFollowupView } from "@/lib/services/followup";
import { AppError } from "@/lib/util/errors";
import { Card, Empty, KV, Notice, PageTitle } from "@/components/ui";
import { AccessDenied } from "@/components/AccessDenied";
import { IssueRow, ShadowRunButtons } from "@/components/FollowupPanels";
import { FollowupTabs } from "@/components/FollowupTabs";
import { formatDateTime } from "@/lib/util/time";

export const dynamic = "force-dynamic";
const STAGE = { morning: "07시 리포트", midday: "14시 중간 경과", evening: "16시 처리 결과" } as const;
const MODE = { off: "끔", shadow: "모의", draft: "초안", send: "자동 발송" } as Record<string, string>;

/** 청소로봇 오류 후속조치(docs/26) — 본사 관리자. */
export default async function FollowupPage() {
  const user = await getCurrentUser();
  let v;
  try {
    v = await getFollowupView(user);
  } catch (e) {
    return <AccessDenied reason={e instanceof AppError ? e.message : "접근할 수 없습니다."} />;
  }
  return (
    <>
      <PageTitle title="오류 후속조치" subtitle="청소로봇 전일 오류 확인 → 로봇사 문의 → 회신 정리 → 현장 공유" />
      <FollowupTabs active="status" />
      <div className="grid lg:grid-cols-2 gap-4 mb-4">
        <Card title="실행 모드" right={<Link className="text-sm underline" href="/followup/settings">설정 바꾸기</Link>}>
          <div className="text-sm font-medium">{({ off: "끔", shadow: "모의 실행", draft: "초안만", send: "자동 발송" } as Record<string, string>)[v.mode] ?? v.mode}</div>
          <div className="mt-3">
            <KV
              items={[
                { k: "실행 시각", v: `${v.times.morning} · ${v.times.midday} · ${v.times.evening} (월~금)` },
                { k: "Gmail", v: v.gmail ? "연결됨" : "미연결(앱 비밀번호 필요)" },
                { k: "Teams 게시", v: v.teams ? "연결됨" : "미연결" },
                { k: "BIB·CZ 계정", v: `BIB ${v.accounts.bib ? "있음" : "없음"} · CZ ${v.accounts.cz ? "있음" : "없음"}` },
              ]}
            />
          </div>
          {v.problems.length ? (
            <div className="mt-2">
              <Notice tone="warn">초안·자동 발송 전에 채울 것: {v.problems.join(" / ")}</Notice>
            </div>
          ) : null}
          <div className="mt-3">
            <ShadowRunButtons />
          </div>
        </Card>
        <Card title={`미처리 이슈 ${v.open.length}건`}>
          {v.open.length ? (
            // 이슈 4건 정도 높이로 고정, 나머지는 마우스 휠로 스크롤(머리줄 고정)
            <div className="overflow-x-auto max-h-[22rem] overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="sticky top-0 z-10 bg-white">
                  <tr className="text-left text-xs text-slate-500">
                    <th className="pr-2">관리번호</th>
                    <th className="pr-2">로봇·내용</th>
                    <th className="pr-2">상태</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {v.open.map((i) => (
                    <IssueRow key={i.id} issue={i} />
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty>미처리 이슈 없음</Empty>
          )}
          <div className="text-xs text-slate-500 mt-2">빨간 경과일 = 미조치 {v.escalateDays}일 이상(14시에 알림 대상)</div>
          {v.replies.length ? <div className="text-xs text-slate-500 mt-2">오늘 입력한 회신: {v.replies.map((r) => `${r.issueId} ${r.status ?? ""}`).join(", ")} — 16시에 반영</div> : null}
        </Card>
      </div>
      <Card title="로봇사 회신 메일(최근)" className="mb-4">
        {v.messages.length ? (
          <div className="space-y-2">
            {v.messages.map((m, i) => (
              <details key={i} className="border rounded p-2">
                <summary className="text-sm cursor-pointer">
                  {formatDateTime(m.at)} · {m.vendor} · {m.subject}
                </summary>
                <pre className="whitespace-pre-wrap text-xs mt-1">{m.text}</pre>
              </details>
            ))}
          </div>
        ) : (
          <Empty>아직 읽어 온 회신이 없습니다(14·16시에 Gmail 에서 읽음).</Empty>
        )}
      </Card>
      <Card title="실행 기록" className="mb-4">
        {v.runs.length ? (
          <div className="space-y-2">
            {v.runs.map((r) => (
              <details key={r.id} className="border rounded p-2">
                <summary className={`text-sm cursor-pointer ${r.ok ? "" : "text-red-700"}`}>
                  {formatDateTime(r.createdAt)} · {STAGE[r.stage]} · {MODE[r.mode] ?? r.mode} — {r.message}
                </summary>
                {r.markdown ? <pre className="whitespace-pre-wrap text-xs mt-1">{r.markdown}</pre> : null}
                {r.drafts.map((d, j) => (
                  <details key={j} className="mt-1 ml-2">
                    <summary className="text-xs cursor-pointer">메일 {d.kind === "vendor" ? "로봇사" : "현장"} · {d.vendor} · {d.subject}</summary>
                    <pre className="whitespace-pre-wrap text-xs">{d.body}</pre>
                  </details>
                ))}
              </details>
            ))}
          </div>
        ) : (
          <Empty>실행 기록 없음</Empty>
        )}
      </Card>
    </>
  );
}
