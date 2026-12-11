// ============================================================
// DUSCHL SERVICE OBJEKTPLATTFORM
// EDGE FUNCTION: process-notification-outbox
// VERSION 2.76.3 – Einsatzdatum direkt im Betreff der Winterdienst-Wetter- und Ausrückmails
// 2.75:
// - Winterdienst-Wetterupdates und Ausrückmails rendern bewusstes <strong> HTML statt es als Text zu escapen.
//
// KUMULATIV AUS 2.26.6.11:
// - Mandanten-CC
// - Standardtour-, Einzeltour- und Hybridtour-Mails
// - Winterdienst-Zuweisungs-/Änderungsmails
// - T-1-Erinnerungen
// - Standardtour-Arbeitsvorrat
// Keine fachliche Änderung am Notification-Processor in 2.26.6.13.
//
// KUMULATIV AUS 2.26.6.9:
// - Mandanten-CC
// - Standardtour-Zuweisungs-/Änderungsmails
// - Winterdienst-Zuweisungs-/Änderungsmails
// - T-1-Erinnerungen Standardtour + Winterdienst
// - Standardtour-Arbeitsvorrat in Mail
// Keine fachliche Änderung am Notification-Processor in 2.26.6.10.
//
// Ergänzung:
// - operation_run.assigned erhält eine eigene Standardtour-Mail
// - Inhalt analog Winterdienst: Tour, Datum, Startzeit, Status,
//   Stopps, Objekte, Leistungen, Verantwortlicher, Zuweisungszeitpunkt,
//   Route und Deep Link
// - winter_service_run.created bleibt unverändert erhalten
// - winter_service_run.dispatched: verbindlicher Ausrückauftrag an den zugewiesenen Mitarbeiter
// - Bewohner-Statusmails an externe, nicht registrierte Empfänger:
//   resident_report.resident_received
//   resident_report.resident_completed
//   resident_report.resident_closed_unresolved
// - externe Bewohner-E-Mails werden bewusst ohne Mandanten-CC versendet
// - bestehende Einzelbenachrichtigungen und Digest-Verarbeitung bleiben erhalten
//
// 2.70:
// - automatische Wetterkommunikation für geplante Winterdienst-Tagestouren
// - Wetterhinweise nur mit konkreter Begründung; keine automatische Einsatzfreigabe
// - Mail bei Lageänderung; bei anhaltend GELB/ROT zusätzlich max. alle 6 Stunden
// - Entwarnung bei Rückkehr auf GRÜN
// - Vorwarnphase endet automatisch, sobald der Einsatz ausgelöst wurde
//
// 2.72:
// - deaktivierte Mandanten sind eine harte Versandsperre
// - Einzelmails, Bewohner-Statusmails und Digests werden nicht mehr gesendet
// - bereits vorhandene Queue-Einträge werden als unterdrückt abgeschlossen
// - Winterdienst-Wetterupdates für deaktivierte Mandanten werden nicht mehr erzeugt
//
// 2.73:
// - Persönliche Plattformmitteilungen lösen optional eine sofortige E-Mail aus
// - Event: user_message.received
// - Mail enthält Absender, Objektbezug, Titel und vollständigen Nachrichtentext
// - Deep Link öffnet den persönlichen Mitteilungsbereich
//
// 2.74:
// - Neue reportfähige Maßnahmen-/Baudokumentation informiert definierte Objektkontakte
// - Event: object_documentation.entry_created
// - Mail enthält Objekt, Dokumentation, Phase, Ersteller und Notiz
// ============================================================

declare const Deno: any;

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY")!;
const CRON_SECRET = Deno.env.get("CRON_SECRET")!;

const FROM_EMAIL =
  "Duschl Service Objektplattform <system@notify.duschl-service.de>";

const TEST_RECIPIENT = "Duschl-service@gmx.de";


/*
 * ========================================================
 * SERVICE ROLE KEY
 * ========================================================
 */

function serviceKey() {
  const raw =
    Deno.env.get("SUPABASE_SECRET_KEYS") || "";

  try {
    const parsed = JSON.parse(raw);

    return (
      parsed.default ||
      parsed.secret ||
      Object.values(parsed)[0]
    );
  } catch {
    return raw;
  }
}

const SERVICE_KEY =
  String(serviceKey() || "");


/*
 * ========================================================
 * SUPABASE REST HEADERS
 * ========================================================
 */

const headers = () => ({
  apikey: SERVICE_KEY,

  Authorization:
    `Bearer ${SERVICE_KEY}`,

  "Content-Type":
    "application/json",
});


/*
 * ========================================================
 * HTML / FORMATIERUNG
 * ========================================================
 */

function esc(v: unknown) {
  return String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
      })[c]!,
  );
}


function fmtDateTime(v: unknown) {
  if (!v) return "—";

  const d = new Date(String(v));

  if (Number.isNaN(d.getTime())) {
    return "—";
  }

  return (
    new Intl.DateTimeFormat(
      "de-DE",
      {
        timeZone: "Europe/Berlin",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      },
    ).format(d) + " Uhr"
  );
}


function fmtDate(v: unknown) {
  if (!v) return "—";

  const d = new Date(`${String(v).slice(0, 10)}T12:00:00`);

  if (Number.isNaN(d.getTime())) {
    return String(v);
  }

  return new Intl.DateTimeFormat(
    "de-DE",
    {
      timeZone: "Europe/Berlin",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    },
  ).format(d);
}


function fmtTime(v: unknown) {
  if (!v) return "—";

  const s =
    String(v).trim();

  const m =
    s.match(/^(\d{1,2}):(\d{2})/);

  if (!m) {
    return s;
  }

  return `${m[1].padStart(2, "0")}:${m[2]} Uhr`;
}


function greeting(_name: unknown) {
  return "Guten Tag,";
}


function winterActionLabel(v: unknown) {
  const key =
    String(v ?? "").trim();

  return ({
    control: "Kontrollfahrt",
    grit: "Streuen",
    clear: "Räumen",
    clear_and_grit: "Räumen + Streuen",
  } as Record<string, string>)[key] || key || "—";
}




function button(
  link: unknown,
  label: string,
) {
  if (!link) return "";

  return `
    <p style="margin:24px 0">
      <a
        href="${esc(link)}"
        style="
          display:inline-block;
          background:#111827;
          color:#fff;
          text-decoration:none;
          padding:12px 18px;
          border-radius:8px;
          font-weight:600
        "
      >
        ${esc(label)}
      </a>
    </p>
  `;
}


function row(
  label: string,
  value: unknown,
) {
  if (
    value === null ||
    value === undefined ||
    String(value).trim() === ""
  ) {
    return "";
  }

  return `
    <tr>
      <td
        style="
          padding:6px 14px 6px 0;
          color:#6b7280;
          vertical-align:top
        "
      >
        ${esc(label)}
      </td>

      <td
        style="
          padding:6px 0;
          font-weight:600
        "
      >
        ${esc(value)}
      </td>
    </tr>
  `;
}


function winterRouteList(routeText: unknown) {
  const raw =
    String(routeText ?? "")
      .trim();

  if (!raw) {
    return "";
  }

  const stops =
    raw
      .split(/\s*→\s*/)
      .map((s) => s.trim())
      .filter(Boolean);

  if (!stops.length) {
    return "";
  }

  return `
    <div
      style="
        margin:18px 0;
        padding:14px 16px;
        border:1px solid #e5e7eb;
        border-radius:10px;
        background:#f9fafb;
      "
    >
      <div
        style="
          color:#6b7280;
          font-size:14px;
          margin-bottom:8px;
        "
      >
        Route
      </div>

      <ol
        style="
          margin:0;
          padding-left:22px;
        "
      >
        ${stops.map((stop) => {
          const cleaned =
            stop.replace(
              /^\s*\d+\.\s*/,
              "",
            );

          const parts =
            cleaned.split(/\s+–\s+/);

          const name =
            parts.shift() || cleaned;

          const address =
            parts.join(" – ");

          return `
            <li
              style="
                margin:0 0 10px 0;
                padding-left:4px;
              "
            >
              <div
                style="
                  font-weight:700;
                  color:#111827;
                "
              >
                ${esc(name)}
              </div>

              ${
                address
                  ? `
                    <div
                      style="
                        margin-top:2px;
                        color:#4b5563;
                        font-size:14px;
                        line-height:1.4;
                      "
                    >
                      ${esc(address)}
                    </div>
                  `
                  : ""
              }
            </li>
          `;
        }).join("")}
      </ol>
    </div>
  `;
}


function operationRouteList(routeText: unknown) {
  const raw =
    String(routeText ?? "")
      .trim();

  if (!raw) {
    return "";
  }

  const stops =
    raw
      .split(/\s*→\s*/)
      .map((s) => s.trim())
      .filter(Boolean);

  if (!stops.length) {
    return "";
  }

  return `
    <div
      style="
        margin:18px 0;
        padding:14px 16px;
        border:1px solid #e5e7eb;
        border-radius:10px;
        background:#f9fafb;
      "
    >
      <div
        style="
          color:#6b7280;
          font-size:14px;
          margin-bottom:8px;
        "
      >
        Tourreihenfolge
      </div>

      <ol
        style="
          margin:0;
          padding-left:22px;
        "
      >
        ${stops.map((stop) => {
          const cleaned =
            stop.replace(
              /^\s*\d+\.\s*/,
              "",
            );

          return `
            <li
              style="
                margin:0 0 10px 0;
                padding-left:4px;
              "
            >
              <div
                style="
                  font-weight:700;
                  color:#111827;
                  line-height:1.45;
                "
              >
                ${esc(cleaned)}
              </div>
            </li>
          `;
        }).join("")}
      </ol>
    </div>
  `;
}


function operationWorkqueueList(workqueue: any) {
  const items =
    Array.isArray(workqueue?.items)
      ? workqueue.items
      : [];

  if (!items.length) {
    return `
      <div
        style="
          margin:18px 0;
          padding:12px 14px;
          border:1px solid #d1fae5;
          border-radius:10px;
          background:#ecfdf5;
          color:#166534;
        "
      >
        <strong>Arbeitsvorrat:</strong>
        Für die Objekte dieser Tour sind aktuell keine offenen Aufgaben hinterlegt.
      </div>
    `;
  }

  return `
    <div
      style="
        margin:18px 0;
        padding:14px 16px;
        border:1px solid #fde68a;
        border-radius:10px;
        background:#fffbeb;
      "
    >
      <div
        style="
          color:#92400e;
          font-size:14px;
          font-weight:700;
          margin-bottom:10px;
        "
      >
        Offener Arbeitsvorrat · ${items.length}
      </div>

      <ol
        style="
          margin:0;
          padding-left:22px;
        "
      >
        ${items.map((item: any) => {
          const due =
            item?.due_date
              ? fmtDate(item.due_date)
              : "ohne Fälligkeit";

          const owner =
            item?.owner_name
              ? ` · ${esc(item.owner_name)}`
              : "";

          const note =
            item?.work_note
              ? `<div style="margin-top:3px;color:#6b7280;font-size:13px">${esc(item.work_note)}</div>`
              : "";

          return `
            <li style="margin:0 0 12px 0;padding-left:4px">
              <div style="font-weight:700;color:#111827">
                ${esc(item?.object_name || "Objekt")} · ${esc(item?.title || "Aufgabe")}
              </div>
              <div style="margin-top:2px;color:#4b5563;font-size:13px">
                Status: ${esc(item?.status || "offen")} · Fällig: ${esc(due)}${owner}
              </div>
              ${note}
            </li>
          `;
        }).join("")}
      </ol>
    </div>
  `;
}


function readinessBadge(status: unknown, label: unknown) {
  const key =
    String(status ?? "")
      .toLowerCase();

  const style =
    key === "ready"
      ? {
          background: "#ecfdf3",
          border: "#86efac",
          color: "#166534",
        }
      : key === "not_ready"
        ? {
            background: "#fff1f2",
            border: "#fda4af",
            color: "#9f1239",
          }
        : {
            background: "#fffbeb",
            border: "#fcd34d",
            color: "#92400e",
          };

  return `
    <span
      style="
        display:inline-block;
        padding:7px 11px;
        border:1px solid ${style.border};
        border-radius:999px;
        background:${style.background};
        color:${style.color};
        font-weight:700;
      "
    >
      ${esc(label || "PRÜFEN")}
    </span>
  `;
}


function readinessDetails(items: unknown) {
  if (!Array.isArray(items) || !items.length) {
    return "";
  }

  return `
    <ul
      style="
        margin:10px 0 0 20px;
        padding:0;
        color:#4b5563;
      "
    >
      ${items.map((item) => `
        <li style="margin:4px 0">
          ${esc(item)}
        </li>
      `).join("")}
    </ul>
  `;
}



function winterHourlyBriefing(p: any) {
  if (!p.weather_captured_at && !p.weather_24h_level && !p.weather_48h_level && !p.weather_24h_label && !p.weather_48h_label) return "";
  const hours = Array.isArray(p.weather_hourly) ? p.weather_hourly : [];
  const warnings = Array.isArray(p.weather_warning_lines) ? p.weather_warning_lines : [];
  return (hours.length ? '<div style="margin:12px 0"><strong>Stundenprognose ab Einsatzbeginn</strong><ul>' +
    hours.map((h: any) => '<li>' + esc(fmtDateTime(h.timestamp)) + ' · ' +
      esc(h.min_temperature == null ? "Temperatur n. v." : Number(h.min_temperature).toFixed(1)+" °C") +
      ' · ' + esc(h.max_probability == null ? "Niederschlag n. v." : "Niederschlag "+Math.round(h.max_probability)+" %") +
      ' · ' + esc(winterRiskLabel(h.risk)) + (h.snow ? ' · Schneesignal' : '') +
      ' · ' + esc(h.object_count) + '/' + esc(p.route_object_count) + ' Objekte</li>').join('')+'</ul></div>' :
      '<p>Stundenprognose zum Einsatzbeginn nicht verfügbar. Wetterlage im Cockpit prüfen.</p>') +
    (warnings.length ? '<strong>Amtliche Winterwarnungen</strong><ul>'+warnings.map((x:unknown)=>'<li>'+esc(x)+'</li>').join('')+'</ul>' : '');
}

function winterWeatherBriefing(p: any) {
  if (!p.weather_captured_at && !p.weather_24h_level && !p.weather_48h_level && !p.weather_24h_label && !p.weather_48h_label) {
    return `<div style="margin:18px 0;padding:14px 16px;border:1px solid #e5e7eb;border-radius:10px;background:#f9fafb"><strong>Einsatzlage</strong><table style="width:100%;border-collapse:collapse">${row("Status",p.run_status || "Geplant")}</table><p><strong>Aktuelle Wetterprognose nicht verfügbar.</strong> Wetterlage vor Ort bzw. im Wettercockpit prüfen. Fehlende Daten bedeuten keine Entwarnung.</p></div>`;
  }
  const minTemp =
    p.min_temperature_24h === null ||
    p.min_temperature_24h === undefined
      ? "—"
      : `${Number(p.min_temperature_24h).toFixed(1)} °C`;

  const precip =
    p.max_precipitation_probability_24h === null ||
    p.max_precipitation_probability_24h === undefined
      ? "—"
      : `${Math.round(Number(p.max_precipitation_probability_24h))} %`;

  const firstRisk =
    p.first_winter_risk_at
      ? fmtDateTime(p.first_winter_risk_at)
      : "—";

  const weatherStand =
    p.weather_captured_at
      ? fmtDateTime(p.weather_captured_at)
      : "—";

  return `
    <div
      style="
        margin:18px 0;
        padding:14px 16px;
        border:1px solid #e5e7eb;
        border-radius:10px;
        background:#f9fafb;
      "
    >
      <div
        style="
          font-weight:700;
          margin-bottom:10px;
        "
      >
        Einsatzlage
      </div>

      <table
        style="
          border-collapse:collapse;
          width:100%;
        "
      >
        ${row("Status", p.run_status || "Geplant")}
        ${row("Forecast 24 h", p.weather_24h_label || "Nicht verfügbar")}
        ${row("Forecast 48 h", p.weather_48h_label || "Nicht verfügbar")}
        ${row("Min. Temperatur 24 h", minTemp)}
        ${row("Max. Niederschlagswahr.", precip)}
        ${row("Erstes Winterrisiko", firstRisk)}
        ${row("Gemeldete DWD-Warnungen", p.dwd_warning_count ?? "Nicht verfügbar")}
        ${row("DWD-Warnabdeckung", p.dwd_alert_coverage_label)}
        ${row("Schneesignal", p.snow_forecast_label || "Nicht verfügbar")}
        ${row("Abdeckung", p.weather_coverage_label)}
        ${row("Aktualität", p.weather_snapshot_label)}
        ${row("Datenquelle", "DWD via Bright Sky")}
        ${row("Wetterstand", weatherStand)}
      </table>

      <div
        style="
          margin-top:14px;
          color:#6b7280;
          font-size:14px;
        "
      >
        Bereitschaftsindex
      </div>

      <div style="margin-top:6px">
        ${readinessBadge(
          p.readiness_status,
          p.readiness_label,
        )}
      </div>

      ${readinessDetails(
        p.readiness_details,
      )}
    </div>
  `;
}


function shell(
  greet: string,
  intro: string,
  rows: string,
  action: string,
  outro: string,
  introHtml = false,
) {
  return `
    <div
      style="
        font-family:Arial,sans-serif;
        max-width:680px;
        margin:auto;
        color:#111827;
        line-height:1.5
      "
    >
      <p>${greet}</p>

      <p>${introHtml ? intro : esc(intro)}</p>

      <table
        style="
          border-collapse:collapse;
          margin:18px 0
        "
      >
        ${rows}
      </table>

      ${action}

      <p>${esc(outro)}</p>

      <p style="margin-top:28px">
        Freundliche Grüße<br>
        <strong>Duschl Service Objektplattform</strong>
      </p>
    </div>
  `;
}


/*
 * ========================================================
 * EINZELMAIL-INHALTE
 * ========================================================
 */

function mailFor(
  eventType: string,
  p: any,
  recipientName: string,
) {
  const objectName =
    p.object_name || "Objekt";

  const greet =
    greeting(recipientName);


  if (eventType === "resident_report.supporter_confirmation") {
    return {subject:"Bestätigung: Dieses Problem betrifft Sie auch – "+objectName,
      html:shell(greet,"Ihre zusätzliche Betroffenheit wurde für eine bereits bestehende Meldung erfasst.",
        row("Objekt",objectName)+row("Kategorie",p.category)+row("Erfasst am",fmtDateTime(p.event_at)),
        "","Sie erhalten bei Abschluss eine weitere Benachrichtigung, sofern Ihre E-Mail-Adresse hinterlegt ist.")};
  }
  if (eventType === "resident_report.supporter_admin" || eventType === "resident_report.new_admin") {
    return {subject:(eventType==="resident_report.new_admin"?"Neue Bewohnermeldung":"Weitere betroffene Person")+" – "+objectName,
      html:shell(greet,eventType==="resident_report.new_admin"?"Eine neue Bewohnermeldung ist eingegangen.":"Ein weiterer Bewohner hat sich einer bestehenden Meldung angeschlossen.",
        row("Objekt",objectName)+row("Kategorie",p.category)+row("Betroffene gesamt",p.affected_count)+row("Zeitpunkt",fmtDateTime(p.event_at)),
        "","Bitte prüfen Sie die Meldung in der Objektplattform.")};
  }
  /*
   * MASSNAHMEN-/BAUDOKUMENTATION
   */

  if (eventType === "object_documentation.entry_created") {
    const objectName =
      String(p.object_name || "Objekt").trim();

    const documentationTitle =
      String(p.documentation_title || "Maßnahmen-/Baudokumentation").trim();

    const creator =
      String(p.creator_name || "Benutzer").trim();

    const phase =
      String(p.phase || "").trim();

    const note =
      String(p.note || "").trim();

    return {
      subject:
        `Neue Baudokumentation – ${objectName}`,

      html: shell(
        greet,

        `Für ${esc(objectName)} wurde ein neuer Eintrag in der Maßnahmen-/Baudokumentation erfasst.`,

        row("Objekt", objectName) +
          row("Dokumentation", documentationTitle) +
          row("Phase", phase) +
          row("Erfasst von", creator) +
          row("Zeitpunkt", fmtDateTime(p.occurred_at)) +
          row("Notiz", note),

        button(
          p.deep_link,
          "Dokumentation in der Plattform öffnen",
        ),

        "Diese Benachrichtigung erhalten Sie aufgrund Ihrer am Objekt hinterlegten Kontaktfunktion. Die E-Mail-Benachrichtigung kann in den persönlichen Benachrichtigungseinstellungen deaktiviert werden.",
      ),
    };
  }


  /*
   * PERSÖNLICHE MITTEILUNG
   */

  if (eventType === "user_message.received") {
    const title =
      String(p.title || "Neue Mitteilung").trim();

    const sender =
      String(p.sender_name || "Benutzer").trim();

    const message =
      String(p.message || "").trim();

    return {
      subject:
        `Neue Mitteilung – ${title}`,

      html: shell(
        greet,

        `Sie haben eine neue persönliche Mitteilung von ${esc(sender)} erhalten.`,

        row("Von", sender) +
          row("Objekt", p.object_name) +
          row("Titel", title) +
          row(
            "Eingegangen am",
            fmtDateTime(p.event_at),
          ) +
          row(
            "Nachricht",
            message,
          ),

        button(
          p.deep_link,
          "Mitteilung in der Plattform öffnen",
        ),

        "Sie können die Mitteilung in der Objektplattform lesen, als gelesen markieren und – sofern für Ihre Rolle vorgesehen – darauf antworten.",
      ),
    };
  }


  /* INTERNE LEISTUNGSABNAHME */
  if (eventType === "task_acceptance.required") {
    return {
      subject: `Leistungsabnahme erforderlich – ${objectName}`,
      html: shell(
        greet,
        `Eine durchgeführte Aufgabe am Objekt ${objectName} wartet auf Ihre Abnahme.`,
        row("Aufgabe", p.title) +
          row("Festgestelltes Problem", p.problem_description || "Keine Problembeschreibung hinterlegt") +
          row("Ort", p.problem_location || "Kein genauer Ort hinterlegt") +
          row("Durchgeführte Maßnahme", p.performed_work || p.work_note || "Kein aussagekräftiger Ausführungsnachweis hinterlegt") +
          row("Vorhandene Foto-Nachweise", p.proof_count ? String(p.proof_count) + " – in der Objektplattform prüfen" : "Keine nachgewiesen") +
          row("Ausgeführt durch", p.worker_name) +
          row("Erledigt am", fmtDateTime(p.event_at)),
        button(p.deep_link, "Abnahme prüfen"),
        "Bitte prüfen Sie den Leistungsnachweis und entscheiden Sie zwischen Abnehmen und Nacharbeit erforderlich."
      )
    };
  }

  /*
   * ENTSCHEIDUNG / FREIGABE
   */

  if (eventType === "decision.required") {
    return {
      subject:
        `Entscheidung erforderlich – ${objectName}`,

      html: shell(
        greet,

        `Für das Objekt ${objectName} wurde eine Feststellung dokumentiert, für die Ihre Entscheidung bzw. Freigabe erforderlich ist.`,

        row("Feststellung", p.title) +
          row("Priorität", p.priority) +
          row(
            "Festgestellt durch",
            p.source_organization_name,
          ) +
          row(
            "Dokumentiert am",
            fmtDateTime(p.event_at),
          ) +
          row(
            "Empfohlene Maßnahme",
            p.recommended_action,
          ),

        button(
          p.deep_link,
          "Vorgang direkt öffnen",
        ),

        "Bitte prüfen Sie die Feststellung und treffen Sie Ihre Entscheidung direkt in der Objektplattform.",
      ),
    };
  }



  /*
   * BEWOHNER: EINGANGSBESTÄTIGUNG
   */

  if (
    eventType ===
    "resident_report.resident_received"
  ) {
    return {
      subject:
        `Ihre Meldung ist eingegangen – ${objectName}`,

      html: shell(
        greet,

        `Vielen Dank. Ihre Meldung zum Objekt ${objectName} ist bei uns eingegangen.`,

        row("Referenz", p.report_reference) +
          row("Objekt", objectName) +
          row("Kategorie", p.category) +
          row(
            "Eingegangen am",
            fmtDateTime(p.event_at),
          ),

        "",

        "Ihre Meldung wird geprüft und an die zuständige Stelle weitergegeben. Sie erhalten eine weitere E-Mail, sobald die Meldung abgeschlossen wurde.",
      ),
    };
  }


  /*
   * BEWOHNER: ERLEDIGT
   */

  if (
    eventType ===
    "resident_report.resident_completed"
  ) {
    return {
      subject:
        `Ihre Meldung wurde erledigt – ${objectName}`,

      html: shell(
        greet,

        `Ihre Meldung zum Objekt ${objectName} wurde abgeschlossen.`,

        row("Referenz", p.report_reference) +
          row("Objekt", objectName) +
          row("Kategorie", p.category) +
          row("Status", "Erledigt") +
          row(
            "Abgeschlossen am",
            fmtDateTime(p.event_at),
          ),

        "",

        "Der Vorgang ist damit abgeschlossen. Vielen Dank für Ihre Meldung.",
      ),
    };
  }


  /*
   * BEWOHNER: GESCHLOSSEN OHNE ERLEDIGUNG
   */

  if (
    eventType ===
    "resident_report.resident_closed_unresolved"
  ) {
    return {
      subject:
        `Ihre Meldung wurde geschlossen – ${objectName}`,

      html: shell(
        greet,

        `Ihre Meldung zum Objekt ${objectName} wurde abgeschlossen, ohne dass eine weitere Ausführung dokumentiert wurde.`,

        row("Referenz", p.report_reference) +
          row("Objekt", objectName) +
          row("Kategorie", p.category) +
          row(
            "Status",
            "Geschlossen ohne Erledigung",
          ) +
          row(
            "Abschlussgrund",
            p.closure_reason,
          ) +
          row(
            "Abgeschlossen am",
            fmtDateTime(p.event_at),
          ),

        "",

        "Wenn das gemeldete Problem weiterhin besteht, können Sie über den QR-Code am Objekt eine neue Meldung erfassen.",
      ),
    };
  }


  /*
   * BEWOHNERMELDUNG AUTOMATISCH ZUGEORDNET
   */

  if (
    eventType ===
    "resident_report.routed"
  ) {
    return {
      subject:
        `Neue Bewohnermeldung – ${objectName}`,

      html: shell(
        greet,

        `Für das Objekt ${objectName} ist eine neue Bewohnermeldung eingegangen und wurde automatisch zugeordnet.`,

        row("Kategorie", p.category) +
          row(
            "Eingegangen am",
            fmtDateTime(p.event_at),
          ) +
          row(
            "Zuständiger Dienstleister",
            p.target_organization_name,
          ),

        button(
          p.deep_link,
          "Meldung direkt öffnen",
        ),

        "Die Meldung und ihren aktuellen Bearbeitungsstand finden Sie in der Objektplattform.",
      ),
    };
  }


  /*
   * BEWOHNERMELDUNG NICHT ZUORDENBAR
   */

  if (
    eventType ===
    "resident_report.unroutable"
  ) {
    return {
      subject:
        `Handlungsbedarf: Bewohnermeldung nicht zuordenbar – ${objectName}`,

      html: shell(
        greet,

        `Für das Objekt ${objectName} konnte eine neue Bewohnermeldung keinem eindeutigen Dienstleister zugeordnet werden.`,

        row("Kategorie", p.category) +
          row(
            "Eingegangen am",
            fmtDateTime(p.event_at),
          ) +
          row(
            "Grund",
            p.routing_reason,
          ),

        button(
          p.deep_link,
          "Meldung direkt öffnen",
        ),

        "Bitte prüfen Sie die Meldung und legen Sie die weitere Bearbeitung fest.",
      ),
    };
  }


  /*
   * NEUER AUFTRAG
   */

  if (
    eventType ===
    "work_order.created"
  ) {
    return {
      subject:
        `Neuer Auftrag – ${objectName}`,

      html: shell(
        greet,

        `Für das Objekt ${objectName} wurde Ihnen ein neuer Auftrag übermittelt.`,

        row("Auftrag", p.title) +
          row(
            "Auftraggeber",
            p.source_organization_name,
          ) +
          row(
            "Priorität",
            p.priority,
          ) +
          row(
            "Übermittelt am",
            fmtDateTime(p.event_at),
          ),

        button(
          p.deep_link,
          "Auftrag direkt öffnen",
        ),

        "Bitte prüfen Sie den Auftrag und bearbeiten Sie ihn in der Objektplattform.",
      ),
    };
  }


  /*
   * AUFTRAG ZURÜCKGEGEBEN
   */

  if (
    eventType ===
    "work_order.returned"
  ) {
    return {
      subject:
        `Handlungsbedarf: Auftrag zurückgegeben – ${objectName}`,

      html: shell(
        greet,

        `Ein Auftrag für das Objekt ${objectName} wurde an Sie zurückgegeben.`,

        row("Auftrag", p.title) +
          row(
            "Zurückgegeben durch",
            p.source_organization_name,
          ) +
          row(
            "Rückgabegrund",
            p.reason,
          ) +
          row(
            "Zurückgegeben am",
            fmtDateTime(p.event_at),
          ),

        button(
          p.deep_link,
          "Auftrag direkt öffnen",
        ),

        "Bitte prüfen Sie die Rückgabe und legen Sie die weitere Bearbeitung fest.",
      ),
    };
  }


  /*
   * STANDARDTOUR · ERINNERUNG FÜR MORGEN
   */

  if (
    eventType ===
    "operation_run.reminder"
  ) {
    const tourName =
      p.tour_name ||
      "Tour";

    return {
      subject:
        `Erinnerung: Tour morgen – ${tourName}`,

      html: shell(
        greet,

        "Erinnerung: Für morgen ist Ihnen folgende Tour zugewiesen.",

        row(
          "Tour",
          tourName,
        ) +
          row(
            "Datum",
            fmtDate(p.service_date),
          ) +
          row(
            "Startzeit",
            fmtTime(p.start_time),
          ) +
          row(
            "Status",
            p.run_status || "Geplant",
          ) +
          row(
            "Stopps",
            p.stop_count,
          ) +
          row(
            "Objekte",
            p.object_count,
          ) +
          row(
            "Leistungen",
            p.services_text,
          ),

        operationRouteList(
          p.route_text,
        ) +
          operationWorkqueueList(
            p.open_workqueue,
          ) +
          button(
            p.deep_link,
            "Tour für morgen öffnen",
          ),

        "Bitte prüfen Sie die Tour vor Arbeitsbeginn auf Reihenfolge, Leistungen und objektspezifische Hinweise.",
      ),
    };
  }


  /* TOURZUWEISUNG ENTZOGEN / DISPOSITION ERFORDERLICH */
  if (eventType === "operation_run.unassigned" || eventType === "operation_run.dispatch_alert") {
    const tourName = p.tour_name || "Tour";
    const revoked = eventType === "operation_run.unassigned";
    return {
      subject: revoked ? `Tourzuweisung aufgehoben – ${tourName}` : `Disposition erforderlich – ${tourName}`,
      html: shell(
        greet,
        revoked
          ? "Ihre bisherige Zuweisung zu dieser Tour wurde aufgehoben. Bitte führen Sie diesen Einsatz nicht auf Grundlage der bisherigen Zuweisung aus."
          : "Für diese geplante Tour ist aktuell kein Mitarbeiter zugewiesen. Bitte prüfen und vervollständigen Sie die Einsatzplanung.",
        row("Tour", tourName) +
          row("Datum", fmtDate(p.service_date)) +
          row("Startzeit", fmtTime(p.start_time)) +
          row("Änderungsgrund", p.change_reason || "Zuweisung geändert"),
        button(p.deep_link, "Tour öffnen"),
        revoked ? "Bei Rückfragen wenden Sie sich bitte an die Disposition." : "Bitte prüfen Sie die Besetzung vor dem Einsatz."
      ),
    };
  }

  /*
   * STANDARDTOUR ZUGEWIESEN
   */

  if (
    eventType ===
    "operation_run.assigned"
  ) {
    const tourName =
      p.tour_name ||
      p.object_name ||
      "Tour";

    const changeReason =
      String(p.change_reason || "").trim();

    const isChange =
      changeReason &&
      changeReason !== "Zuweisung";

    return {
      subject:
        `${isChange ? "Tour aktualisiert" : "Neue Tour zugewiesen"} – ${tourName}`,

      html: shell(
        greet,

        isChange
          ? `Ihre Tour wurde aktualisiert. Änderung: ${esc(changeReason)}.`
          : "Ihnen wurde eine neue Tour als persönlicher Auftrag zugewiesen.",

        row(
          "Tour",
          tourName,
        ) +
          row(
            "Datum",
            fmtDate(p.service_date),
          ) +
          row(
            "Startzeit",
            fmtTime(p.start_time),
          ) +
          row(
            "Status",
            p.run_status || "Geplant",
          ) +
          row(
            "Stopps",
            p.stop_count,
          ) +
          row(
            "Objekte",
            p.object_count,
          ) +
          row(
            "Leistungen",
            p.services_text,
          ) +
          row(
            "Ausgeführt von",
            p.assignee_name,
          ) +
          row(
            "Zugewiesen am",
            fmtDateTime(p.event_at),
          ),

        operationRouteList(
          p.route_text,
        ) +
          operationWorkqueueList(
            p.open_workqueue,
          ) +
          button(
            p.deep_link,
            "Tour direkt öffnen",
          ),

        "Bitte prüfen Sie vor Einsatzbeginn die Tourreihenfolge, die vorgesehenen Leistungen und die objektspezifischen Hinweise. Arbeiten Sie die Stopps in der angegebenen Reihenfolge ab und dokumentieren Sie die Ausführung vollständig in der Objektplattform.",
      ),
    };
  }


  /*
   * WINTERDIENST · ERINNERUNG FÜR MORGEN
   */

  if (
    eventType ===
    "winter_service_run.reminder"
  ) {
    const tourName =
      p.tour_name ||
      "Winterdiensttour";

    return {
      subject:
        `Erinnerung: Winterdienst morgen – ${tourName}`,

      html: shell(
        greet,

        "Erinnerung: Für morgen ist Ihnen folgende Winterdiensttour zugewiesen.",

        row(
          "Tour",
          tourName,
        ) +
          row(
            "Datum",
            fmtDate(p.service_date),
          ) +
          row(
            "Startzeit",
            fmtTime(p.start_time),
          ) +
          row(
            "Status",
            p.run_status || "Geplant",
          ) +
          row(
            "Einsatzauftrag",
            winterActionLabel(p.service_action),
          ) +
          row(
            "Objekte",
            p.object_count,
          ),

        winterWeatherBriefing(p) + winterHourlyBriefing(p) +
        winterRouteList(
          p.route_text,
        ) +
          button(
            p.deep_link,
            "Winterdiensttour für morgen öffnen",
          ),

        "Bitte prüfen Sie vor Einsatzbeginn Tourreihenfolge, Einsatzauftrag sowie die aktuelle Wetter- und Bereitschaftslage in der Objektplattform.",
      ),
    };
  }


  /*
   * WINTERDIENST · AUTOMATISCHES WETTERUPDATE
   */

  if (
    eventType ===
    "winter_service_run.weather_update"
  ) {
    const tourName =
      p.tour_name ||
      "Winterdiensttour";

    const phase =
      String(p.weather_phase || "")
        .toLowerCase();

    const subjectPrefix =
      phase === "likely"
        ? `Winterdienst: Einsatz ${fmtDate(p.service_date)} – Prüfung erforderlich`
        : phase === "standby"
          ? `Winterdienst: Einsatz ${fmtDate(p.service_date)} – Bereitschaft aktiv`
          : phase === "cleared"
            ? `Winterdienst: Einsatz ${fmtDate(p.service_date)} – Bereitschaft aufgehoben`
            : `Winterdienst: Einsatz ${fmtDate(p.service_date)} – Wetterupdate`;

    const intro =
      phase === "likely"
        ? "<strong>Konkretes Winterrisiko prognostiziert.</strong> Erst örtliche Kontrolle erforderlich. Eine Einsatzfreigabe liegt damit nicht vor."
        : phase === "standby"
          ? "<strong>Winterdienst-Bereitschaft ist aktiv.</strong> Bitte behalten Sie die Tour und die weitere Wetterentwicklung im Blick."
          : phase === "cleared"
            ? "<strong>Die Wetterlage hat sich entspannt.</strong> Die bisherige Winterdienst-Bereitschaft ist nach aktueller Prognose aufgehoben."
            : "Hier ist ein aktuelles Wetterupdate zu Ihrer geplanten Winterdiensttour.";

    return {
      subject:
        `${subjectPrefix} – ${tourName}`,

      html: shell(
        greet,

        intro,

        row(
          "Tour",
          tourName,
        ) +
          row(
            "Einsatztag",
            fmtDate(p.service_date),
          ) +
          row(
            "Geplanter Tourstart (keine Wetterempfehlung)",
            fmtTime(p.start_time),
          ) +
          row("Bewertungsgrund", (p.decision_reasons || []).join(" · ") || "Kein konkreter Bewertungsgrund übermittelt") +
          row(
            "Wetterstatus",
            p.weather_risk_label,
          ) +
          row(
            "24-h-Prognose",
            p.weather_24h_label,
          ) +
          row(
            "48-h-Prognose",
            p.weather_48h_label,
          ) +
          row(
            "Min. Temperatur 24 h",
            p.min_temperature_24h === null ||
              p.min_temperature_24h === undefined
              ? null
              : `${p.min_temperature_24h} °C`,
          ) +
          row(
            "Max. Niederschlagswahrscheinlichkeit",
            p.max_precipitation_probability_24h === null ||
              p.max_precipitation_probability_24h === undefined
              ? null
              : `${p.max_precipitation_probability_24h} %`,
          ) +
          row(
            "DWD-Warnungen",
            p.dwd_warning_count,
          ) +
          row(
            "Erstes Winterrisiko",
            fmtDateTime(p.first_winter_risk_at),
          ) +
          row(
            "Aktualisiert",
            fmtDateTime(p.event_at),
          ),

        winterRouteList(
          p.route_text,
        ) +
          button(
            p.deep_link,
            "Winterdiensttour öffnen",
          ),

        phase === "likely"
          ? "Noch nicht selbstständig ausrücken. Der verbindliche Ausrückauftrag erfolgt separat über „Einsatz auslösen“."
          : phase === "cleared"
            ? "Falls sich die Wetterlage erneut verschärft, erhalten Sie automatisch ein neues Update."
            : "Der verbindliche Ausrückauftrag erfolgt separat. Wetterupdates ersetzen keine Einsatzfreigabe.",
        true,
      ),
    };
  }


  /*
   * WINTERDIENSTEINSATZ AUSGELÖST
   */

  if (
    eventType ===
    "winter_service_run.dispatched"
  ) {
    const tourName =
      p.tour_name ||
      p.object_name ||
      "Winterdiensttour";

    return {
      subject:
        `Winterdiensteinsatz ${fmtDate(p.service_date)} ausgelöst – ${tourName}`,

      html: shell(
        greet,

        "<strong>Der Winterdiensteinsatz wurde jetzt ausgelöst.</strong> Bitte führen Sie die Tour zum angegebenen Einsatztermin durch. Bei Änderungen gilt die Anweisung der Disposition.",

        row(
          "Tour",
          tourName,
        ) +
          row(
            "Datum",
            fmtDate(p.service_date),
          ) +
          row(
            "Startzeit",
            fmtTime(p.start_time),
          ) +
          row(
            "Einsatzauftrag",
            p.service_action,
          ) +
          row(
            "Objekte",
            p.object_count,
          ) +
          row(
            "Verantwortlich",
            p.assignee_name,
          ) +
          row(
            "Ausgelöst am",
            fmtDateTime(p.event_at),
          ),

        winterWeatherBriefing(p) + winterHourlyBriefing(p) +
        winterRouteList(
          p.route_text,
        ) +
          button(
            p.deep_link,
            "Winterdiensttour jetzt öffnen",
          ),

        "Bitte beginnen Sie den Einsatz in der Objektplattform erst beim tatsächlichen Arbeitsbeginn. Räumkarte, SOP, Checklisten und Dokumentation stehen in der Tour bereit.",
        true,
      ),
    };
  }


  /*
   * WINTERDIENSTTOUR ZUGEWIESEN
   */

  if (
    eventType ===
    "winter_service_run.created"
  ) {
    const tourName =
      p.tour_name ||
      p.object_name ||
      "Winterdiensttour";

    const changeReason =
      String(p.change_reason || "").trim();

    const isChange =
      Boolean(changeReason);

    return {
      subject:
        `${isChange ? "Winterdiensttour aktualisiert" : "Neuer Winterdienstauftrag"} – ${tourName}`,

      html: shell(
        greet,

        isChange
          ? `Ihre Winterdiensttour wurde aktualisiert. Änderung: ${esc(changeReason)}.`
          : "Ihnen wurde eine neue Winterdiensttour als persönlicher Auftrag zugewiesen.",

        row(
          "Tour",
          tourName,
        ) +
          row(
            "Datum",
            fmtDate(p.service_date),
          ) +
          row(
            "Startzeit",
            fmtTime(p.start_time),
          ) +
          row(
            "Einsatzauftrag",
            p.service_action,
          ) +
          row(
            "Objekte",
            p.object_count,
          ) +
          row(
            "Ausgeführt von",
            p.assignee_name,
          ) +
          row(
            "Zugewiesen am",
            fmtDateTime(p.event_at),
          ),

        winterWeatherBriefing(p) + winterHourlyBriefing(p) +
          winterRouteList(
            p.route_text,
          ) +
          button(
            p.deep_link,
            "Winterdiensttour direkt öffnen",
          ),

        "Bitte prüfen Sie vor Einsatzbeginn die aktuelle Wetterlage im Winterdienst-Cockpit. Arbeiten Sie die Stopps in der angegebenen Reihenfolge ab und dokumentieren Sie jeden Objektstopp vollständig in der Objektplattform.",
      ),
    };
  }


  /*
   * FALLBACK
   */

  return {
    subject:
      `Information – ${objectName}`,

    html: shell(
      greet,

      "In der Objektplattform liegt eine neue Information für Sie vor.",

      row("Objekt", objectName) +
        row(
          "Zeitpunkt",
          fmtDateTime(p.event_at),
        ),

      button(
        p.deep_link,
        "Vorgang direkt öffnen",
      ),

      "Bitte prüfen Sie den Vorgang in der Objektplattform.",
    ),
  };
}


/*
 * ========================================================
 * DIGEST FORMATIERUNG
 * ========================================================
 */

function digestTypeLabel(type: string) {
  if (type === "decision") {
    return "Entscheidung";
  }

  if (type === "work_order") {
    return "Auftrag";
  }

  if (type === "resident_report") {
    return "Bewohnermeldung";
  }

  return "Vorgang";
}


function digestStatusLabel(
  status: string,
) {
  switch (status) {
    case "pending":
      return "Entscheidung erforderlich";

    case "requested":
      return "Neu / offen";

    case "accepted":
      return "Angenommen";

    case "in_progress":
      return "In Bearbeitung";

    case "rejected":
      return "Zurückgegeben";

    case "received":
      return "Prüfung erforderlich";

    case "internal_action":
      return "Interne Bearbeitung";

    default:
      return status || "Offen";
  }
}


function digestMail(
  items: any[],
) {
  const grouped =
    new Map<string, any[]>();


  /*
   * Nach Objekt gruppieren
   */

  for (const item of items) {
    const objectName =
      item.object_name || "Objekt";

    if (!grouped.has(objectName)) {
      grouped.set(
        objectName,
        [],
      );
    }

    grouped
      .get(objectName)!
      .push(item);
  }


  /*
   * HTML-Blöcke je Objekt
   */

  let sections = "";

  for (
    const [
      objectName,
      objectItems,
    ] of grouped.entries()
  ) {
    sections += `
      <div
        style="
          margin:24px 0;
          border:1px solid #e5e7eb;
          border-radius:10px;
          overflow:hidden;
        "
      >

        <div
          style="
            background:#f3f4f6;
            padding:12px 16px;
            font-weight:700;
            font-size:16px;
          "
        >
          ${esc(objectName)}
        </div>

        <div
          style="
            padding:4px 16px 12px 16px;
          "
        >
    `;


    for (
      const item of objectItems
    ) {
      sections += `
        <div
          style="
            padding:12px 0;
            border-bottom:1px solid #e5e7eb;
          "
        >

          <div
            style="
              font-weight:700;
            "
          >
            ${esc(item.title)}
          </div>

          <div
            style="
              margin-top:4px;
              color:#4b5563;
              font-size:14px;
            "
          >
            ${esc(
              digestTypeLabel(
                item.item_type,
              ),
            )}

            ·

            ${esc(
              digestStatusLabel(
                item.item_status,
              ),
            )}

            ${
              item.priority
                ? ` · Priorität ${esc(
                    item.priority,
                  )}`
                : ""
            }
          </div><div
            style="
              margin-top:3px;
              color:#6b7280;
              font-size:13px;
            "
          >
            Offen seit
            ${esc(
              fmtDateTime(
                item.item_created_at,
              ),
            )}
          </div>

        </div>
      `;
    }


    sections += `
        </div>
      </div>
    `;
  }


  const count =
    items.length;


  /*
   * Neutraler Betreff:
   * kein zusätzlicher Zugriff auf organizations erforderlich.
   */

  return {
    subject:
      `${count} offene ${
        count === 1
          ? "Aufgabe"
          : "Aufgaben"
      } – Duschl Service Objektplattform`,

    html: `
      <div
        style="
          font-family:Arial,sans-serif;
          max-width:680px;
          margin:auto;
          color:#111827;
          line-height:1.5;
        "
      >

        <p>
          Guten Tag,
        </p>

        <p>
          ${
            count === 1
              ? "in der Duschl Service Objektplattform ist aktuell eine offene Aufgabe für Sie hinterlegt."
              : `in der Duschl Service Objektplattform sind aktuell ${count} offene Aufgaben für Sie hinterlegt.`
          }
        </p>

        ${sections}

        <p>
          Bitte prüfen Sie die offenen Vorgänge in der Objektplattform.
          Bereits erledigte Vorgänge werden in der nächsten Zusammenfassung
          nicht mehr aufgeführt.
        </p>

        <p
          style="
            margin-top:28px;
          "
        >
          Freundliche Grüße<br>

          <strong>
            Duschl Service Objektplattform
          </strong>
        </p>

      </div>
    `,
  };
}


/*
 * ========================================================
 * SUPABASE REST
 * ========================================================
 */

async function rest(
  path: string,
  init: RequestInit = {},
) {
  const r =
    await fetch(
      `${SUPABASE_URL}/rest/v1/${path}`,
      {
        ...init,

        headers: {
          ...headers(),
          ...(init.headers || {}),
        },
      },
    );

  const txt =
    await r.text();

  if (!r.ok) {
    throw new Error(
      `${r.status}: ${txt}`,
    );
  }

  return txt
    ? JSON.parse(txt)
    : null;
}


/*
 * ========================================================
 * MANDANTEN-CC-DOKUMENTATION
 * ========================================================
 */

async function organizationCcEmail(
  organizationId: unknown,
  primaryRecipient: string,
  sandbox: boolean,
) {
  if (sandbox || !organizationId) {
    return null;
  }

  const rows =
    await rest(
      `organization_notification_settings?organization_id=eq.${encodeURIComponent(
        String(organizationId),
      )}&select=cc_enabled,cc_email&limit=1`,
    );

  const cfg =
    rows?.[0];

  if (
    cfg?.cc_enabled !== true ||
    !String(cfg?.cc_email || "").trim()
  ) {
    return null;
  }

  const cc =
    String(cfg.cc_email)
      .trim()
      .toLowerCase();

  const to =
    String(primaryRecipient || "")
      .trim()
      .toLowerCase();

  return cc && cc !== to
    ? cc
    : null;
}


/*
 * ========================================================
 * RESEND
 * ========================================================
 */


function htmlToPlainText(html: string) {
  const entities: Record<string,string> = {amp:"&",lt:"<",gt:">",quot:'"',apos:"'",nbsp:" "};
  return html.replace(/<(style|script|head)\b[^>]*>[\s\S]*?<\/\1>/gi,"")
    .replace(/<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi,"$2 ($1)")
    .replace(/<br\s*\/?\s*>/gi,"\n").replace(/<li\b[^>]*>/gi,"• ")
    .replace(/<\/(td|th)>/gi," | ").replace(/<\/(tr|p|div|li|h[1-6]|table|ul|ol)>/gi,"\n")
    .replace(/<[^>]+>/g,"").replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi,(m,key)=>{
      if (key in entities) return entities[key];
      const n=key.startsWith("#x")?parseInt(key.slice(2),16):key.startsWith("#")?parseInt(key.slice(1),10):NaN;
      return Number.isInteger(n)&&n>=0&&n<=0x10ffff?String.fromCodePoint(n):m;
    }).split("\n").map(l=>l.replace(/[ \t]+/g," ").trim().replace(/\s*\|\s*$/,"")).filter(Boolean).join("\n");
}

async function sendMail(
  recipient: string,
  subject: string,
  html: string,
  ccEmail: string | null = null,
) {
  const text = htmlToPlainText(html);
  if (!html.trim() || !text.trim()) throw new Error("E-Mail-Inhalt ist leer.");
  const message: any = {
    text,
    from:
      FROM_EMAIL,

    to: [
      recipient,
    ],

    subject,

    html,
  };

  if (ccEmail) {
    message.cc = [
      ccEmail,
    ];
  }

  const rr =
    await fetch(
      "https://api.resend.com/emails",
      {
        method: "POST",

        headers: {
          Authorization:
            `Bearer ${RESEND_API_KEY}`,

          "Content-Type":
            "application/json",
        },

        body:
          JSON.stringify(message),
      },
    );

  const rt =
    await rr.text();

  if (!rr.ok) {
    throw new Error(
      `Resend ${rr.status}: ${rt}`,
    );
  }

  return JSON.parse(rt);
}


/*
 * ========================================================
 * EINZELBENACHRICHTIGUNG VERARBEITEN
 * ========================================================
 */


const organizationActiveCache =
  new Map<string, boolean>();


async function organizationIsActive(
  organizationId: unknown,
) {
  const id =
    String(
      organizationId ?? "",
    ).trim();

  /*
   * Systemevents ohne Mandantenbezug bleiben erlaubt.
   */
  if (!id) {
    return true;
  }

  if (
    organizationActiveCache.has(id)
  ) {
    return organizationActiveCache.get(id) === true;
  }

  try {
    const rows =
      await rest(
        `organizations?id=eq.${encodeURIComponent(
          id,
        )}&select=id,active&limit=1`,
      ) || [];

    const active =
      rows.length > 0 &&
      rows[0]?.active !== false;

    organizationActiveCache.set(
      id,
      active,
    );

    return active;
  } catch (e) {
    /*
     * Governance-Prinzip:
     * Kann der Mandantenstatus nicht verlässlich geprüft werden,
     * wird NICHT versendet.
     */
    console.error(
      `Mandantenstatus ${id} konnte nicht geprüft werden. Versand wird vorsorglich unterdrückt.`,
      e,
    );

    organizationActiveCache.set(
      id,
      false,
    );

    return false;
  }
}


async function suppressClaimedNotification(
  delivery: any,
  deliveryTable: string,
  outbox: any,
  reason: string,
) {
  const now =
    new Date()
      .toISOString();

  await rest(
    `${deliveryTable}?id=eq.${encodeURIComponent(
      delivery.id,
    )}`,
    {
      method:
        "PATCH",

      headers: {
        Prefer:
          "return=minimal",
      },

      body:
        JSON.stringify({
          /*
           * Bestehende Statuswerte werden bewusst weiterverwendet.
           * "sent" bedeutet hier technisch: Queue-Eintrag abgeschlossen.
           * last_error dokumentiert, dass KEINE Mail versendet wurde.
           */
          status:
            "sent",

          cc_email:
            null,

          last_error:
            reason,
        }),
    },
  );

  if (
    deliveryTable ===
    "notification_external_deliveries"
  ) {
    await rest(
      `resident_report_email_state?delivery_id=eq.${encodeURIComponent(
        delivery.id,
      )}`,
      {
        method:
          "PATCH",

        headers: {
          Prefer:
            "return=minimal",
        },

        body:
          JSON.stringify({
            status:
              "sent",

            last_error:
              reason,
          }),
      },
    );
  }

  const openInternal =
    await rest(
      `notification_deliveries?outbox_id=eq.${encodeURIComponent(
        delivery.outbox_id,
      )}&status=in.(pending,processing,failed)&select=id`,
    );

  const openExternal =
    await rest(
      `notification_external_deliveries?outbox_id=eq.${encodeURIComponent(
        delivery.outbox_id,
      )}&status=in.(pending,processing,failed)&select=id`,
    );

  if (
    !openInternal?.length &&
    !openExternal?.length
  ) {
    await rest(
      `notification_outbox?id=eq.${encodeURIComponent(
        delivery.outbox_id,
      )}`,
      {
        method:
          "PATCH",

        headers: {
          Prefer:
            "return=minimal",
        },

        body:
          JSON.stringify({
            status:
              "sent",

            processed_at:
              now,

            last_error:
              reason,
          }),
      },
    );
  }

  return {
    ok:
      true,

    type:
      "suppressed",

    suppressed:
      true,

    reason,

    event_type:
      outbox?.event_type,

    outbox_id:
      outbox?.id,

    delivery_id:
      delivery?.id,
  };
}


async function suppressDigest(
  delivery: any,
  run: any,
  reason: string,
) {
  await rest(
    `notification_digest_deliveries?id=eq.${encodeURIComponent(
      delivery.id,
    )}`,
    {
      method:
        "PATCH",

      headers: {
        Prefer:
          "return=minimal",
      },

      body:
        JSON.stringify({
          status:
            "sent",

          cc_email:
            null,

          last_error:
            reason,
        }),
    },
  );

  await rest(
    `notification_digest_runs?id=eq.${encodeURIComponent(
      delivery.digest_run_id,
    )}`,
    {
      method:
        "PATCH",

      headers: {
        Prefer:
          "return=minimal",
      },

      body:
        JSON.stringify({
          status:
            "sent",

          last_error:
            reason,
        }),
    },
  );

  return {
    ok:
      true,

    type:
      "digest_suppressed",

    suppressed:
      true,

    reason,

    digest_run_id:
      delivery.digest_run_id,

    delivery_id:
      delivery.id,

    organization_id:
      delivery.recipient_organization_id ||
      run?.recipient_organization_id ||
      null,
  };
}


async function enqueueTomorrowTourReminders() {
  try {
    return await rest(
      "rpc/queue_tomorrow_tour_reminders_v3",
      {
        method: "POST",
        body: "{}",
      },
    );
  } catch (e) {
    console.error(
      "T-1-Tourerinnerungen konnten nicht eingeplant werden.",
      e,
    );

    // Reminder-Erzeugung darf den bestehenden Mailversand
    // nicht vollständig blockieren.
    return null;
  }
}



function berlinDateIso(offsetDays = 0) {
  const now = new Date();

  const parts =
    new Intl.DateTimeFormat(
      "en-CA",
      {
        timeZone: "Europe/Berlin",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      },
    ).formatToParts(now);

  const map: Record<string, string> = {};

  for (const p of parts) {
    if (p.type !== "literal") {
      map[p.type] = p.value;
    }
  }

  const base =
    new Date(
      `${map.year}-${map.month}-${map.day}T12:00:00Z`,
    );

  base.setUTCDate(
    base.getUTCDate() + offsetDays,
  );

  return base
    .toISOString()
    .slice(0, 10);
}


function winterRiskRank(v: unknown) {
  return ({
    green: 1,
    yellow: 2,
    red: 3,
  } as Record<string, number>)[
    String(v ?? "")
      .toLowerCase()
  ] || 0;
}


function winterRiskLabel(v: unknown) {
  return ({
    green: "GRÜN · niedrig",
    yellow: "GELB · beobachten",
    red: "ROT · hoch",
  } as Record<string, string>)[
    String(v ?? "")
      .toLowerCase()
  ] || "Nicht verfügbar";
}


function berlinDateForTimestamp(value: unknown): string {
  const d = new Date(String(value ?? ""));
  return Number.isFinite(d.getTime()) ? new Intl.DateTimeFormat("en-CA", {timeZone:"Europe/Berlin",year:"numeric",month:"2-digit",day:"2-digit"}).format(d) : "";
}

function winterPhase(
  riskLevel: string,
) {
  if (riskLevel === "red") {
    return "likely";
  }

  if (riskLevel === "yellow") {
    return "standby";
  }

  return "monitoring";
}


function minIsoDate(
  values: unknown[],
) {
  const xs =
    values
      .filter(Boolean)
      .map((v) => String(v))
      .sort();

  return xs[0] || null;
}


function hoursSince(
  value: unknown,
) {
  if (!value) {
    return Number.POSITIVE_INFINITY;
  }

  const d =
    new Date(String(value));

  if (Number.isNaN(d.getTime())) {
    return Number.POSITIVE_INFINITY;
  }

  return (
    Date.now() - d.getTime()
  ) / 3600000;
}


async function winterWeather(
  organizationId: string,
  objectId: string,
  force = false,
) {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || SERVICE_KEY;
  const r =
    await fetch(
      `${SUPABASE_URL}/functions/v1/winter-weather`,
      {
        method: "POST",
        signal: AbortSignal.timeout(15000),

        headers: {
          apikey:
            key,

          Authorization:
            `Bearer ${key}`,

          "Content-Type":
            "application/json",
        },

        body:
          JSON.stringify({
            organization_id:
              organizationId,

            object_id:
              objectId,

            mode:
              "forecast",

            force,
          }),
      },
    );

  const txt =
    await r.text();

  let data: any = null;

  try {
    data =
      txt
        ? JSON.parse(txt)
        : null;
  } catch {
    data = null;
  }

  if (
    !r.ok ||
    data?.success !== true
  ) {
    throw new Error(
      data?.error ||
      txt ||
      `winter-weather HTTP ${r.status}`,
    );
  }

  return data;
}



async function enrichWinterMail(outbox: any, p: any) {
  const dispatched=outbox.event_type==="winter_service_run.dispatched";
  if(dispatched) p={...p,run_status:"Ausgelöst"};
  if(p.weather_send_snapshot && typeof p.weather_send_snapshot==="object") return {...p,...p.weather_send_snapshot,...(dispatched?{run_status:"Ausgelöst"}:{})};
  const keys=["weather_24h_level","weather_24h_label","weather_48h_level","weather_48h_label","min_temperature_24h","max_precipitation_probability_24h","dwd_warning_count","first_winter_risk_at","weather_captured_at","weather_object_count","route_object_count","weather_hourly","weather_warning_lines","snow_forecast_label","weather_coverage_label","dwd_alert_coverage_label"];
  const pick=(x:any)=>Object.fromEntries(keys.filter(k=>x?.[k]!=null).map(k=>[k,x[k]]));
  let snapshot:any=null, fallback=pick(p), plannedStart=p.start_time;
  let total=Number(p.object_count)||0;
  const org=encodeURIComponent(String(outbox.organization_id)),run=encodeURIComponent(String(outbox.source_id));
  try {
    const runs=await rest("winter_service_runs?select=id,planned_start_time,service_date&id=eq."+run+"&organization_id=eq."+org+"&limit=1")||[];
    if(!runs.length)throw Error("Tour nicht gefunden.");
    plannedStart=runs[0].planned_start_time||plannedStart;
    const stops=await rest("winter_service_executions?select=object_id&run_id=eq."+run+"&organization_id=eq."+org+"&order=sort_order.asc")||[];
    const ids=Array.from(new Set<string>(stops.map((x:any)=>String(x.object_id||"")).filter(Boolean)));total=ids.length;
    const valid=(w:any)=>w?.success===true && w.forecast_24h && w.forecast_48h && w.fetched_at && Array.isArray(w.hourly) && w.hourly.length>0;
    let entries=(await Promise.all(ids.map(async objectId=>{
      for(let attempt=0;attempt<2;attempt++){
        try{const w=await winterWeather(String(outbox.organization_id),objectId,true);if(valid(w))return w;throw Error("Unvollständige Wetterantwort");}
        catch(error){console.warn("Winterdienst-Mail: Wetterabruf fehlgeschlagen",objectId,attempt+1,error instanceof Error?error.message:String(error));}
      }
      return null;
    }))).filter(w=>valid(w));
    let usingCache=false;
    if(!entries.length && ids.length){
      try{
        const cached=await rest("winter_service_weather_cache?select=forecast_payload,expires_at&organization_id=eq."+org+"&object_id=in.("+ids.map(encodeURIComponent).join(",")+")&expires_at=gt."+encodeURIComponent(new Date().toISOString()))||[];
        entries=cached.map((x:any)=>x.forecast_payload).filter(valid);
        usingCache=entries.length>0;
      }catch(error){console.warn("Winterdienst-Mail: Cache nicht verfügbar",String(error));}
    }
    if(!entries.length)throw Error("Keine Wetterdaten.");
    const nums=(xs:any[])=>xs.filter(v=>v!=null&&v!==""&&Number.isFinite(Number(v))).map(Number);
    const min=(xs:any[])=>{const a=nums(xs);return a.length?Math.min(...a):null;};
    const max=(xs:any[])=>{const a=nums(xs);return a.length?Math.max(...a):null;};
    const highest=(xs:any[])=>xs.reduce((a,b)=>winterRiskRank(b)>winterRiskRank(a)?b:a,null);
    const r24=highest(entries.map(w=>w.forecast_24h.risk_level)),r48=highest(entries.map(w=>w.forecast_48h.risk_level));
    const snow=max(entries.map(w=>w.forecast_24h.snow_signal_hours));
    const warnings=new Map<string,any>(),hours=new Map<number,any[]>();
    for(const w of entries){
      for(const a of Array.isArray(w.winter_alerts)?w.winter_alerts:[])warnings.set(JSON.stringify([a.headline,a.event,a.severity,a.onset,a.expires]),a);
      const seen=new Set<number>();
      for(const h of Array.isArray(w.hourly)?w.hourly:[]){
        const t=Date.parse(String(h.timestamp));if(!Number.isFinite(t)||seen.has(t))continue;seen.add(t);hours.set(t,[...(hours.get(t)||[]),h]);
      }
    }
    const fmt=new Intl.DateTimeFormat("sv-SE",{timeZone:"Europe/Berlin",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
    const start=String(p.service_date||runs[0].service_date||"")+" "+String(plannedStart||"00:00").slice(0,5);
    const selected=[...hours.entries()].sort((a,b)=>a[0]-b[0]).filter(([t])=>fmt.format(new Date(t)).replace("T"," ")>=start).slice(0,6);
    snapshot={weather_24h_level:r24,weather_24h_label:winterRiskLabel(r24),weather_48h_level:r48,weather_48h_label:winterRiskLabel(r48),
      min_temperature_24h:min(entries.map(w=>w.forecast_24h.min_temperature)),
      max_precipitation_probability_24h:max(entries.map(w=>w.forecast_24h.max_precipitation_probability)),
      first_winter_risk_at:minIsoDate(entries.flatMap(w=>[w.forecast_24h.first_risk_at,w.forecast_48h.first_risk_at])),
      dwd_warning_count:entries.some(w=>w.alerts_available===true)?warnings.size:null,dwd_alert_coverage_label:entries.filter(w=>w.alerts_available===true).length+" von "+total+" Objekten – fehlende Warninformationen bedeuten keine Entwarnung",weather_warning_lines:[...warnings.values()].map(a=>[a.headline||a.event,a.onset?"ab "+fmtDateTime(a.onset):null,a.expires?"bis "+fmtDateTime(a.expires):null].filter(Boolean).join(" · ")),
      snow_forecast_label:snow==null?"Nicht verfügbar":snow>0?"Schneesignal in bis zu "+snow+" Prognosestunden (24 h)":"Kein Schneesignal in verfügbaren 24-h-Daten",
      weather_captured_at:minIsoDate(entries.map(w=>w.fetched_at)),weather_object_count:entries.length,route_object_count:total,
      weather_coverage_label:entries.length+" von "+total+" Objekten",
      weather_snapshot_label:usingCache?"Gespeicherte Prognose (Cache) – Live-Abruf fehlgeschlagen; Wetterlage prüfen":entries.length===total?"Zum E-Mail-Versand aktualisiert":"Teilweise aktualisiert – übrige Objekte prüfen",
      weather_hourly:selected.map(([t,hs])=>({timestamp:new Date(t).toISOString(),min_temperature:min(hs.map(h=>h.temperature)),max_probability:max(hs.map(h=>h.precipitation_probability)),risk:highest(hs.map(h=>h.risk_level)),snow:hs.some(h=>/snow|sleet|hail/i.test(String(h.condition||"")+" "+String(h.icon||""))),object_count:hs.length})),
      snapshot_saved_at:new Date().toISOString()};
  }catch(error){
    console.warn("Winterdienst-Mail: Wetteraufbereitung fehlgeschlagen",outbox.id,String(error));
    if(!fallback.weather_captured_at){try{
      const prior=await rest("notification_outbox?select=payload&source_id=eq."+run+"&organization_id=eq."+org+"&id=neq."+encodeURIComponent(String(outbox.id))+"&created_at=lte."+encodeURIComponent(String(outbox.created_at))+"&event_type=in.(winter_service_run.created,winter_service_run.reminder,winter_service_run.weather_update)&order=created_at.desc&limit=10")||[];
      for(const x of prior){const q=pick(x.payload?.weather_send_snapshot||x.payload);if(q.weather_captured_at){fallback=q;break;}}
    }catch(_){}}
    snapshot={...fallback,weather_snapshot_label:fallback.weather_captured_at?"Ältere gespeicherte Prognose – Aktualisierung nicht möglich; Wetterlage prüfen":"Aktuelle Wetterprognose nicht verfügbar – Wetterlage prüfen",weather_coverage_label:fallback.weather_coverage_label||(fallback.weather_object_count!=null?fallback.weather_object_count+" von "+(fallback.route_object_count||total)+" Objekten":"Nicht verfügbar"),snapshot_saved_at:new Date().toISOString()};
  }
  const updated={...p,start_time:plannedStart,weather_send_snapshot:snapshot};
  try{await rest("notification_outbox?id=eq."+encodeURIComponent(String(outbox.id))+"&organization_id=eq."+org,{method:"PATCH",headers:{Prefer:"return=minimal"},body:JSON.stringify({payload:updated})});}catch(_){console.error("Versand-Wetter-Snapshot konnte nicht gespeichert werden",outbox.id);}
  return {...updated,...snapshot};
}

async function enqueueWinterWeatherUpdates() {
  try {
    const today =
      berlinDateIso(0);

    const dayAfterTomorrow =
      berlinDateIso(2);

    /*
     * Nur die Vorwarnphase:
     * - geplant / noch nicht ausgelöst
     * - heute, morgen oder übermorgen
     */
    const runs =
      await rest(
        `winter_service_runs?select=id,organization_id,tour_template_id,service_date,status,assigned_user_id,dispatched_at,service_action&service_date=gte.${encodeURIComponent(
          today,
        )}&service_date=lte.${encodeURIComponent(
          dayAfterTomorrow,
        )}&dispatched_at=is.null&order=service_date.asc`,
      ) || [];

    let evaluated = 0;
    let queued = 0;

    for (const run of runs) {
      // Explicit test tenant: weather assessment must not notify employees.
      if (run.organization_id === "8260f0ba-cda8-4854-a453-f29904edf76b") continue;
      const status =
        String(
          run?.status || "",
        ).toLowerCase();

      if (
        status === "completed" ||
        status === "cancelled" ||
        !run?.assigned_user_id
      ) {
        continue;
      }

      if (
        !await organizationIsActive(
          run.organization_id,
        )
      ) {
        continue;
      }

      evaluated += 1;

      const profileRows =
        await rest(
          `profiles?select=id,full_name,email,active,deleted_at&id=eq.${encodeURIComponent(
            String(run.assigned_user_id),
          )}&limit=1`,
        ) || [];

      const profile =
        profileRows[0];

      if (
        !profile ||
        profile.active !== true ||
        profile.deleted_at ||
        !String(profile.email || "").trim()
      ) {
        continue;
      }

      const templateRows =
        run.tour_template_id
          ? await rest(
            `winter_service_tour_templates?select=id,name,default_start_time&id=eq.${encodeURIComponent(
              String(run.tour_template_id),
            )}&limit=1`,
          ) || []
          : [];

      const template =
        templateRows[0] || {};

      const executions =
        await rest(
          `winter_service_executions?select=id,object_id,sort_order&run_id=eq.${encodeURIComponent(
            String(run.id),
          )}&order=sort_order.asc`,
        ) || [];

      if (!executions.length) {
        continue;
      }

      const weatherEntries: any[] = [];
      const routeNames: string[] = [];

      for (const execution of executions) {
        if (!execution?.object_id) {
          continue;
        }

        const objectRows =
          await rest(
            `objects?select=id,name,street,postal_code,city,latitude,longitude&id=eq.${encodeURIComponent(
              String(execution.object_id),
            )}&limit=1`,
          ) || [];

        const object =
          objectRows[0];

        if (!object) {
          continue;
        }

        routeNames.push(
          String(
            object.name ||
            "Objekt",
          ),
        );

        if (
          object.latitude === null ||
          object.latitude === undefined ||
          object.longitude === null ||
          object.longitude === undefined
        ) {
          continue;
        }

        try {
          const weather =
            await winterWeather(
              String(run.organization_id),
              String(object.id),
            );

          weatherEntries.push(
            weather,
          );
        } catch (e) {
          console.error(
            `Winterwetter konnte für Objekt ${object.id} nicht geladen werden.`,
            e,
          );
        }
      }

      if (!weatherEntries.length) {
        continue;
      }

      let risk24 =
        "green";

      let risk48 =
        "green";

      for (const w of weatherEntries) {
        const a =
          String(
            w?.forecast_24h?.risk_level ||
            "green",
          ).toLowerCase();

        const b =
          String(
            w?.forecast_48h?.risk_level ||
            "green",
          ).toLowerCase();

        if (
          winterRiskRank(a) >
          winterRiskRank(risk24)
        ) {
          risk24 = a;
        }

        if (
          winterRiskRank(b) >
          winterRiskRank(risk48)
        ) {
          risk48 = b;
        }
      }

      const riskLevel =
        winterRiskRank(risk24) >=
        winterRiskRank(risk48)
          ? risk24
          : risk48;

      const phase = winterPhase(riskLevel);
      const evidence = weatherEntries.flatMap((w: any) => {
        if (w.assessment_version !== "2026-12-11-evidence-v1") return [];
        return (w.hourly || []).filter((h: any) => h.risk_level === "red" &&
          berlinDateForTimestamp(h.timestamp) === String(run.service_date) &&
          Date.parse(h.timestamp) >= Date.now()).flatMap((h: any) => h.risk_reasons || []);
      });
      const officialEvidence = weatherEntries.flatMap((w: any) => (w.winter_alerts || []).filter((a: any) =>
        /glatteis|eisregen|freezing rain/i.test(String(a.event || a.headline || "")) &&
        Date.parse(a.expires) > Date.now() &&
        berlinDateForTimestamp(a.onset) <= String(run.service_date) &&
        berlinDateForTimestamp(a.expires) >= String(run.service_date)
      ).map((a: any) => String(a.headline)));
      const decisionReasons = [...new Set([...evidence,...officialEvidence])];

      const minTemps =
        weatherEntries
          .map(
            (w) =>
              Number(
                w?.forecast_24h
                  ?.min_temperature,
              ),
          )
          .filter(
            Number.isFinite,
          );

      const precip =
        weatherEntries
          .map(
            (w) =>
              Number(
                w?.forecast_24h
                  ?.max_precipitation_probability,
              ),
          )
          .filter(
            Number.isFinite,
          );

      const warningCount = new Set(weatherEntries.flatMap(w => (w.winter_alerts || []).map((a: any) =>
        String(a.identifier || JSON.stringify([a.event,a.headline,a.onset,a.expires]))))).size;

      const firstRisk =
        minIsoDate(
          weatherEntries.flatMap(
            (w) => [
              w?.forecast_24h
                ?.first_risk_at,
              w?.forecast_48h
                ?.first_risk_at,
            ],
          ),
        );

      const stateRows =
        await rest(
          `winter_service_weather_notification_state?select=*&run_id=eq.${encodeURIComponent(
            String(run.id),
          )}&limit=1`,
        ) || [];

      const state =
        stateRows[0] || null;

      const previousRisk =
        String(
          state?.last_risk_level ||
          "",
        ).toLowerCase();

      const previousPhase =
        String(
          state?.last_phase ||
          "",
        ).toLowerCase();

      let eventPhase =
        phase;

      let shouldSend =
        false;

      let changeReason =
        "";

      // No automatic standby from a symbol, general warning, or probability.
      // Unchanged weather never causes a periodic employee notification.
      if (riskLevel === "red" && decisionReasons.length &&
          (previousRisk !== "red" || state?.last_payload?.decision_reasons?.join("|") !== decisionReasons.join("|"))) {
        shouldSend = true;
        changeReason = "Konkretes Winterrisiko für den Einsatztag";
      }

      const payload = {
        decision_reasons: decisionReasons,
        tour_name:
          template?.name ||
          "Winterdiensttour",

        service_date:
          run.service_date,

        start_time:
          template?.default_start_time ||
          null,

        service_action:
          winterActionLabel(
            run.service_action,
          ),

        weather_phase:
          eventPhase,

        weather_risk_level:
          riskLevel,

        weather_risk_label:
          winterRiskLabel(
            riskLevel,
          ),

        weather_24h_level:
          risk24,

        weather_24h_label:
          winterRiskLabel(
            risk24,
          ),

        weather_48h_level:
          risk48,

        weather_48h_label:
          winterRiskLabel(
            risk48,
          ),

        min_temperature_24h:
          minTemps.length
            ? Math.min(
              ...minTemps,
            )
            : null,

        max_precipitation_probability_24h:
          precip.length
            ? Math.max(
              ...precip,
            )
            : null,

        dwd_warning_count:
          warningCount,

        first_winter_risk_at:
          firstRisk,

        route_text:
          routeNames.join(
            " → ",
          ),

        assignee_name:
          profile.full_name ||
          profile.email,

        assignee_email:
          profile.email,

        change_reason:
          changeReason,

        event_at:
          new Date()
            .toISOString(),

        deep_link:
          `https://michi243.github.io/-duschl-objektplattform/?vorgang=winter_service_run&id=${encodeURIComponent(
            String(run.id),
          )}&email=${encodeURIComponent(
            String(profile.email || "").trim().toLowerCase(),
          )}`,
      };

      let sentAt =
        state?.last_sent_at ||
        null;

      if (shouldSend) {
        const eventKey =
          `winter_service_run.weather_update:${run.id}:${riskLevel}:${Math.floor(
            Date.now() / 21600000,
          )}`;

        const outboxRows =
          await rest(
            "notification_outbox?select=id",
            {
              method:
                "POST",

              headers: {
                Prefer:
                  "return=representation",
              },

              body:
                JSON.stringify({
                  event_type:
                    "winter_service_run.weather_update",

                  source_table:
                    "winter_service_runs",

                  source_id:
                    run.id,

                  organization_id:
                    run.organization_id,

                  object_id:
                    null,

                  recipient_scope:
                    "assigned_user",

                  payload,

                  event_key:
                    eventKey,

                  status:
                    "pending",

                  attempt_count:
                    0,
                }),
            },
          );

        const outbox =
          Array.isArray(outboxRows)
            ? outboxRows[0]
            : outboxRows;

        if (outbox?.id) {
          await rest(
            "notification_deliveries",
            {
              method:
                "POST",

              headers: {
                Prefer:
                  "return=minimal",
              },

              body:
                JSON.stringify({
                  outbox_id:
                    outbox.id,

                  recipient_user_id:
                    run.assigned_user_id,

                  recipient_organization_id:
                    run.organization_id,

                  recipient_email:
                    profile.email,

                  recipient_name:
                    profile.full_name,

                  delivery_email:
                    profile.email,

                  channel:
                    "email",

                  status:
                    "pending",

                  attempt_count:
                    0,

                  sandbox_mode:
                    false,
                }),
            },
          );

          sentAt =
            new Date()
              .toISOString();

          queued += 1;
        }
      }

      const statePayload = {
        run_id:
          run.id,

        organization_id:
          run.organization_id,

        recipient_user_id:
          run.assigned_user_id,

        last_risk_level:
          riskLevel,

        last_phase:
          eventPhase === "cleared"
            ? "cleared"
            : phase,

        last_sent_at:
          sentAt,

        last_evaluated_at:
          new Date()
            .toISOString(),

        last_first_risk_at:
          firstRisk,

        last_min_temperature_24h:
          minTemps.length
            ? Math.min(...minTemps)
            : null,

        last_precipitation_probability_24h:
          precip.length
            ? Math.max(...precip)
            : null,

        last_dwd_warning_count:
          warningCount,

        last_payload:
          payload,

        updated_at:
          new Date()
            .toISOString(),
      };

      if (state) {
        await rest(
          `winter_service_weather_notification_state?run_id=eq.${encodeURIComponent(
            String(run.id),
          )}`,
          {
            method:
              "PATCH",

            headers: {
              Prefer:
                "return=minimal",
            },

            body:
              JSON.stringify(
                statePayload,
              ),
          },
        );
      } else {
        await rest(
          "winter_service_weather_notification_state",
          {
            method:
              "POST",

            headers: {
              Prefer:
                "return=minimal",
            },

            body:
              JSON.stringify(
                statePayload,
              ),
          },
        );
      }
    }

    return {
      evaluated,
      queued,
    };
  } catch (e) {
    console.error(
      "Automatische Winterdienst-Wetterupdates konnten nicht eingeplant werden.",
      e,
    );

    /*
     * Wetterkommunikation darf den bestehenden Notification-Processor
     * nicht blockieren.
     */
    return null;
  }
}


async function processSingleNotification() {
  let delivery: any = null;
  let deliveryTable =
    "notification_deliveries";
  let ccEmail: string | null = null;
  let outbox: any = null;

  try {

    /*
     * 1. REGISTRIERTE DELIVERY ATOMAR CLAIMEN
     */

    let claimed =
      await rest(
        "rpc/claim_next_notification_delivery",
        {
          method: "POST",
          body: "{}",
        },
      );

    delivery =
      Array.isArray(claimed)
        ? claimed[0]
        : claimed;


    /*
     * 1B. EXTERNE DELIVERY CLAIMEN
     *
     * Bewohner besitzen bewusst keinen Plattform-Benutzer.
     * Nur wenn keine interne Einzelmail wartet, wird die
     * externe Empfängerqueue verarbeitet.
     */

    if (!delivery?.id) {
      claimed =
        await rest(
          "rpc/claim_next_external_notification_delivery_v1",
          {
            method: "POST",
            body: "{}",
          },
        );

      delivery =
        Array.isArray(claimed)
          ? claimed[0]
          : claimed;

      deliveryTable =
        "notification_external_deliveries";
    }

    if (!delivery?.id) {
      return null;
    }


    /*
     * 2. OUTBOX LADEN
     */

    const rows =
      await rest(
        `notification_outbox?id=eq.${encodeURIComponent(
          delivery.outbox_id,
        )}&select=*`,
      );

    outbox =
      rows?.[0];

    if (!outbox) {
      throw new Error(
        "Outbox-Eintrag nicht gefunden.",
      );
    }


    /*
     * 2B. MANDANTENSTATUS = HARTE VERSPERRUNG
     *
     * Historische Arbeitsvorräte dürfen bestehen bleiben.
     * Ein deaktivierter Mandant darf daraus jedoch keinerlei
     * neue operative E-Mail mehr erzeugen.
     */
    const notificationOrganizationId =
      outbox.organization_id ||
      delivery.recipient_organization_id ||
      null;

    if (
      !await organizationIsActive(
        notificationOrganizationId,
      )
    ) {
      return await suppressClaimedNotification(
        delivery,
        deliveryTable,
        outbox,
        "SUPPRESSED_INACTIVE_ORGANIZATION",
      );
    }


    /*
     * 3. MAIL ERZEUGEN
     */

    let payload = outbox.payload || {};
    if (["winter_service_run.created","winter_service_run.reminder","winter_service_run.dispatched"].includes(outbox.event_type)) payload = await enrichWinterMail(outbox,payload);

    const mail =
      mailFor(
        outbox.event_type,
        payload,
        delivery.recipient_name || "",
      );


    /*
     * 4. EMPFÄNGER BESTIMMEN
     */

    const sandbox =
      delivery.sandbox_mode !== false;

    const actualRecipient =
      sandbox
        ? TEST_RECIPIENT
        : (
            delivery.delivery_email ||
            delivery.recipient_email
          );

    if (!actualRecipient) {
      throw new Error(
        sandbox
          ? "Kein Sandbox-E-Mail-Empfänger vorhanden."
          : "Kein fachlicher E-Mail-Empfänger vorhanden.",
      );
    }

    const isResidentStatusMail =
      String(outbox.event_type || "").startsWith("resident_report.resident_") ||
      String(outbox.event_type || "").startsWith("resident_report.supporter_") ||
      String(outbox.event_type || "") === "resident_report.new_admin";

    /*
     * Datenschutz:
     * Bewohner-Statusmails werden nicht als Mandanten-CC
     * weiterverteilt. Die Versandhistorie liegt serverseitig
     * in resident_report_email_state.
     */
    ccEmail =
      isResidentStatusMail
        ? null
        : await organizationCcEmail(
            outbox.organization_id,
            actualRecipient,
            sandbox,
          );


    /*
     * 5. RESEND
     */

    const resend =
      await sendMail(
        actualRecipient,
        mail.subject,
        mail.html,
        ccEmail,
      );


    /*
     * 6. DELIVERY SENT
     */

    await rest(
      `${deliveryTable}?id=eq.${encodeURIComponent(
        delivery.id,
      )}`,
      {
        method: "PATCH",

        headers: {
          Prefer:
            "return=minimal",
        },

        body:
          JSON.stringify({
            status:
              "sent",

            sent_at:
              new Date().toISOString(),

            cc_email:
              ccEmail,

            last_error:
              null,
          }),
      },
    );

    if (
      deliveryTable ===
      "notification_external_deliveries"
    ) {
      await rest(
        `resident_report_email_state?delivery_id=eq.${encodeURIComponent(
          delivery.id,
        )}`,
        {
          method: "PATCH",

          headers: {
            Prefer:
              "return=minimal",
          },

          body:
            JSON.stringify({
              status:
                "sent",

              sent_at:
                new Date().toISOString(),

              last_error:
                null,
            }),
        },
      );
    }


    /*
     * 7. OUTBOX ABSCHLIESSEN
     *
     * Ein Outbox-Event kann interne und externe Deliveries
     * besitzen. Erst wenn beide Queues leer sind, ist das
     * Event vollständig verarbeitet.
     */

    const openInternal =
      await rest(
        `notification_deliveries?outbox_id=eq.${encodeURIComponent(
          delivery.outbox_id,
        )}&status=in.(pending,processing,failed)&select=id`,
      );

    const openExternal =
      await rest(
        `notification_external_deliveries?outbox_id=eq.${encodeURIComponent(
          delivery.outbox_id,
        )}&status=in.(pending,processing,failed)&select=id`,
      );

    if (
      !openInternal?.length &&
      !openExternal?.length
    ) {
      await rest(
        `notification_outbox?id=eq.${encodeURIComponent(
          delivery.outbox_id,
        )}`,
        {
          method:
            "PATCH",

          headers: {
            Prefer:
              "return=minimal",
          },

          body:
            JSON.stringify({
              status:
                "sent",

              processed_at:
                new Date().toISOString(),

              last_error:
                null,
            }),
        },
      );
    }


    /*
     * 8. ERGEBNIS
     */

    return {
      ok: true,

      type:
        deliveryTable ===
          "notification_external_deliveries"
          ? "external"
          : "single",

      message:
        sandbox
          ? "Sandbox-Testmail erfolgreich versendet."
          : "E-Mail erfolgreich versendet.",

      event_type:
        outbox.event_type,

      outbox_id:
        outbox.id,

      delivery_id:
        delivery.id,

      fachlicher_empfaenger:
        delivery.recipient_email,

      tatsaechlicher_empfaenger:
        actualRecipient,

      sandbox_mode:
        sandbox,

      resend_id:
        resend.id,
    };

  } catch (e) {

    const msg =
      e instanceof Error
        ? e.message
        : String(e);

    if (delivery?.id) {
      try {
        await rest(
          `${deliveryTable}?id=eq.${encodeURIComponent(
            delivery.id,
          )}`,
          {
            method:
              "PATCH",

            headers: {
              Prefer:
                "return=minimal",
            },

            body:
              JSON.stringify({
                status:
                  "failed",

                cc_email:
                  ccEmail,

                last_error:
                  msg,
              }),
          },
        );

        if (
          deliveryTable ===
          "notification_external_deliveries"
        ) {
          await rest(
            `resident_report_email_state?delivery_id=eq.${encodeURIComponent(
              delivery.id,
            )}`,
            {
              method:
                "PATCH",

              headers: {
                Prefer:
                  "return=minimal",
              },

              body:
                JSON.stringify({
                  status:
                    "failed",

                  last_error:
                    msg,
                }),
            },
          );
        }
      } catch (_) {
        // Ursprünglichen Fehler nicht überschreiben.
      }
    }

    throw new Error(msg);
  }
}


/*
 * ========================================================
 * DIGEST VERARBEITEN
 * ========================================================
 */

async function processDigest() {
  let delivery: any = null;
  let ccEmail: string | null = null;

  try {

    /*
     * 1. DIGEST ATOMAR CLAIMEN
     */

    const claimed =
      await rest(
        "rpc/claim_next_digest_delivery_v1",
        {
          method: "POST",
          body: "{}",
        },
      );

    delivery =
      Array.isArray(claimed)
        ? claimed[0]
        : claimed;

    if (!delivery?.id) {
      return null;
    }


    /*
     * 2. DIGEST RUN LADEN
     */

    const runs =
      await rest(
        `notification_digest_runs?id=eq.${encodeURIComponent(
          delivery.digest_run_id,
        )}&select=*`,
      );

    const run =
      runs?.[0];

    if (!run) {
      throw new Error(
        "Digest-Run nicht gefunden.",
      );
    }


    /*
     * 2B. DEAKTIVIERTER MANDANT = KEIN DIGEST
     */
    const digestOrganizationId =
      delivery.recipient_organization_id ||
      run.recipient_organization_id ||
      null;

    if (
      !await organizationIsActive(
        digestOrganizationId,
      )
    ) {
      return await suppressDigest(
        delivery,
        run,
        "SUPPRESSED_INACTIVE_ORGANIZATION",
      );
    }


    /*
     * WICHTIGE KORREKTUR:
     *
     * Kein SELECT auf public.organizations.
     * Damit ist keine zusätzliche Tabellenberechtigung
     * für service_role erforderlich.
     */


    /*
     * 3. SNAPSHOT-ITEMS LADEN
     */

    const items =
      await rest(
        `notification_digest_items?digest_run_id=eq.${encodeURIComponent(
          delivery.digest_run_id,
        )}&select=*&order=object_name.asc,item_created_at.asc`,
      );

    if (!items?.length) {
      throw new Error(
        "Digest enthält keine offenen Aufgaben.",
      );
    }


    /*
     * 4. DIGEST MAIL ERZEUGEN
     */

    const mail =
      digestMail(items);


    /*
     * 5. EMPFÄNGER
     *
     * Digest V1 verwendet ausschließlich
     * die fachliche Empfängeradresse.
     */

    const actualRecipient =
      delivery.recipient_email;

    if (!actualRecipient) {
      throw new Error(
        "Kein Digest-E-Mail-Empfänger vorhanden.",
      );
    }

    ccEmail =
      await organizationCcEmail(
        delivery.recipient_organization_id ||
          run.recipient_organization_id,
        actualRecipient,
        false,
      );


    /*
     * 6. RESEND
     */

    const resend =
      await sendMail(
        actualRecipient,
        mail.subject,
        mail.html,
        ccEmail,
      );

    const sentAt =
      new Date().toISOString();


    /*
     * 7. DELIVERY SENT
     */

    await rest(
      `notification_digest_deliveries?id=eq.${encodeURIComponent(
        delivery.id,
      )}`,
      {
        method:
          "PATCH",

        headers: {
          Prefer:
            "return=minimal",
        },

        body:
          JSON.stringify({
            status:
              "sent",

            sent_at:
              sentAt,

            cc_email:
              ccEmail,

            last_error:
              null,
          }),
      },
    );


    /*
     * 8. DIGEST RUN SENT
     */

    await rest(
      `notification_digest_runs?id=eq.${encodeURIComponent(
        delivery.digest_run_id,
      )}`,
      {
        method:
          "PATCH",

        headers: {
          Prefer:
            "return=minimal",
        },

        body:
          JSON.stringify({
            status:
              "sent",

            sent_at:
              sentAt,

            last_error:
              null,
          }),
      },
    );


    /*
     * 9. ERGEBNIS
     */

    return {
      ok:
        true,

      type:
        "digest",

      message:
        "Digest-E-Mail erfolgreich versendet.",

      digest_run_id:
        delivery.digest_run_id,

      delivery_id:
        delivery.id,

      recipient:
        actualRecipient,

      item_count:
        items.length,

      resend_id:
        resend.id,
    };

  } catch (e) {

    const msg =
      e instanceof Error
        ? e.message
        : String(e);


    /*
     * DELIVERY FAILED
     */

    if (delivery?.id) {
      try {

        await rest(
          `notification_digest_deliveries?id=eq.${encodeURIComponent(
            delivery.id,
          )}`,
          {
            method:
              "PATCH",

            headers: {
              Prefer:
                "return=minimal",
            },

            body:
              JSON.stringify({
                status:
                  "failed",

                cc_email:
                  ccEmail,

                last_error:
                  msg,
              }),
          },
        );


        /*
         * DIGEST RUN FAILED
         */

        if (
          delivery.digest_run_id
        ) {
          await rest(
            `notification_digest_runs?id=eq.${encodeURIComponent(
              delivery.digest_run_id,
            )}`,
            {
              method:
                "PATCH",

              headers: {
                Prefer:
                  "return=minimal",
              },

              body:
                JSON.stringify({
                  status:
                    "failed",

                  last_error:
                    msg,
                }),
            },
          );
        }

      } catch (_) {
        // Ursprünglichen Fehler nicht überschreiben.
      }
    }

    throw new Error(msg);
  }
}


/*
 * ========================================================
 * EDGE FUNCTION
 * ========================================================
 */

Deno.serve(
  async (req: Request) => {

    /*
     * 0. CRON-AUTHENTIFIZIERUNG
     */

    if (!CRON_SECRET) {
      console.error(
        "CRON_SECRET ist nicht konfiguriert.",
      );

      return Response.json(
        {
          ok:
            false,

          error:
            "Server configuration error.",
        },
        {
          status:
            500,
        },
      );
    }


    const authorization =
      req.headers.get(
        "authorization",
      );

    const expectedAuthorization =
      `Bearer ${CRON_SECRET}`;


    if (
      authorization !==
      expectedAuthorization
    ) {
      return Response.json(
        {
          ok:
            false,

          error:
            "Unauthorized.",
        },
        {
          status:
            401,
        },
      );
    }


    try {

      /*
       * T-1-ERINNERUNGEN EINPLANEN
       *
       * Die RPC ist idempotent und erzeugt erst ab 18:00 Uhr
       * Europe/Berlin Erinnerungen für den Folgetag.
       */
      await enqueueTomorrowTourReminders();

      /*
       * WINTERDIENST · WETTERUPDATES
       *
       * Ereignisgesteuert:
       * - erste Mail ab GELB
       * - Verschärfung / Entspannung
       * - bei anhaltend GELB/ROT max. alle 6 Stunden
       * - nur solange der Einsatz noch nicht ausgelöst wurde
       */
      await enqueueWinterWeatherUpdates();


      /*
       * PRIORITÄT 1
       *
       * Zeitkritische Einzelbenachrichtigungen
       * haben Vorrang.
       */

      const single =
        await processSingleNotification();

      if (single) {
        return Response.json(
          single,
        );
      }


      /*
       * PRIORITÄT 2
       *
       * Digest nur verarbeiten,
       * wenn keine Einzelmail wartet.
       */

      const digest =
        await processDigest();

      if (digest) {
        return Response.json(
          digest,
        );
      }


      /*
       * NICHTS ZU VERARBEITEN
       */

      return Response.json({
        ok:
          true,

        message:
          "Keine ausstehende Benachrichtigung.",
      });

    } catch (e) {

      const msg =
        e instanceof Error
          ? e.message
          : String(e);

      return Response.json(
        {
          ok:
            false,

          error:
            msg,
        },
        {
          status:
            500,
        },
      );
    }
  },
);
