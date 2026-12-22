import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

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

    const { data: headers, error: hdrErr } = await supabase
      .from("operation_headers")
      .select("id, object_id, technician_id, technician_name, km")
      .eq("date", targetDate)
      .in("op_type", ["restock", "service"])
      .not("technician_id", "is", null)
      .not("object_id", "is", null)
      .is("deleted_at", null);

    if (hdrErr) throw hdrErr;
    if (!headers?.length) {
      return jsonResp({ ok: true, message: "Няма записи за деня", date: targetDate });
    }

    const { data: routes } = await supabase.from("routes").select("*");
    const { data: objects } = await supabase.from("objects").select("id, name, km_from_base");
    const objMap = new Map(objects?.map(o => [o.id, o]) || []);

    // Групирай по техник
    const byTech = new Map<number, { name: string; objectIds: Set<number>; headerIds: number[] }>();
    for (const h of headers) {
      const obj = objMap.get(h.object_id);
      if (!obj || obj.name === "Сервиз" || obj.name === "Администрация") continue;
      if (!byTech.has(h.technician_id)) {
        byTech.set(h.technician_id, { name: h.technician_name, objectIds: new Set(), headerIds: [] });
      }
      byTech.get(h.technician_id)!.objectIds.add(h.object_id);
      byTech.get(h.technician_id)!.headerIds.push(h.id);
    }

    const results = [];

    for (const [techId, { name, objectIds, headerIds }] of byTech) {
      const sortedIds = [...objectIds].sort((a, b) => a - b);
      if (sortedIds.length === 0) continue;

      let routeMatch = false;
      let totalKm = 0;
      let routeName = "";

      // Брой посещения за всеки обект (един техник може да посети същия обект няколко пъти на ден)
      const visitsPerObj = new Map<number, number>();
      for (const h of headers) {
        if (h.technician_id !== techId || !sortedIds.includes(h.object_id)) continue;
        visitsPerObj.set(h.object_id, (visitsPerObj.get(h.object_id) || 0) + 1);
      }

      // Ако е САМО ЕДИН обект - не търси route, km_from_base × 2 × N посещения
      if (sortedIds.length === 1) {
        const visits = visitsPerObj.get(sortedIds[0]) || 1;
        totalKm = (objMap.get(sortedIds[0])?.km_from_base || 0) * 2 * visits;
        routeName = "Един обект";
        routeMatch = true;  // не записвай в unknown
      } else {
        const matchedRoute = routes?.find(r => {
          const sorted = [...r.object_ids].sort((a, b) => a - b);
          return sorted.length === sortedIds.length && sorted.every((id, i) => id === sortedIds[i]);
        });

        if (matchedRoute) {
          routeMatch = true;
          totalKm = matchedRoute.total_km * 2;
          routeName = matchedRoute.name;
        } else {
          // НЕИЗВЕСТЕН МАРШРУТ — запиши в unknown_routes
          totalKm = sortedIds.reduce((sum, id) => sum + (objMap.get(id)?.km_from_base || 0), 0) * 2;
          routeName = "Неизвестен маршрут";

          const objNames = sortedIds.map(id => objMap.get(id)?.name).filter(Boolean) as string[];

          // Опит за upsert
          const { data: existing } = await supabase
            .from("unknown_routes")
            .select("*")
            .eq("object_ids", `{${sortedIds.join(",")}}`)
            .maybeSingle();

          if (existing) {
            const techNames = new Set(existing.technician_names || []);
            techNames.add(name);
            await supabase.from("unknown_routes").update({
              detected_count: existing.detected_count + 1,
              last_detected: new Date().toISOString(),
              technician_names: [...techNames]
            }).eq("id", existing.id);
          } else {
            await supabase.from("unknown_routes").insert({
              object_ids: sortedIds,
              object_names: objNames,
              technician_names: [name]
            });
          }
        }
      }

      // Разпредели km пропорционално
      const totalBase = sortedIds.reduce((s, id) => s + (objMap.get(id)?.km_from_base || 0), 0);

      const headersByObject = new Map<number, number[]>();
      for (const h of headers) {
        if (h.technician_id !== techId || !sortedIds.includes(h.object_id)) continue;
        if (!headersByObject.has(h.object_id)) headersByObject.set(h.object_id, []);
        headersByObject.get(h.object_id)!.push(h.id);
      }

      // Специален случай: един обект с няколко посещения - всяко посещение получава km_from_base × 2
      if (sortedIds.length === 1) {
        const objId = sortedIds[0];
        const kmPerHeader = parseFloat(((objMap.get(objId)?.km_from_base || 0) * 2).toFixed(2));
        const hdrIds = headersByObject.get(objId) || [];
        for (const hdrId of hdrIds) {
          await supabase.from("operation_headers").update({ km: kmPerHeader }).eq("id", hdrId);
        }
      } else {
        // Multi-object route - разпредели пропорционално
        for (const objId of sortedIds) {
          const objKm = objMap.get(objId)?.km_from_base || 0;
          let allocatedKm = totalBase > 0 ? (totalKm * objKm / totalBase) : (totalKm / sortedIds.length);
          allocatedKm = parseFloat(allocatedKm.toFixed(2));
          const hdrIds = headersByObject.get(objId) || [];
          const kmPerHeader = parseFloat((allocatedKm / hdrIds.length).toFixed(2));
          for (const hdrId of hdrIds) {
            await supabase.from("operation_headers").update({ km: kmPerHeader }).eq("id", hdrId);
          }
        }
      }

      results.push({
        technician_id: techId,
        technician_name: name,
        objects: sortedIds.map(id => objMap.get(id)?.name),
        route_name: routeName,
        route_match: routeMatch,
        total_km: totalKm,
        headers_updated: headerIds.length
      });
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
