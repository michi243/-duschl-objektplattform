// ============================================================
// Duschl Service Objektplattform
// Supabase Edge Function: winter-weather
// Version 2.90
//
// Datenquellen:
// - Primär: Deutscher Wetterdienst (DWD), technische Bereitstellung via Bright Sky
// - Vergleich: Windy Point Forecast API (optional, serverseitig)
//   Modell konfigurierbar über WINDY_POINT_FORECAST_MODEL, Standard: iconEu
//
// Governance:
// - DWD bleibt führende operative Quelle.
// - Windy dient ausschließlich dem Modellvergleich / Confidence-Check.
// - Fehlt der Windy-Key oder schlägt Windy fehl, bleibt der DWD-Forecast vollständig nutzbar.
// - Keine Windy-Testdaten als operative Entscheidung verwenden.
//
// Modi:
// - forecast: 24/48-h-Cockpit, 30 Minuten Cache
// - snapshot: aktuelle Wetterlage beim Einsatzstart, kein Cache
//
// Die Risikostufe ist eine interne Dispositionshilfe.
// Sie löst keinen Winterdiensteinsatz automatisch aus.
// ============================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SOURCE_LABEL = "DWD via Bright Sky";
const CACHE_MINUTES = 30;

const WINDY_POINT_FORECAST_URL =
  (Deno.env.get("WINDY_POINT_FORECAST_URL") ??
    "https://api.windy.com/api/point-forecast/v2").trim();

const WINDY_POINT_FORECAST_MODEL =
  (Deno.env.get("WINDY_POINT_FORECAST_MODEL") ?? "iconEu").trim();

type RiskLevel = "green" | "yellow" | "red";

function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function n(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const x = Number(value);
  return Number.isFinite(x) ? x : null;
}

function levelScore(level: RiskLevel): number {
  return level === "red" ? 2 : level === "yellow" ? 1 : 0;
}

function maxLevel(a: RiskLevel, b: RiskLevel): RiskLevel {
  return levelScore(a) >= levelScore(b) ? a : b;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

// Assessment version invalidates older risk payloads without deleting history.
const ASSESSMENT_VERSION = "2026-12-11-evidence-v1";

function riskForHour(record: Record<string, unknown>): {level: RiskLevel; reasons: string[]} {
  const t = n(record.temperature);
  const mm = n(record.precipitation) ?? 0;
  const probability = n(record.precipitation_probability) ?? 0;
  const dew = n(record.dew_point);
  const condition = String(record.condition ?? "").toLowerCase();
  const icon = String(record.icon ?? "").toLowerCase();
  const snow = condition === "snow";
  const mixed = /snow|sleet|hail/.test(condition + " " + icon);
  const freezingRain = /freezing[_ -]?rain|eisregen/.test(condition);
  // Symbols and probability alone do not prove accumulation or icy surfaces.
  const wetFreeze = t !== null && t <= 0 && mm >= 0.1;
  const accumulatingSnow = snow && t !== null && t <= 0 && mm >= 0.3;
  if ((freezingRain && mm >= 0.1) || wetFreeze || accumulatingSnow) {
    return {level: "red", reasons: [
      freezingRain ? "Prognose: gefrierender Regen" :
      accumulatingSnow ? "Prognose: Schnee bei/unter 0 °C mit mindestens 0,3 mm/h Wasseräquivalent" :
      "Prognose: mindestens 0,1 mm/h Niederschlag bei/unter 0 °C",
      "Örtlicher Oberflächenzustand nicht bestätigt; Einsatzfreigabe separat erforderlich",
    ]};
  }
  const reasons: string[] = [];
  if (mixed && (mm > 0 || probability >= 30)) reasons.push("Prognose: winterlicher Niederschlag möglich; Ablagerung nicht belegt");
  if (t !== null && t <= 2 && (mm >= 0.1 || probability >= 60)) reasons.push("Prognose: Niederschlag nahe Gefrierpunkt; örtliche Kontrolle erforderlich");
  if (t !== null && dew !== null && t <= 0 && t - dew <= 1.5) reasons.push("Prognose: Reifindikator; Oberflächentemperatur unbekannt");
  return {level: reasons.length ? "yellow" : "green", reasons};
}

function alertText(alert: Record<string, unknown>): string {
  return [alert.event, alert.headline, alert.headline_de, alert.description, alert.description_de].filter(Boolean).join(" ");
}

function normalizeWinterAlerts(rows: unknown): Array<Record<string, unknown>> {
  const latest = new Map<string, Record<string, unknown>>();
  for (const raw of Array.isArray(rows) ? rows : []) {
    if (!raw || typeof raw !== "object") continue;
    const x = raw as Record<string, unknown>;
    if (!/(glätt|glatteis|eisregen|frost|schnee|winter|gefrier)/i.test(alertText(x))) continue;
    const a = {...x, identifier: x.identifier ?? x.id ?? null,
      headline: x.headline ?? x.headline_de ?? x.event ?? "Amtliche Winterwarnung",
      onset: x.onset ?? x.effective ?? null, expires: x.expires ?? null};
    if (Date.parse(String(a.expires ?? "")) <= Date.now()) continue;
    const key = String(a.identifier ?? JSON.stringify([a.headline,a.onset,a.expires,x.region_id]));
    const prior = latest.get(key);
    if (!prior || Date.parse(String(x.sent ?? x.effective ?? "")) >= Date.parse(String(prior.sent ?? prior.effective ?? ""))) latest.set(key,a);
  }
  return [...latest.values()];
}

function alertRisk(alerts: Array<Record<string, unknown>>, startMs = Date.now(), endMs = startMs + 48*3600000): {level: RiskLevel; reasons: string[]} {
  let level: RiskLevel = "green";
  const reasons: string[] = [];
  for (const alert of alerts) {
    const onset = Date.parse(String(alert.onset ?? ""));
    const expires = Date.parse(String(alert.expires ?? ""));
    if (String(alert.msg_type ?? alert.msgType ?? "").toLowerCase() === "cancel") continue;
    // Unknown validity cannot establish a high, actionable official warning.
    if (!Number.isFinite(onset) || !Number.isFinite(expires)) {
      level = maxLevel(level,"yellow");
      reasons.push("Amtliche Winterwarnung: Gültigkeit nicht verifiziert");
      continue;
    }
    if (expires <= startMs || onset >= endMs) continue;
    const event = String(alert.event ?? alert.headline ?? "");
    const severe = /^(severe|extreme)$/i.test(String(alert.severity ?? ""));
    const acute = /glatteis|eisregen|freezing rain/i.test(event) || (severe && /schnee|snow/i.test(event));
    level = maxLevel(level, acute ? "red" : "yellow");
    reasons.push(`Amtliche Warnung: ${String(alert.headline)} (${String(alert.onset)} bis ${String(alert.expires)})`);
  }
  return {level, reasons: unique(reasons)};
}

function summarizeWindow(hourly: Array<Record<string, unknown>>, alerts: Array<Record<string, unknown>>, startMs = Date.now(), endMs = startMs + 48*3600000): Record<string, unknown> {
  let riskLevel: RiskLevel = "green";
  const reasons: string[] = [];
  let minTemperature: number | null = null;
  let maxPrecipitation = 0, maxProbability = 0, snowSignalHours = 0;
  let firstRiskAt: string | null = null;
  for (const hour of hourly) {
    const t = n(hour.temperature), mm = n(hour.precipitation) ?? 0;
    if (t !== null && (minTemperature === null || t < minTemperature)) minTemperature = t;
    maxPrecipitation = Math.max(maxPrecipitation,mm);
    maxProbability = Math.max(maxProbability,n(hour.precipitation_probability) ?? 0);
    if (/snow|sleet|hail/.test(String(hour.condition ?? "") + " " + String(hour.icon ?? ""))) snowSignalHours++;
    const r = riskForHour(hour);
    riskLevel = maxLevel(riskLevel,r.level);
    reasons.push(...r.reasons);
    if (!firstRiskAt && r.level !== "green") firstRiskAt = String(hour.timestamp ?? "");
  }
  const ar = alertRisk(alerts,startMs,endMs);
  riskLevel = maxLevel(riskLevel,ar.level);
  reasons.push(...ar.reasons);
  const warningStarts = alerts.filter(a => Date.parse(String(a.expires ?? "")) > startMs && Date.parse(String(a.onset ?? "")) < endMs)
    .map(a => new Date(Math.max(startMs,Date.parse(String(a.onset)))).toISOString()).sort();
  if (warningStarts[0] && (!firstRiskAt || warningStarts[0] < new Date(firstRiskAt).toISOString())) firstRiskAt = warningStarts[0];
  return {risk_level:riskLevel, reasons:unique(reasons).slice(0,8), min_temperature:minTemperature,
    max_precipitation:maxPrecipitation, max_precipitation_probability:maxProbability,
    snow_signal_hours:snowSignalHours, first_risk_at:firstRiskAt,
    assessment_version:ASSESSMENT_VERSION, actionable:riskLevel === "red",
    recommendation:riskLevel === "green" ? "Kein konkreter Einsatzbedarf erkennbar" : "Erst örtliche Kontrolle erforderlich; keine automatische Einsatzfreigabe"};
}

function conditionGerman(value: unknown): string {
  const key = String(value ?? "").toLowerCase();

  const labels: Record<string, string> = {
    dry: "trocken",
    rain: "Regen",
    snow: "Schnee",
    sleet: "Schneeregen",
    hail: "Hagel",
    fog: "Nebel",
    thunderstorm: "Gewitter",
  };

  return labels[key] ?? (key || "Wetterlage unbekannt");
}

function riskLabel(level: RiskLevel): string {
  return level === "red"
    ? "ROT"
    : level === "yellow"
    ? "GELB"
    : "GRÜN";
}

function toLocalDateString(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}


function windyModelLabel(model: string): string {
  const labels: Record<string, string> = {
    iconEu: "ICON-EU",
    iconD2: "ICON-D2",
    icon: "ICON Global",
    gfs: "GFS",
  };

  return labels[model] ?? model;
}

function windyTemperatureC(value: unknown, unit: unknown): number | null {
  const x = n(value);
  if (x === null) return null;

  const u = String(unit ?? "").trim().toLowerCase();

  if (u === "k" || u.includes("kelvin")) {
    return x - 273.15;
  }

  return x;
}

function windyPrecipitationMm(value: unknown, unit: unknown): number | null {
  const x = n(value);
  if (x === null) return null;

  const u = String(unit ?? "").trim().toLowerCase();

  // Windy beschreibt Niederschlag als Wasseräquivalent.
  // Bei Metern in Millimeter umrechnen; mm bzw. kg/m² numerisch beibehalten.
  if (u === "m") {
    return x * 1000;
  }

  return x;
}

function windyCondition(
  precipitationType: unknown,
  snowPrecip3hMm: number | null,
  totalPrecip3hMm: number | null,
): string {
  const ptype = n(precipitationType);

  if (ptype === 5) return "snow";
  if (ptype === 7) return "sleet";
  if (ptype === 8) return "hail";

  // Freezing rain wird bewusst als winterliches Mischsignal behandelt,
  // damit die bestehende Risikologik nicht fälschlich "trocken" erkennt.
  if (ptype === 3) return "sleet";

  if ((snowPrecip3hMm ?? 0) > 0) return "snow";
  if (ptype === 1 || (totalPrecip3hMm ?? 0) > 0) return "rain";

  return "dry";
}

async function fetchWindyComparisonForecast(
  latitude: number,
  longitude: number,
  startMs: number,
  endMs: number,
): Promise<{
  source: string;
  model: string | null;
  hourly: Array<Record<string, unknown>>;
  error: string | null;
}> {
  const apiKey =
    (Deno.env.get("WINDY_POINT_FORECAST_API_KEY") ?? "").trim();

  if (!apiKey) {
    return {
      source: "Windy nicht verbunden",
      model: null,
      hourly: [],
      error: "WINDY_POINT_FORECAST_API_KEY ist nicht gesetzt.",
    };
  }

  const model = WINDY_POINT_FORECAST_MODEL || "iconEu";

  try {
    const response = await fetch(WINDY_POINT_FORECAST_URL, {
      method: "POST",
      headers: {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "User-Agent": "DuschlService-Objektplattform/2.90",
      },
      body: JSON.stringify({
        lat: latitude,
        lon: longitude,
        model,
        parameters: [
          "temp",
          "dewpoint",
          "precip",
          "snowPrecip",
          "ptype",
          "wind",
        ],
        levels: ["surface"],
        key: apiKey,
      }),
    });

    const raw = await response.text();

    if (!response.ok) {
      throw new Error(
        `Windy HTTP ${response.status}: ${raw.slice(0, 300)}`,
      );
    }

    let data: Record<string, unknown>;

    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error("Windy lieferte kein gültiges JSON.");
    }

    const timestamps = Array.isArray(data.ts) ? data.ts : [];
    const units =
      data.units && typeof data.units === "object"
        ? data.units as Record<string, unknown>
        : {};

    const temp = Array.isArray(data["temp-surface"])
      ? data["temp-surface"] as unknown[]
      : [];

    const dewpoint = Array.isArray(data["dewpoint-surface"])
      ? data["dewpoint-surface"] as unknown[]
      : [];

    const precip = Array.isArray(data["past3hprecip-surface"])
      ? data["past3hprecip-surface"] as unknown[]
      : [];

    const snowPrecip = Array.isArray(data["past3hsnowprecip-surface"])
      ? data["past3hsnowprecip-surface"] as unknown[]
      : [];

    const ptype = Array.isArray(data["ptype-surface"])
      ? data["ptype-surface"] as unknown[]
      : [];

    const windU = Array.isArray(data["wind_u-surface"])
      ? data["wind_u-surface"] as unknown[]
      : [];

    const windV = Array.isArray(data["wind_v-surface"])
      ? data["wind_v-surface"] as unknown[]
      : [];

    const hourly = timestamps
      .map((ts, index) => {
        const timestampMs = Number(ts);

        if (
          !Number.isFinite(timestampMs) ||
          timestampMs < startMs ||
          timestampMs > endMs
        ) {
          return null;
        }

        const temperature = windyTemperatureC(
          temp[index],
          units["temp-surface"],
        );

        const dewPoint = windyTemperatureC(
          dewpoint[index],
          units["dewpoint-surface"],
        );

        const precipitation3h = windyPrecipitationMm(
          precip[index],
          units["past3hprecip-surface"],
        );

        const snowPrecipitation3h = windyPrecipitationMm(
          snowPrecip[index],
          units["past3hsnowprecip-surface"],
        );

        // Windy liefert past3hprecip als 3-h-Akkumulation.
        // Für die bestehende Duschl-Risikologik wird auf einen
        // durchschnittlichen mm/h-Wert normalisiert.
        const precipitationPerHour =
          precipitation3h === null
            ? null
            : precipitation3h / 3;

        const condition = windyCondition(
          ptype[index],
          snowPrecipitation3h,
          precipitation3h,
        );

        const u = n(windU[index]);
        const v = n(windV[index]);

        const windSpeed =
          u !== null && v !== null
            ? Math.sqrt(u * u + v * v)
            : null;

        const base: Record<string, unknown> = {
          timestamp: new Date(timestampMs).toISOString(),
          temperature,
          dew_point: dewPoint,
          precipitation: precipitationPerHour,
          precipitation_probability: null,
          condition,
          icon: condition,
          wind_speed: windSpeed,
          source_interval_hours: 3,
          precipitation_3h_mm: precipitation3h,
          snow_precipitation_3h_mm: snowPrecipitation3h,
          precipitation_type: n(ptype[index]),
        };

        const risk = riskForHour(base);

        return {
          ...base,
          risk_level: risk.level,
          risk_reasons: risk.reasons,
        };
      })
      .filter(Boolean) as Array<Record<string, unknown>>;

    return {
      source: `Windy · ${windyModelLabel(model)}`,
      model,
      hourly,
      error: null,
    };
  } catch (error) {
    console.warn("Windy-Modellvergleich nicht verfügbar", error);

    return {
      source: `Windy · ${windyModelLabel(model)} nicht verfügbar`,
      model,
      hourly: [],
      error:
        error instanceof Error
          ? error.message
          : String(error),
    };
  }
}

async function fetchJson(url: URL): Promise<Record<string, unknown>> {
  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      "Accept": "application/json",
      "User-Agent": "DuschlService-Objektplattform/2.90",
      "Referer": "https://www.duschl-service.de/",
    },
  });

  const raw = await response.text();

  if (!response.ok) {
    throw new Error(
      `Wetterdienst HTTP ${response.status}: ${raw.slice(0, 300)}`,
    );
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Wetterdienst lieferte kein gültiges JSON.");
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      { success: false, error: "Nur POST erlaubt." },
      405,
    );
  }

  try {
    const authHeader = req.headers.get("Authorization") ?? "";

    if (!authHeader.toLowerCase().startsWith("bearer ")) {
      return jsonResponse(
        { success: false, error: "Anmeldung erforderlich." },
        401,
      );
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !supabaseAnonKey || !serviceRoleKey) {
      throw new Error("Supabase-Umgebung ist unvollständig.");
    }

    const userClient = createClient(
      supabaseUrl,
      supabaseAnonKey,
      {
        global: {
          headers: {
            Authorization: authHeader,
          },
        },
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    const serviceClient = createClient(
      supabaseUrl,
      serviceRoleKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    const body = await req.json().catch(() => ({}));

    const organizationId = String(body?.organization_id ?? "").trim();
    const objectId = String(body?.object_id ?? "").trim();
    const mode = String(body?.mode ?? "forecast").trim().toLowerCase();
    const force = body?.force === true;

    if (!organizationId || !objectId) {
      return jsonResponse(
        {
          success: false,
          error: "organization_id und object_id sind erforderlich.",
        },
        400,
      );
    }

    if (!["forecast", "snapshot"].includes(mode)) {
      return jsonResponse(
        {
          success: false,
          error: "mode muss forecast oder snapshot sein.",
        },
        400,
      );
    }

    // Nur der serverseitige Dienst mit exakt passendem Service-Key darf
    // ohne Benutzerkontext Forecasts abrufen. Leistungszuordnung bleibt Pflicht.
    let locationRows: any = null;
    let locationError: any = null;
    const internalForecast =
      mode === "forecast" && authHeader === `Bearer ${serviceRoleKey}`;
    if (internalForecast) {
      const assignment = await serviceClient
        .from("object_service_assignments")
        .select("object_id")
        .eq("organization_id", organizationId)
        .eq("object_id", objectId)
        .eq("process_type", "winter_service")
        .eq("active", true)
        .limit(1);
      if (assignment.error || !assignment.data?.length) {
        return jsonResponse({ success: false, error: "Keine aktive Winterdienst-Leistungszuordnung." }, 403);
      }
      const objectResult = await serviceClient
        .from("objects")
        .select("id,name,organization_id,street,postal_code,city,latitude,longitude,geocoded_at")
        .eq("id", objectId)
        .eq("active", true)
        .limit(1);
      locationError = objectResult.error;
      locationRows = (objectResult.data || []).map((o: any) => ({
        ...o, object_id: o.id, object_name: o.name, owner_organization_id: o.organization_id,
      }));
    } else {
      const result = await userClient.rpc(
        "get_winter_service_weather_location_v1",
        {
          p_organization_id: organizationId,
          p_object_id: objectId,
        },
      );
      locationRows = result.data;
      locationError = result.error;
    }

    if (locationError) {
      return jsonResponse(
        {
          success: false,
          error: locationError.message,
        },
        403,
      );
    }

    const location = Array.isArray(locationRows)
      ? locationRows[0]
      : locationRows;

    if (!location) {
      return jsonResponse(
        {
          success: false,
          error: "Objektstandort nicht gefunden.",
        },
        404,
      );
    }

    const latitude = n(location.latitude);
    const longitude = n(location.longitude);

    if (latitude === null || longitude === null) {
      return jsonResponse(
        {
          success: false,
          error:
            "Für dieses Objekt fehlen Koordinaten. Bitte Objektadresse prüfen und den Standort zuerst geokodieren.",
        },
        422,
      );
    }

    const address = [
      String(location.street ?? "").trim(),
      [
        String(location.postal_code ?? "").trim(),
        String(location.city ?? "").trim(),
      ].filter(Boolean).join(" "),
    ].filter(Boolean).join(", ");

    const baseUrl =
      (Deno.env.get("BRIGHTSKY_BASE_URL") ??
        "https://api.brightsky.dev")
        .replace(/\/+$/, "");

    if (mode === "forecast") {
      if (!force) {
        const { data: cached } = await serviceClient
          .from("winter_service_weather_cache")
          .select("forecast_payload,expires_at")
          .eq("organization_id", organizationId)
          .eq("object_id", objectId)
          .gt("expires_at", new Date().toISOString())
          .maybeSingle();

        if (cached?.forecast_payload?.assessment_version === ASSESSMENT_VERSION) {
          return jsonResponse({
            ...(cached.forecast_payload as Record<string, unknown>),
            success: true,
            cached: true,
          });
        }
      }

      const now = new Date();
      const horizon48 = new Date(now.getTime() + 48 * 60 * 60 * 1000);
      const requestEnd = new Date(now.getTime() + 72 * 60 * 60 * 1000);

      const weatherUrl = new URL(`${baseUrl}/weather`);
      weatherUrl.searchParams.set("lat", String(latitude));
      weatherUrl.searchParams.set("lon", String(longitude));
      weatherUrl.searchParams.set("date", toLocalDateString(now));
      weatherUrl.searchParams.set("last_date", toLocalDateString(requestEnd));
      weatherUrl.searchParams.set("tz", "Europe/Berlin");

      const alertsUrl = new URL(`${baseUrl}/alerts`);
      alertsUrl.searchParams.set("lat", String(latitude));
      alertsUrl.searchParams.set("lon", String(longitude));

      const startMs = now.getTime();
      const end48Ms = horizon48.getTime();

      const [weatherData, alertData, windyComparison] = await Promise.all([
        fetchJson(weatherUrl),
        fetchJson(alertsUrl).catch((error) => {
          console.warn("DWD-Warnungen nicht verfügbar", error);
          return { alerts: [], alerts_unavailable: true };
        }),
        fetchWindyComparisonForecast(
          latitude,
          longitude,
          startMs,
          end48Ms,
        ),
      ]);

      const allWeather = Array.isArray(weatherData.weather)
        ? weatherData.weather as Array<Record<string, unknown>>
        : [];

      const hourly = allWeather
        .filter((row) => {
          const t = new Date(String(row.timestamp ?? "")).getTime();
          return Number.isFinite(t) && t >= startMs && t <= end48Ms;
        })
        .map((row) => {
          const r = riskForHour(row);

          return {
            timestamp: row.timestamp ?? null,
            temperature: n(row.temperature),
            dew_point: n(row.dew_point),
            precipitation: n(row.precipitation),
            precipitation_probability:
              n(row.precipitation_probability),
            condition: row.condition ?? null,
            icon: row.icon ?? null,
            wind_speed: n(row.wind_speed),
            risk_level: r.level,
            risk_reasons: r.reasons,
          };
        });

      if (!hourly.length) {
        throw new Error(
          "Für die nächsten 48 Stunden stehen keine DWD-Prognosedaten zur Verfügung.",
        );
      }

      const hour24End = now.getTime() + 24 * 60 * 60 * 1000;

      const rows24 = hourly.filter((row) =>
        new Date(String(row.timestamp)).getTime() <= hour24End
      );

      const winterAlerts = normalizeWinterAlerts(alertData.alerts);

      const forecast24 = summarizeWindow(
        rows24 as Array<Record<string, unknown>>,
        winterAlerts, now.getTime(), hour24End,
      );

      const forecast48 = summarizeWindow(
        hourly as Array<Record<string, unknown>>,
        winterAlerts, now.getTime(), end48Ms,
      );

      const sources = Array.isArray(weatherData.sources)
        ? weatherData.sources as Array<Record<string, unknown>>
        : [];

      const forecastSource =
        sources.find((s) =>
          String(s.observation_type ?? "").toLowerCase() === "forecast"
        ) ??
        sources[0] ??
        {};

      const fetchedAt = new Date().toISOString();

      const result = {
        success: true,
        cached: false,
        assessment_version: ASSESSMENT_VERSION,
        provider: "Bright Sky",
        source: SOURCE_LABEL,
        object_id: objectId,
        object_name: location.object_name ?? "Objekt",
        address,
        latitude,
        longitude,
        station_name: forecastSource.station_name ?? null,
        station_distance_m: n(forecastSource.distance),
        fetched_at: fetchedAt,
        forecast_24h: forecast24,
        forecast_48h: forecast48,
        winter_alerts: winterAlerts,
        alerts_available: alertData.alerts_unavailable !== true && Array.isArray(alertData.alerts),
        hourly,

        // Multi-Source-Vergleich:
        // Das Frontend 2.90 berechnet daraus transparent den Confidence-Score.
        comparison_source: windyComparison.source,
        comparison_model: windyComparison.model,
        comparison_hourly: windyComparison.hourly,
        comparison_error: windyComparison.error,
        model_comparison: {
          source: windyComparison.source,
          model: windyComparison.model,
          status:
            windyComparison.hourly.length > 0
              ? "available"
              : "unavailable",
          error: windyComparison.error,
        },

        risk_method:
          "Primäre operative Risikobewertung aus DWD/Bright-Sky-Daten. Windy dient ausschließlich als optionaler Modellvergleich und verändert die DWD-Risikostufe nicht automatisch.",
      };

      const expiresAt = new Date(
        Date.now() + CACHE_MINUTES * 60 * 1000,
      ).toISOString();

      const { error: cacheError } = await serviceClient
        .from("winter_service_weather_cache")
        .upsert(
          {
            organization_id: organizationId,
            object_id: objectId,
            forecast_payload: result,
            risk_24h:
              String(forecast24.risk_level ?? "green"),
            risk_48h:
              String(forecast48.risk_level ?? "green"),
            source: SOURCE_LABEL,
            fetched_at: fetchedAt,
            expires_at: expiresAt,
          },
          {
            onConflict: "organization_id,object_id",
          },
        );

      if (cacheError) {
        console.warn(
          "Wettercache konnte nicht gespeichert werden",
          cacheError,
        );
      }

      return jsonResponse(result);
    }


    // ========================================================
    // SNAPSHOT BEIM EINSATZSTART
    // ========================================================

    const currentUrl = new URL(`${baseUrl}/current_weather`);
    currentUrl.searchParams.set("lat", String(latitude));
    currentUrl.searchParams.set("lon", String(longitude));

    const alertsUrl = new URL(`${baseUrl}/alerts`);
    alertsUrl.searchParams.set("lat", String(latitude));
    alertsUrl.searchParams.set("lon", String(longitude));

    let currentData: Record<string, unknown> = {};
    let currentError: unknown = null;

    try {
      currentData = await fetchJson(currentUrl);
    } catch (error) {
      currentError = error;
      console.warn("Bright-Sky current_weather nicht verfügbar; nutze Stundenwert-Fallback.", error);
    }

    const alertData = await fetchJson(alertsUrl).catch((error) => {
      console.warn("DWD-Warnungen nicht verfügbar", error);
      return { alerts: [] };
    });

    let current =
      currentData.weather &&
      typeof currentData.weather === "object"
        ? currentData.weather as Record<string, unknown>
        : null;

    let currentSources = Array.isArray(currentData.sources)
      ? currentData.sources as Array<Record<string, unknown>>
      : [];

    // Robuster Fallback:
    // Wenn /current_weather für den Standort keine Beobachtung liefert,
    // wird der zeitlich nächste Stundenwert aus /weather verwendet.
    if (!current) {
      const now = new Date();
      const fallbackUrl = new URL(`${baseUrl}/weather`);
      fallbackUrl.searchParams.set("lat", String(latitude));
      fallbackUrl.searchParams.set("lon", String(longitude));
      fallbackUrl.searchParams.set("date", toLocalDateString(now));
      fallbackUrl.searchParams.set("last_date", toLocalDateString(now));
      fallbackUrl.searchParams.set("tz", "Europe/Berlin");

      const fallbackData = await fetchJson(fallbackUrl);
      const rows = Array.isArray(fallbackData.weather)
        ? fallbackData.weather as Array<Record<string, unknown>>
        : [];

      const nowMs = now.getTime();
      const ranked = rows
        .map((row) => ({
          row,
          distance:
            Math.abs(new Date(String(row.timestamp ?? "")).getTime() - nowMs),
        }))
        .filter((x) => Number.isFinite(x.distance))
        .sort((a, b) => a.distance - b.distance);

      current = ranked[0]?.row ?? null;
      currentSources = Array.isArray(fallbackData.sources)
        ? fallbackData.sources as Array<Record<string, unknown>>
        : [];

      if (!current) {
        const baseMessage =
          currentError instanceof Error ? currentError.message : String(currentError ?? "");
        throw new Error(
          `Aktuelle Wetterlage konnte weder über current_weather noch über den Stundenwert-Fallback geladen werden.${baseMessage ? ` Ursache: ${baseMessage}` : ""}`,
        );
      }
    }

    const currentRisk = riskForHour(current);
    const winterAlerts = normalizeWinterAlerts(alertData.alerts);
    const officialRisk = alertRisk(winterAlerts);

    const riskLevel = maxLevel(
      currentRisk.level,
      officialRisk.level,
    );

    const reasons = unique([
      ...currentRisk.reasons,
      ...officialRisk.reasons,
    ]);

    const station = currentSources[0] ?? {};

    const temperature = n(current.temperature);
    const precipitation = n(current.precipitation);

    const summary = [
      temperature === null
        ? null
        : `${temperature.toFixed(1)} °C`,
      conditionGerman(current.condition),
      precipitation === null
        ? null
        : `${precipitation.toFixed(1)} mm/h`,
      `Risiko ${riskLabel(riskLevel)}`,
    ].filter(Boolean).join(" · ");

    const capturedAt = new Date().toISOString();

    const snapshot = {
      captured_at: capturedAt,
      source: SOURCE_LABEL,
      object_id: objectId,
      object_name: location.object_name ?? "Objekt",
      address,
      latitude,
      longitude,
      station_name: station.station_name ?? null,
      station_distance_m: n(station.distance),
      observation_timestamp: current.timestamp ?? null,
      temperature,
      dew_point: n(current.dew_point),
      precipitation,
      condition: current.condition ?? null,
      icon: current.icon ?? null,
      relative_humidity: n(current.relative_humidity),
      wind_speed: n(current.wind_speed),
      wind_gust_speed: n(current.wind_gust_speed),
      risk_level: riskLevel,
      risk_reasons: reasons,
      winter_alerts: winterAlerts,
    };

    return jsonResponse({
      success: true,
      mode: "snapshot",
      source: SOURCE_LABEL,
      captured_at: capturedAt,
      summary,
      risk_level: riskLevel,
      reasons,
      snapshot,
    });
  } catch (error) {
    console.error(error);

    return jsonResponse(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : String(error),
      },
      500,
    );
  }
});

