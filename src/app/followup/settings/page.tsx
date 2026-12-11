import { getCurrentUser } from "@/lib/auth/session";
import { getFollowupSettingsTab } from "@/lib/services/followup";
import { AppError } from "@/lib/util/errors";
import { Card, PageTitle } from "@/components/ui";
import { AccessDenied } from "@/components/AccessDenied";
import { FollowupTabs } from "@/components/FollowupTabs";
import { AlertsCard, JudgeCard, MailCard, OpsCard, RowsCard, SecretsCard, SitesCard, VendorsCard } from "@/components/FollowupSettingsPanels";

export const dynamic = "force-dynamic";

/** 오류 후속조치 설정 탭(docs/28) — 본사 관리자. 카드마다 따로 저장, 다음 실행부터 반영. */
export default async function FollowupSettingsPage() {
  const user = await getCurrentUser();
  let d;
  try {
    d = await getFollowupSettingsTab(user);
  } catch (e) {
    return <AccessDenied reason={e instanceof AppError ? e.message : "접근할 수 없습니다."} />;
  }
  const s = d.s;
  const siteNames = [...new Set(s.rows.map((r) => r[0]))];
  return (
    <>
      <PageTitle title="오류 후속조치" subtitle="설정 — 카드마다 따로 저장하며 다음 실행부터 반영됩니다(본사 관리자)" />
      <FollowupTabs active="settings" />
      <div className="grid xl:grid-cols-2 gap-4">
        <Card title="A. 운영 — 모드·요일·시각·쉬는 날·지금 실행">
          <OpsCard initial={{ mode: s.mode, stageModes: s.stageModes, stageEnabled: s.stageEnabled, times: s.times, days: s.days, holidays: s.holidays }} />
        </Card>
        <Card title="H. 계정·연결">
          <SecretsCard secrets={d.secrets} keyReady={d.keyReady} />
        </Card>
        <Card title="B. 로봇 표" className="xl:col-span-2">
          <RowsCard initial={s.rows} puduRobots={d.puduRobots} />
        </Card>
        <Card title="C. 로봇사">
          <VendorsCard initial={s.vendors} subjectPrefix={s.subjectPrefix} />
        </Card>
        <Card title="D. 현장 담당자">
          <SitesCard initial={Object.values(s.siteContacts)} siteNames={siteNames} siteSubject={s.siteSubject} />
        </Card>
        <Card title="E. 판정 기준">
          <JudgeCard initial={s.judge} closeAfterDays={s.closeAfterDays} defaults={d.defaults.judge} />
        </Card>
        <Card title="G. 알림·정리 보고·Teams 표시">
          <AlertsCard initial={{ levels: s.escalateLevels, weeklyDay: s.weeklyDay, monthly: !!s.monthly, alertTo: s.alertTo, card: s.card }} />
        </Card>
        <Card title="F. 메일 양식" className="xl:col-span-2">
          <MailCard initial={{ templates: s.templates, senderIntro: s.senderIntro, sign: s.sign, reAsk: s.reAsk }} defaults={d.defaults.templates} vars={d.templateVars} />
        </Card>
      </div>
    </>
  );
}
