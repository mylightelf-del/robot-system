import React, { useState } from "react";
import { Pressable, RefreshControl, ScrollView, Switch, Text, TextInput, View } from "react-native";
import { api, errorText } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { useFetch } from "../../lib/useFetch";
import { Badge, Button, C, Card, Empty, ErrorBox, Loading, s } from "../../components/ui";
import { Chip } from "../../components/Chip";

/** 서버 /api/app/inspections 의 한 줄(src/lib/services/pm.ts PmRow). */
interface PmRow {
  id: string;
  siteId: string;
  siteName: string;
  robotName: string;
  item: string;
  dueAt: string;
  doneAt: string | null;
  doneByName: string | null;
  note: string | null;
  checklist: { label: string; ok: boolean }[];
  status: "OVERDUE" | "DUE" | "DONE";
}
const ST = { OVERDUE: { t: "지연", fg: C.red, bg: C.redBg }, DUE: { t: "예정", fg: C.amber, bg: C.amberBg }, DONE: { t: "완료", fg: C.green, bg: C.greenBg } } as const;
const day = (iso: string) => new Date(iso).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", weekday: "short" });

/** 점검 탭(A4-5): 지연·예정·최근 완료, 체크리스트로 완료. 현장 담당자는 자기 사업장만(서버). 고객에게는 탭이 없다. */
export default function InspectionsScreen() {
  const { me } = useAuth();
  const [siteId, setSiteId] = useState("");
  const [showDone, setShowDone] = useState(false);
  const q = useFetch(() => api<{ inspections: PmRow[] }>("GET", `/inspections${siteId ? `?site=${encodeURIComponent(siteId)}` : ""}`), [siteId]);
  const rows = (q.data?.inspections ?? []).filter((r) => showDone || r.status !== "DONE");
  return (
    <View style={s.screen}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ padding: 10, gap: 6 }} style={{ flexGrow: 0 }}>
        <Chip label="전체 사업장" active={!siteId} onPress={() => setSiteId("")} />
        {me?.sites.map((x) => (
          <Chip key={x.id} label={x.name} active={siteId === x.id} onPress={() => setSiteId(x.id)} />
        ))}
        <Chip label={showDone ? "완료 포함" : "할 일만"} active={showDone} onPress={() => setShowDone((v) => !v)} />
      </ScrollView>
      {q.loading && !q.data ? (
        <Loading />
      ) : !q.data ? (
        <ErrorBox text={q.error ?? "불러오지 못했습니다."} onRetry={q.reload} />
      ) : (
        <ScrollView contentContainerStyle={s.content} refreshControl={<RefreshControl refreshing={q.refreshing} onRefresh={q.reload} />}>
          {rows.length === 0 && <Empty text={showDone ? "점검 기록이 없습니다." : "할 점검이 없습니다."} />}
          {rows.map((r) => (
            <PmCard key={r.id} r={r} onDone={q.reloadSilent} />
          ))}
        </ScrollView>
      )}
    </View>
  );
}

function PmCard({ r, onDone }: { r: PmRow; onDone: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [checked, setChecked] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const st = ST[r.status];
  const bad = r.checklist.filter((c) => !c.ok);
  return (
    <Card>
      <Pressable onPress={() => r.status !== "DONE" && setOpen((v) => !v)}>
        <View style={[s.row, { justifyContent: "space-between" }]}>
          <Badge text={st.t} fg={st.fg} bg={st.bg} />
          <Text style={s.sub}>{r.doneAt ? `완료 ${day(r.doneAt)}` : `예정 ${day(r.dueAt)}`}</Text>
        </View>
        <Text style={s.h2}>{r.item}</Text>
        <Text style={s.sub}>
          {r.siteName} · {r.robotName}
        </Text>
        {r.note && !r.doneAt ? <Text style={s.sub}>{r.note}</Text> : null}
        {r.doneAt ? (
          <Text style={s.sub}>
            {r.doneByName ?? ""} · {r.note}
            {bad.length ? `\n이상: ${bad.map((c) => c.label).join(", ")}` : ""}
          </Text>
        ) : !open ? (
          <Text style={[s.sub, { color: C.navy }]}>눌러서 완료 기록 ›</Text>
        ) : null}
      </Pressable>
      {open && (
        <View style={{ gap: 6, marginTop: 6 }}>
          {r.checklist.map((c) => (
            <View key={c.label} style={[s.row, { justifyContent: "space-between" }]}>
              <Text style={[s.body, { flex: 1 }]}>{c.label}</Text>
              <Switch value={checked.includes(c.label)} onValueChange={(v) => setChecked(v ? [...checked, c.label] : checked.filter((x) => x !== c.label))} />
            </View>
          ))}
          {r.checklist.length > 0 && <Button title="모두 이상 없음" small variant="secondary" onPress={() => setChecked(r.checklist.map((c) => c.label))} />}
          <TextInput style={[s.input, { minHeight: 60, textAlignVertical: "top" }]} multiline placeholder="메모(체크 안 한 항목은 사유·이상 내용 필수)" placeholderTextColor={C.sub} value={note} onChangeText={setNote} />
          <Button
            title="완료 저장"
            disabled={busy}
            onPress={async () => {
              setBusy(true);
              setMsg(null);
              try {
                await api("POST", `/inspections/${encodeURIComponent(r.id)}/complete`, { checked, note: note.trim() });
                setOpen(false);
                await onDone();
              } catch (e) {
                setMsg(`실패: ${errorText(e)}`);
              } finally {
                setBusy(false);
              }
            }}
          />
          {msg && <Text style={{ color: C.red }}>{msg}</Text>}
        </View>
      )}
    </Card>
  );
}
