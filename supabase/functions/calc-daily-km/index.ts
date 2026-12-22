import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Км за деня по техник: база → спирки в реда на въвеждане → база.
// Отсечките до/от базата са "км от база" на обекта; отсечките между спирките се
// смятат от координатите (по пътищата през OSRM, при неуспех права линия × 1,3).
// Не ползва предварително въведени маршрути. Пуска се от cron за вчера или
// ръчно с ?date=YYYY-MM-DD ("Преизчисли километри" в Настройки).
serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const url = new URL(req.url);
    const dateParam = url.searchParams.get("date");
    const targetDate = dateParam || getYesterday();

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );

    const results = await calcDay(supabase, targetDate);
    if (results === null) {
      return jsonResp({ ok: true, message: "Няма записи за деня", date: targetDate });
    }
    return jsonResp({ ok: true, date: targetDate, results });

  } catch (err) {
    return jsonResp({ error: err.message }, 500);
  }
});

function jsonResp(data: any, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

function getYesterday() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return d.toISOString().split("T")[0];
}

// ── ЛОГИКА ────────────────────────────────────────────────────────────────

const OSRM_URL = "https://router.project-osrm.org/route/v1/driving/";
const ROAD_FACTOR = 1.3;  // права линия → приблизително по пътя, ако OSRM не отговори

async function calcDay(supabase: any, targetDate: string) {
  const { data: headers, error: hdrErr } = await supabase
    .from("operation_headers")
    .select("id, object_id, technician_id, technician_name, km, created_at")
    .eq("date", targetDate)
    .in("op_type", ["restock", "service"])
    .not("technician_id", "is", null)
    .not("object_id", "is", null)
    .is("deleted_at", null)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });

  if (hdrErr) throw hdrErr;
  if (!headers?.length) return null;

  const { data: objects } = await supabase.from("objects").select("id, name, km_from_base, lat, lng");
  const objMap = new Map((objects || []).map((o: any) => [o.id, o]));

  // Групирай по техник, в реда на въвеждане
  const byTech = new Map<number, { name: string; hdrs: any[] }>();
  for (const h of headers) {
    const obj: any = objMap.get(h.object_id);
    if (!obj || obj.name === "Сервиз" || obj.name === "Администрация") continue;
    if (!byTech.has(h.technician_id)) byTech.set(h.technician_id, { name: h.technician_name, hdrs: [] });
    byTech.get(h.technician_id)!.hdrs.push(h);
  }

  const results = [];
  for (const [techId, { name, hdrs }] of byTech) {
    const plan = await planTechDay(hdrs.map(h => h.object_id), objMap);
    const kmByHeader = allocateKm(hdrs, plan, objMap);
    for (const [hdrId, km] of kmByHeader) {
      await supabase.from("operation_headers").update({ km }).eq("id", hdrId);
    }
    results.push({
      technician_id: techId,
      technician_name: name,
      route: plan.stops.map(id => (objMap.get(id) as any)?.name),
      legs: plan.legs.map(l => ({
        from: (objMap.get(l.from) as any)?.name, to: (objMap.get(l.to) as any)?.name,
        km: round2(l.km), source: l.source
      })),
      total_km: round2(plan.totalKm),
      missing_coords: plan.missingCoords.map(id => (objMap.get(id) as any)?.name),
      headers_updated: kmByHeader.size
    });
  }
  return results;
}

type Leg = { from: number; to: number; km: number; source: string };

// Обектите на техника за деня (в реда на въвеждане) → спирки, отсечки и общо км
async function planTechDay(objectIds: number[], objMap: Map<number, any>) {
  const kmb = (id: number) => Number(objMap.get(id)?.km_from_base) || 0;
  const distinct = [...new Set(objectIds)];

  // Един обект за деня: км от база × 2 за всяко посещение (както досега)
  if (distinct.length === 1) {
    return { single: true, stops: distinct, legs: [] as Leg[], totalKm: kmb(distinct[0]) * 2 * objectIds.length, missingCoords: [] as number[] };
  }

  // Поредни записи за един и същ обект са една спирка
  const stops = objectIds.filter((id, i) => i === 0 || id !== objectIds[i - 1]);
  const { legs, missingCoords } = await legDistances(stops, objMap);
  const totalKm = kmb(stops[0]) + legs.reduce((s, l) => s + l.km, 0) + kmb(stops[stops.length - 1]);
  return { single: false, stops, legs, totalKm, missingCoords };
}

// Разстояния между поредните спирки. Спирките с координати се питат на OSRM с
// по една заявка за всяка непрекъсната поредица; отсечка към обект без
// координати минава "през базата" (км от база + км от база), както досега при
// непознат маршрут. Отсечка, по-дълга от пътя през базата, се ограничава до него
// (сигнал за грешни координати или км от база).
async function legDistances(stops: number[], objMap: Map<number, any>) {
  const kmb = (id: number) => Number(objMap.get(id)?.km_from_base) || 0;
  const hasCoords = (id: number) => {
    const o = objMap.get(id);
    const lat = Number(o?.lat), lng = Number(o?.lng);
    return o && o.lat != null && o.lng != null && isFinite(lat) && isFinite(lng) && !(lat === 0 && lng === 0);
  };
  const missingCoords = [...new Set(stops.filter(id => !hasCoords(id)))];

  const legs: Leg[] = [];
  for (let k = 0; k < stops.length - 1; k++) {
    legs.push({ from: stops[k], to: stops[k + 1], km: kmb(stops[k]) + kmb(stops[k + 1]), source: "през базата" });
  }

  // Непрекъснати поредици от спирки с координати (по индекс в stops)
  const segments: number[][] = [];
  let cur: number[] = [];
  stops.forEach((id, k) => {
    if (hasCoords(id)) cur.push(k);
    else { if (cur.length > 1) segments.push(cur); cur = []; }
  });
  if (cur.length > 1) segments.push(cur);

  for (const seg of segments) {
    const pts = seg.map(k => objMap.get(stops[k]));
    const road = await osrmLegs(pts);
    seg.slice(0, -1).forEach((k, i) => {
      if (road) { legs[k].km = road[i]; legs[k].source = "OSRM"; }
      else { legs[k].km = haversineKm(pts[i], pts[i + 1]) * ROAD_FACTOR; legs[k].source = "права линия × 1,3"; }
    });
  }

  for (const l of legs) {
    const viaBase = kmb(l.from) + kmb(l.to);
    if (l.source !== "през базата" && viaBase > 0 && l.km > viaBase) {
      l.km = viaBase;
      l.source += " (ограничено до пътя през базата)";
    }
  }
  return { legs, missingCoords };
}

// Една заявка към OSRM за поредица от точки → км на всяка отсечка, или null
async function osrmLegs(points: any[]): Promise<number[] | null> {
  const coords = points.map(p => `${Number(p.lng)},${Number(p.lat)}`).join(";");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const resp = await fetch(`${OSRM_URL}${coords}?overview=false`, { signal: ctrl.signal });
    if (!resp.ok) return null;
    const data = await resp.json();
    const legs = data?.routes?.[0]?.legs;
    if (data?.code !== "Ok" || !Array.isArray(legs) || legs.length !== points.length - 1) return null;
    return legs.map((l: any) => (Number(l.distance) || 0) / 1000);
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function haversineKm(a: any, b: any) {
  const R = 6371, rad = (x: number) => x * Math.PI / 180;
  const dLat = rad(Number(b.lat) - Number(a.lat)), dLng = rad(Number(b.lng) - Number(a.lng));
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(Number(a.lat))) * Math.cos(rad(Number(b.lat))) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Разпределяне по записи — както досега: един обект → км от база × 2 на всяко
// посещение; няколко обекта → общото пропорционално на "км от база", поравно
// между посещенията на един обект.
function allocateKm(hdrs: any[], plan: any, objMap: Map<number, any>) {
  const kmb = (id: number) => Number(objMap.get(id)?.km_from_base) || 0;
  const out = new Map<number, number>();
  if (plan.single) {
    for (const h of hdrs) out.set(h.id, round2(kmb(h.object_id) * 2));
    return out;
  }
  const distinct = [...new Set(hdrs.map(h => h.object_id))];
  const totalBase = distinct.reduce((s, id) => s + kmb(id), 0);
  for (const objId of distinct) {
    const objHdrs = hdrs.filter(h => h.object_id === objId);
    const allocated = round2(totalBase > 0 ? plan.totalKm * kmb(objId) / totalBase : plan.totalKm / distinct.length);
    const perHeader = round2(allocated / objHdrs.length);
    for (const h of objHdrs) out.set(h.id, perHeader);
  }
  return out;
}

function round2(n: number) { return parseFloat((Number(n) || 0).toFixed(2)); }
