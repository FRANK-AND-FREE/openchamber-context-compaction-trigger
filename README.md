# Context Compaction

Lokale OpenChamber-Extension mit einem OpenCode-Plugin für zentrale, modellunabhängige Compaction-Schwellen.

## Verhalten

- **Top-Level-/Lead-Sessions:** standardmäßig Compaction ab etwa **200.000 Token**.
- **Child-/Subagenten-Sessions:** standardmäßig Compaction ab etwa **240.000 Token**.
- Beide Werte lassen sich unter **Settings → Extensions → Context Compaction** ändern. OpenChamber lädt das Plugin bei einer Änderung neu.
- Die Anforderung wird mit `delivery: "queue"` eingereiht und überholt keine wartenden Nutzernachrichten.
- Doppelte Anforderungen, fehlgeschlagene Requests und gelöschte Sessions werden behandelt. Bei einem Fehler versucht das Plugin es nach 60 Sekunden an einem späteren Schritt erneut.

Es gibt kein Panel und keinen Node-Service. Das Plugin läuft nach der Installation in OpenCode mit dessen vollen Rechten.

## Messgrenze

Die Schätzung nach einem Modellschritt entspricht OpenCodes eigener Berechnung:

```text
input + cache.read + cache.write + output + reasoning
```

Tool-Ergebnisse, die nach der letzten Modellantwort entstanden sind, fehlen bis zur nächsten Provider-Messung. Die Auslösung erfolgt daher an Schrittgrenzen und ist nicht token-genau. Kleinere native Modellfenster können weiterhin früher durch OpenCodes automatische Compaction verdichtet werden.

Compaction fasst älteren Gesprächsverlauf zusammen und ist verlustbehaftet. Die Extension ist eine Compaction-Schwelle, keine harte Abbruchgrenze und kein Verbrauchs- oder Kostenlimit.

## Entwicklung

```sh
npm test
npm run check
npx bunx openchamber-guest-check
```

Wichtige Dateien:

- `package.json`: Manifest und die beiden Einstellungsfelder
- `plugin/index.js`: OpenCode-Plugin ohne Imports
- `tests/context-compaction.test.js`: Unit-Tests mit simuliertem OpenCode-Kontext
- `assets/icon.svg`: Extension-Icon
- `.github/workflows/check.yml`: CI mit Tests und OpenChamber-Paketcheck

## Installation aus GitHub

Nach dem Veröffentlichen des Repositories kann die Extension auf anderen Instanzen über diesen Link oder über **Settings → Extensions** mit der Repository-URL installiert werden:

[Install Context Compaction](openchamber://extensions/install?url=https%3A%2F%2Fgithub.com%2FFRANK-AND-FREE%2Fopenchamber-context-compaction)

Repository-URL:

```text
https://github.com/FRANK-AND-FREE/openchamber-context-compaction
```

## Hinweis ohne Funktionsgarantie

Die Extension wird ohne Gewähr bereitgestellt. Es kann keine Garantie übernommen werden, dass sie in jeder OpenChamber-/OpenCode-Version, auf jeder Instanz oder mit jedem Provider funktioniert. Bitte vor dem produktiven Einsatz in einer Testinstanz prüfen.
