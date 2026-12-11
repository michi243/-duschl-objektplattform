# Nachvollziehbare Winterbewertung

Die bisher nur in Supabase gespeicherten Edge Functions sind hier für überprüfbare Änderungen übernommen. Deployment erfolgt gezielt je Funktion; dieser Workflow versendet keine Nachrichten und deployt nichts.

- Schneesymbole, Schneeregen/Hagel und Wahrscheinlichkeit allein ergeben keine hohe Risikostufe.
- ROT aus Stundenwerten erfordert konkret prognostizierten gefrierenden Regen mit Niederschlag, Niederschlag bei/unter 0 °C oder Schnee bei/unter 0 °C mit mindestens 0,3 mm/h Wasseräquivalent. Dies sind interne Dispositionsschwellen, kein Beweis örtlicher Glätte oder Schneedecke.
- Allgemeine GLÄTTE/FROST-Warnungen ergeben GELB. GLATTEIS/Eisregen und schwere Schneewarnungen können ROT ergeben. Gültigkeit muss mit dem betrachteten Zeitfenster überlappen; Warnmetadaten bleiben erhalten.
- Veraltete Bewertungscaches werden anhand der Bewertungsversion nicht wiederverwendet.
- Warnungen werden bei Tourmeldungen anhand ihrer Identität statt je Objekt gezählt.
- Automatische Bereitschaft benötigt konkrete, neue Begründung für den Einsatztag. GELB und unveränderte Lage erzeugen keine regelmäßigen Mitarbeiter-Wetterupdates. Die E-Mail bezeichnet eine erforderliche Prüfung und enthält die Begründung; die Vorlagenstartzeit ist ausdrücklich keine Wetterempfehlung.
- Für den ausdrücklich benannten Testmandanten erzeugt die automatische Wetterauswertung keine Mitarbeiterbenachrichtigungen oder Zustandsbuchungen. Andere Benachrichtigungsarten und vorhandene historische Einträge werden nicht verändert.

Grenzen: Lufttemperatur ersetzt keine Oberflächentemperatur. Trockene Oberflächen, Vorbehandlung und tatsächliche Schneedecke werden ohne objektbezogene Messung nicht erfunden. Die Funktion ist eine Prognosehilfe; Freigabe und örtliche Tätigkeiten bleiben eigenständige Entscheidungen. Noch keine vollständige Auswertung beliebiger manueller Oberflächenbeobachtungen und keine automatische Tourfahrzeitberechnung.

Prüfung: `node --test tests/winter-weather-evidence.test.cjs tests/winter-maintenance.test.cjs` (12 Fälle). Keine echten Mitarbeiterbenachrichtigungen zum Test auslösen.
