import React, { useState } from "react";
import { Linking, RefreshControl, ScrollView, Text } from "react-native";
import { Stack, useLocalSearchParams } from "expo-router";
import { api, errorText, type ReportAggregates, type ReportContent, type ReportRow } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { useFetch } from "../../lib/useFetch";
import { fmtDateTime, num, pct } from "../../lib/format";
import { Button, C, Card, ErrorBox, KV, Loading, s } from "../../components/ui";
import { downloadAndShare } from "../../lib/files";
import { REPORT_STATUS_LABEL } from "../../../../src/lib/domain/status";

type Report = Omit<ReportRow, "adjustments" | "content" | "aggregates"> & { aggregates: ReportAggregates; content: ReportContent; adjustments?: unknown };

/** 보고서 열람(집계 요약·의견)과 파일(PPT·Excel) 받기·공유(A4-4). 고객은 확정·공개본만(서버 검사). */
export default function ReportScreen() {
  const { reportId } = useLocalSearchParams<{ reportId: string }>();
  const { apiBaseUrl } = useAuth();
  const [dl, setDl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const q = useFetch(() => api<{ report: Report }>("GET", `/reports/${encodeURIComponent(reportId)}`), [reportId], { intervalMs: null });
  if (q.loading && !q.data) return <Loading />;
  if (!q.data) return <ErrorBox text={q.error ?? "불러오지 못했습니다."} onRetry={q.reload} />;
  const r = q.data.report;
  const a = r.aggregates;
  return (
    <>
      <Stack.Screen options={{ title: r.title }} />
      <ScrollView style={s.screen} contentContainerStyle={s.content} refreshControl={<RefreshControl refreshing={q.refreshing} onRefresh={q.reload} />}>
        <Card title={`${r.siteName} · ${r.title}`}>
          <KV k="상태" v={`${REPORT_STATUS_LABEL[r.status]} · v${r.version}`} />
          <KV k="기간" v={`${r.periodStart} ~ ${r.periodEnd}`} />
          <KV k="작성" v={fmtDateTime(r.createdAt)} />
          {r.confirmedAt && <KV k="확정" v={fmtDateTime(r.confirmedAt)} />}
          {r.publishedAt && <KV k="고객 공개" v={fmtDateTime(r.publishedAt)} />}
          {r.lateRuns > 0 && <Text style={s.sub}>집계 이후 수신된 실적 {r.lateRuns}건(웹에서 재집계/새 버전)</Text>}
        </Card>
        <Card title="주요 실적">
          <KV k="운영 대수" v={`${a.robotCount}대`} />
          <KV k="계획 완료율" v={`${pct(a.completionRatePct)} (${a.plannedCompleted}/${a.validPlanned})`} />
          <KV k="미실행 · 취소 · 제외" v={`${a.missed} · ${a.cancelled} · ${a.excluded}`} />
          <KV k="총 작업" v={`${a.totalRuns}건 (즉시 지시 ${a.adhocRuns}건)`} />
          <KV k="누적 청소 면적" v={`${num(a.cumulativeAreaM2)}㎡ (중복 포함)`} />
          <KV k="총 작업 시간" v={`${num(a.totalDurationMin)}분`} />
          <KV k="물 · 세제" v={`${a.waterL === null ? "미제공" : `${a.waterL}L`} · ${a.detergentMl === null ? "미제공" : `${a.detergentMl}mL`}`} />
        </Card>
        {a.byFloor.length > 0 && (
          <Card title="층별">
            {a.byFloor.map((f) => (
              <KV key={f.floorId} k={f.floorName} v={`${f.runs}건 · ${num(f.areaM2)}㎡ · ${num(f.durationMin)}분`} />
            ))}
          </Card>
        )}
        <Card title="의견">
          <KV k="종합 의견" v={r.comments.overallOpinion || "-"} />
          <KV k="미완료 사유" v={r.comments.incompleteReasons || "-"} />
          <KV k="개선 사항" v={r.comments.improvements || "-"} />
          <KV k="집중 관리 구역" v={r.comments.focusZones || "-"} />
          <KV k="차월 계획" v={r.comments.nextMonthPlan || "-"} />
        </Card>
        <Card title="파일 받기">
          <Text style={s.sub}>받은 파일은 공유 창에서 PowerPoint·Excel·메일·메신저로 열거나 보낼 수 있습니다.</Text>
          {(["pptx", "xlsx"] as const).map((f) => (
            <Button
              key={f}
              title={f === "pptx" ? "PPT 받기·공유" : "Excel 받기·공유"}
              variant="secondary"
              disabled={busy}
              onPress={async () => {
                setBusy(true);
                setDl(null);
                try {
                  const period = r.periodStart === r.periodEnd ? r.periodStart : `${r.periodStart}_${r.periodEnd}`;
                  await downloadAndShare(`/api/app/reports/${encodeURIComponent(r.id)}/export?format=${f}`, `${r.siteName}_${r.title}_${period}_v${r.version}.${f}`, f === "pptx" ? "application/vnd.openxmlformats-officedocument.presentationml.presentation" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
                } catch (e) {
                  setDl(`실패: ${errorText(e)}`);
                } finally {
                  setBusy(false);
                }
              }}
            />
          ))}
          {dl && <Text style={{ color: C.red }}>{dl}</Text>}
        </Card>
        <Button title="웹에서 전체 보고서 열기(PDF 출력)" variant="secondary" onPress={() => Linking.openURL(`${apiBaseUrl}/reports/${encodeURIComponent(r.id)}`)} />
      </ScrollView>
    </>
  );
}
