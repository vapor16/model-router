# model-router

Una mod per Claude Code che sceglie in automatico il modello più economico adatto a ogni task, per non sprecare token.

Prima di ogni prompt un modello piccolo (Haiku) classifica il task:

| Livello | Esempi | Modello | Effort |
|---|---|---|---|
| semplice | domande, typo, rinominare, piccole modifiche | Haiku | low |
| medio | bug normali, codice su pochi file, test, script | Sonnet | medium |
| complesso | architettura, feature su più moduli, migrazioni | Opus | high + plan mode prima |

## Regole di risparmio

- I messaggi brevi ("ok", "sì vai") non vengono classificati: costo zero, modello invariato.
- Se il modello è già quello giusto, non cambia niente.
- Non scende di modello quando la cache è calda e la conversazione è lunga (oltre 20.000 token): il nuovo modello rileggerebbe tutto senza cache e costerebbe di più. Salire si sale sempre.
- I sottoagenti di sola ricerca (`Explore`, `web-fetch`) usano Haiku.
- Se qualcosa va storto, il prompt passa comunque senza modifiche.

## Comandi

- `/router stato`: scelte fatte, cambi di modello e costo stimato della sessione
- `/router off` e `/router on`: spegne e riaccende il router
- `/router reset`: azzera le statistiche

Nella status line compare la scelta, per esempio `🧭 sonnet · medio`.

## Installazione

Al prompt di una sessione di Claude Code nel terminale:

```
/plugin install model-router --marketplace vapor16/model-router
```

Da una shell:

```bash
claude plugin install model-router --marketplace vapor16/model-router
```

Nell'app desktop, dove `/plugin` non funziona: clicca + accanto al box del prompt, poi Plugins, Add marketplace con `vapor16/model-router`, poi Add plugin.

## Personalizzare

In `hooks/register.tsx` puoi cambiare i modelli di ogni livello (`TIERS`) e la soglia della cache (`CACHE_GUARD_TOKENS`).
