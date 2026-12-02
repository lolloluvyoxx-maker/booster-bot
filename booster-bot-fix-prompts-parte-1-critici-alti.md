# Booster Bot — Parte 1: bug critici e alti, con prompt di fix

Come leggere: ogni voce ha **Stato** (`VERIFICATO` = riprodotto con un esperimento su codice reale; `LETTURA` = dedotto leggendo il codice, da confermare con un test; `DA PROVARE` = serve Discord/PostgreSQL reali), **Dove** (file:riga del repo originale) e un **Prompt** da incollare a un'AI di coding.
Le righe si riferiscono ai file dello ZIP così come sono.

## Limiti dell'analisi (leggi prima)
- Nel sandbox non c'era rete: niente `npm ci`. Sono girati 8/18 file di test (quelli senza dipendenze); gli altri 10 falliscono solo per `discord.js`, `pg`, `@discordjs/voice` mancanti. **Non ho potuto eseguire l'intera suite.**
- Ho letto integralmente: tutti i moduli (`booster*.js`, `chat-xp`, `levelling`, `level-*`, `leaderboard-import`, `music`, `postgres-store`, `channel-protection`, SQL) e in `index.js` storage, helper, moderazione, livelli, XP admin, `db`, eventi, avvio/spegnimento, lockdown, booster hook.
- Letto solo di sfuggita o NON letto a fondo: rendering canvas (`renderCard`/`renderRank`, righe 433-817), `runModstatsRead` (1649-1860), `study` (2945-3320), sotto-comandi di `pingonjoin` (2868-2945). Per quelle parti vedi i prompt di audit nella Parte 2.
- Non ho eseguito nulla contro Discord reale né PostgreSQL reale.

## PROMPT BASE (incollalo all'inizio di OGNI sessione con l'AI)
~~~
Lavori su un bot Discord in Node.js >=22.12 (discord.js v14, @discordjs/voice, pg, @napi-rs/canvas, tesseract.js).
Prefisso solo ",". Nessuno slash command (vengono rimossi all'avvio di proposito). Due modalità di storage:
file JSON (config.json) e PostgreSQL (DATABASE_URL). Entrambe devono continuare a funzionare.
File principali: index.js (monolite ~4000 righe; le righe 10-12 sono font base64, non aprirle), booster.js, booster-sync.js,
chat-xp.js, levelling.js, level-*.js, leaderboard-import.js, music.js, postgres-store.js, channel-protection.js, sql/*.sql, test/*.test.js.
Regole obbligatorie:
1. Cambia il minimo indispensabile. Non fare refactor non richiesti. Non rinominare comandi né campi salvati.
2. Se cambi il formato dei dati salvati, scrivi una migrazione retro-compatibile e un test.
3. Non loggare token, contenuto dei messaggi o dati personali. I log di errore devono includere codice, nome e messaggio, non il token.
4. Per ogni fix: scrivi prima un test che fallisce (node --test, Discord simulato come negli altri test), poi il fix, poi esegui `npm test`.
5. Alla fine rispondi con: file toccati, motivo, come hai verificato, rischi residui. Non dichiarare "fatto" senza aver eseguito i test.
6. Se qualcosa nelle istruzioni contraddice il codice, fermati e chiedimelo invece di indovinare.
~~~

---

## A. Bug di logica confermati con esperimento

### A1 — Moltiplicatori < 1 ignorati in modalità `highest`
**Stato:** VERIFICATO (canale con moltiplicatore 0.5, base 100: modalità `highest` → sempre 100 XP; modalità `legacy` → 50 XP). **Gravità:** alta. **Dove:** `levelling.js` 47-58 (`factors`, `Math.max(...factors)`). Il preset `levelling config arcane` imposta proprio `highest`, quindi un admin che mette un canale "meno XP" non ottiene nulla, in silenzio.
~~~
[Incolla PROMPT BASE]
Bug: in levelling.js, amountFor(), con cfg.boosters === "highest" il fattore è Math.max(...factors) dove factors include
sempre `boost` (default 1) e `channel` (default 1). Quindi qualunque moltiplicatore < 1 (valido: 0.1-10) viene ignorato.
Passi:
1. Scrivi test in test/ (nuovo file test/levelling-multipliers.test.js) con Discord simulato minimale: canale con moltiplicatore 0.5 e
   boosters "highest" deve dare ~50% del base; ruolo 2 + canale 0.5 in "highest" deve dare 2 (il più alto tra i boost) ma il canale
   penalizzante non deve essere annullato; "stack" e "legacy" invariati.
2. Definisci la semantica in un commento: i moltiplicatori > 1 sono "booster" (si prende il più alto); i moltiplicatori < 1 sono
   "penalità" e si applicano sempre (si prende il più basso) e poi si moltiplicano. Formula: factor = max(booster>=1, 1) * min(penalità<=1, 1).
3. Implementa solo nel ramo "highest". Non cambiare "stack" e "legacy".
4. Aggiorna README (sezione `config boosters`) con la regola in una frase.
5. Esegui npm test e mostra l'output dei nuovi test.
Criterio: nessun cambio di comportamento per configurazioni con soli moltiplicatori >= 1.
~~~

### A2 — Modalità `perword` senza tetto per messaggio
**Stato:** VERIFICATO (messaggio di 300 parole → 7.500 XP con i valori di default, uno ogni 60 s). **Gravità:** media-alta (abuso/inflazione). **Dove:** `levelling.js` 57 (`max * words`); `chat-xp.js` 54-55 limita solo a 100 livelli per evento.
~~~
[Incolla PROMPT BASE]
In levelling.js, mode "perword" assegna max*words senza limite: un messaggio di 300 parole dà 7500 XP.
Passi:
1. Aggiungi al policy un campo `wordCap` (default 50 parole conteggiate per messaggio, 1-500) in `defaults` e in `configure()`
   (`levelling config wordcap <1-500>`), validato come gli altri interi.
2. In assess() usa words = Math.min(tokens.length, cfg.wordCap).
3. Test: 300 parole con wordCap 50 → max*50; configure rifiuta 0 e 501.
4. Mostra wordCap in `levelling config` e nel README. Default nuovo: non cambia i server in mode "random".
~~~

### A3 — Lock fallito lascia uno snapshot "fantasma": `lock` poi dà "busy" per sempre e il canale esce dal lockdown
**Stato:** VERIFICATO (test con overwrite che fallisce: 1° tentativo `failed`, 2° tentativo dopo aver sistemato i permessi → `busy`, record ancora salvato). **Gravità:** alta (sicurezza: il canale resta aperto durante un lockdown). **Dove:** `channel-protection.js` 16-28 (il `catch` alla riga 27 non cancella `records[key]`); `index.js` 1899 (`!g.channelLocks[ch.id]` esclude i canali con record), 1886 (messaggio fuorviante).
~~~
[Incolla PROMPT BASE]
Bug in channel-protection.js protect(): il record snapshot viene salvato (persist) prima di edit(); se edit() fallisce
(es. 50013) il record resta. Conseguenze: i tentativi successivi restituiscono "busy" e il canale viene saltato dal lockdown
(index.js riga ~1899 filtra i canali con g.channelLocks[id]).
Passi:
1. Test in test/ (nuovo test/channel-protection.test.js, stub di discord.js non necessario se usi require con PermissionFlagsBits reali:
   se i test del repo usano già discord.js, riusalo): lock con edit che lancia → deve restituire "failed" E records[key] deve essere
   rimosso e persistito; secondo tentativo con edit funzionante → "applied".
2. Fix: nel catch di protect(), se l'edit non è stato applicato, `delete records[key]` e `await persist()` (ignora errori di persist
   ma logga). Se l'edit è stato applicato ma la risposta è andata persa non c'è modo di saperlo: in quel caso rileggi
   channel.permissionOverwrites con fetch e decidi.
3. In index.js channelProtection(): distingui i messaggi: "failed" per tipo di canale non supportato (lockPermissions() vuoto) vs
   permessi mancanti (error.code 50013) vs "busy" (lock già attivo di altro tipo).
4. Il lockdown deve contare i canali falliti e riportarli per nome (max 10) nel messaggio finale.
5. Aggiungi un `levelling`-style doctor: `,lockdown status` che elenca record attivi con scope e canale (anche cancellati).
~~~

### A4 — Lockdown irreversibile se un canale bloccato viene cancellato
**Stato:** VERIFICATO (`restore(null, ...)` → `failed`, record resta). **Gravità:** alta. **Dove:** `channel-protection.js` 29-47 (riga 32); `index.js` 1898 e 1902 (`active.length` impedisce nuovi lockdown), 1911-1918.
~~~
[Incolla PROMPT BASE]
Se un canale con record di lockdown viene cancellato, freshProtectionChannel() restituisce null (errore 10003), restore() torna
"failed" senza rimuovere il record, quindi `,lockdown off` riporta sempre "N pending retry" e `,lockdown` risponde
"a lockdown is active" per sempre.
Passi:
1. Test: record per canale inesistente → restore deve restituire "gone" e rimuovere il record (persistendo).
2. Modifica index.js freshProtectionChannel(): intercetta solo error.code 10003 e restituisci un marker {gone:true}; altri errori
   (rete, 5xx) restano "failed" e riprovabili.
3. Modifica restore(): se channel è marker gone → delete records[key], persist, return "gone".
4. In `lockdown off` conta "gone" separatamente nel messaggio ("2 channels no longer exist").
5. Stessa gestione per `unlock`/`unhide` manuali.
~~~

---

## B. Sicurezza e privacy

### B1 — `,snipe` ripubblica messaggi rimossi da Anti-minor o dai moderatori
**Stato:** LETTURA (da provare con test). **Gravità:** alta. **Dove:** `index.js` 3790-3793 (`messageDelete` salva ogni messaggio), 3581-3601 (`enforceSafety` cancella con `m.delete()`), 2770-2775 (`snipe` per chiunque, `perm = null`). Anche `editsnipe`/`reactionsnipe`; la mappa `snipes` non ha scadenza né pulizia per canali cancellati.
~~~
[Incolla PROMPT BASE]
Problema: un messaggio cancellato dall'Anti-minor (o da un moderatore) viene salvato dal listener messageDelete e può essere
mostrato a chiunque con ,snipe.
Passi:
1. Test: simula m.delete() in enforceSafety e poi l'evento messageDelete: snipes.del per quel canale deve restare vuoto.
2. Aggiungi un Set `suppressedSnipes` (id messaggio, max 1000 FIFO). enforceSafety() inserisce m.id PRIMA di m.delete(); il listener
   messageDelete ignora gli id presenti. Fai lo stesso per botclear e per qualunque bulkDelete del bot (usa l'evento messageDeleteBulk).
3. Registra l'autore della cancellazione quando disponibile: se il messaggio è stato cancellato da un moderatore (audit log
   MessageDelete entry con executor diverso dall'autore) non salvarlo.
4. Aggiungi scadenza: elementi più vecchi di 10 minuti vengono ignorati e puliti (setInterval unref ogni 5 min).
5. Pulisci le mappe su evento channelDelete e guildDelete.
6. Rendi la lettura configurabile: `,modconfig snipe on|off|staff` (default `staff`: richiede ManageMessages). Documenta nel README.
7. Non salvare mai messaggi di canali dove il canale è watched/media di antiminor.
~~~

### B2 — Log di errore inutilizzabili (`e.code || e.name`)
**Stato:** LETTURA. **Gravità:** alta operativa: un TypeError viene loggato solo come "TypeError". **Dove:** `index.js` 3729 (dispatcher), 3964-3965, 4001, 3981 e molti `console.error("[x]", e.code||e.name)`.
~~~
[Incolla PROMPT BASE]
Obiettivo: errori diagnosticabili senza esporre dati sensibili.
Passi:
1. Crea logError(tag, e, ctx = {}) in un nuovo file logger.js: stampa tag, e.name, e.code, e.message e le prime 6 righe di e.stack,
   più ctx (guildId, comando, userId). Redigi qualunque occorrenza del token (process.env.TOKEN) e dell'URL DATABASE_URL.
2. Sostituisci le chiamate nel dispatcher (index.js ~3729), nei gestori process.on, in start() e nei catch di moderazione. Non
   toccare i messaggi mostrati agli utenti.
3. Aggiungi un id di correlazione (6 caratteri) che il bot mostra all'utente nel messaggio generico
   ("something went wrong, ref ab12cd") e scrive nel log.
4. Test: logError con un Error con stack non stampa mai il token; mantiene code.
~~~

### B3 — Hardening CSV/backup e dati personali nelle esportazioni
**Stato:** LETTURA. **Gravità:** media. L'export CSV (`xpExport`, righe 2312-2322) protegge da formule; l'export ledger non filtra. **Dove:** `index.js` 2312-2322, 2648-2666, 2699-2735.
~~~
[Incolla PROMPT BASE]
1. Verifica con un test che xpExport e xpReadCsv neutralizzano valori che iniziano con = + - @ TAB CR (anche dopo spazi Unicode, es. U+00A0).
2. Aggiungi lo stesso test per display_name con virgolette e newline.
3. Controlla che `,db export` e `,db read` non possano essere eseguiti da nessun altro (test: utente non owner in DM e in guild).
4. Il messaggio "Sent by DM." non deve rivelare se l'invio è fallito a metà: se un file manca, elenca quali parti sono state inviate.
~~~

---

## C. Moderazione

### C1 — Errori generici fuorvianti e perdita della causa reale
**Stato:** LETTURA. **Gravità:** media-alta. **Dove:** `index.js` 1322-1323 (ban), 1334-1335 (unban: qualunque errore → "that user isn't banned"), 1347-1348, 1362-1363, 1376-1377; `record()` 1018-1031 (`ch?.send` può lanciare in modo sincrono se il canale non è testuale, dopo che l'azione è già stata eseguita).
~~~
[Incolla PROMPT BASE]
Passi:
1. Crea in index.js la funzione describeDiscordError(e) che mappa: 10007 membro assente, 10013 utente sconosciuto, 10026 ban inesistente,
   50013 permessi mancanti / gerarchia, 50001 accesso mancante, 429/rate limit, rete, altro. Restituisce frase breve per l'utente.
2. Sostituisci i `.catch(() => null)` di ban/unban/kick/timeout/untimeout con catch che salvano l'errore e rispondono con
   describeDiscordError. In unban distingui "non bannato" (10026) dal resto.
3. In record(): se il modlog non è sendable, salta senza lanciare; avvolgi ch.send in try/catch e logga con logError.
4. Chiama `await durable()` dopo il push del caso in record() (un ban non deve perdere il caso se il bot crasha entro 5 s). Se durable fallisce,
   avvisa il moderatore con un messaggio chiaro invece di perdere il caso.
5. Test per ogni mappatura e per modlog non testuale.
~~~

### C2 — Pulsante "ban" dell'Anti-minor incoerente con `,ban`
**Stato:** LETTURA. **Gravità:** media. **Dove:** `index.js` 3872-3891: il caso non passa da `record()` (niente modlog, niente `(owner override)`, niente durable), orario con `toLocaleString("en-US")` (fuso del server), nessun DM, `deleteMessageSeconds: 604800` fisso.
~~~
[Incolla PROMPT BASE]
Passi:
1. Estrai la logica di `,ban` in una funzione banMember(ctx, user, reason, {deleteSeconds}) usata sia dal comando sia dal pulsante.
2. Il pulsante deve creare il caso con record() (modlog incluso), attendere durable() e mostrare l'orario con <t:unix:f>.
3. Rendi deleteMessageSeconds configurabile: `,antiminor purge <0-7d>` (default 7d come ora).
4. Se il ban fallisce non marcare l'alert come risolto (oggi settle() non viene chiamato nel ramo fallito: verifica e copri con test).
5. Test: due moderatori cliccano insieme → un solo ban e un solo caso.
~~~

### C3 — `delwarn`, `clearwarns` e `synccategory` distruttivi senza traccia né conferma
**Stato:** LETTURA. **Gravità:** media. **Dove:** `index.js` 1425-1443 (`delwarn` elimina qualunque caso, inclusi ban/kick), 3417-3423 (`synccategory` sovrascrive i permessi di ogni canale della categoria).
~~~
[Incolla PROMPT BASE]
Passi:
1. delwarn/clearwarns: non cancellare; marca il caso con `deleted:{by, at, reason}` e nascondilo da cases/history/warnings ma
   conservalo (soft delete). Scrivi in modlog "Case #N removed by @mod". Aggiungi `,case restore <id>`.
2. delwarn deve accettare solo casi di tipo "warn" a meno di `--any` e richiedere Administrator per --any.
3. synccategory: mostra un'anteprima (numero di canali e quanti hanno override diversi dalla categoria) e richiede `,synccategory confirm`
   entro 60 s dallo stesso utente (pattern di lockdown). Salva uno snapshot degli overwrite e offri `,synccategory undo`.
4. Test per ognuno, incluso che i record soft-deleted non compaiano nei conteggi dei warn.
~~~

### C4 — Lockdown copre solo `@everyone`
**Stato:** LETTURA. **Gravità:** media. **Dove:** `index.js` 1896-1934. Canali dove un ruolo (es. "Member") ha SendMessages esplicito in Allow restano scrivibili.
~~~
[Incolla PROMPT BASE]
Passi:
1. Nell'anteprima di `,lockdown` conta anche i canali dove un ruolo non-staff ha Allow esplicito sui permessi bloccati e mostra i
   primi 5 nomi.
2. Aggiungi `,lockdown confirm roles` che blocca anche quei ruoli (stesso schema snapshot/restore, chiave per ruolo+canale in channelLocks).
3. Esclude sempre il canale del modlog e i canali staff (configurabili: `,modconfig lockdown-exempt #canale`).
4. Aggiungi progresso ogni 20 canali (edit del messaggio) per server grandi.
~~~

### C5 — Il bot può essere moderato da un moderatore
**Stato:** LETTURA. **Gravità:** bassa. **Dove:** `index.js` 1001-1016 (`canAct` non controlla `target.id === client.user.id`).
~~~
[Incolla PROMPT BASE]
In canAct() aggiungi: se target.id === client.user.id → "i can't moderate myself". Test per ban/kick/timeout/warn sul bot.
Aggiungi anche il blocco per i bot owner configurati (BOT_OWNER_ID) quando l'autore non è owner.
~~~

---

## D. Booster e Perks

### D1 — Griglia di grazia che parte anche quando il circuit breaker blocca e senza notifica
**Stato:** LETTURA. **Gravità:** alta (possibili kick senza preavviso). **Dove:** `booster-sync.js` 97-107 e 108-122: `state.target/state.pending` vengono persistiti **prima** del controllo breaker; se la corsa è bloccata, `notify` non parte (124-128), ma il timer di grazia è già avviato. Al run successivo, dopo l'innalzamento dei limiti, i candidati con grazia scaduta vengono espulsi senza aver mai ricevuto l'avviso.
~~~
[Incolla PROMPT BASE]
Passi:
1. Test in test/guarded-sweep.test.js: corsa con candidati > maxCount (blocked) → state.pending non deve contenere nuovi
   candidati; nessun kick; poi corsa sotto soglia con grace già "scaduta" per candidati mai notificati → NON deve kickare,
   deve avviare la grazia e notificare.
2. Fix: calcola `blocked` prima di persistere; se blocked, non scrivere nuovi `pending` (mantieni quelli già noti e notificati).
3. Persisti insieme a pending un campo `notified[id] = timestamp`; il kick richiede notified (se `notify` è attivo) o una grazia
   completa dopo l'inizio effettivo.
4. Aggiorna README (sezione sweep) in due frasi.
~~~

### D2 — Roster check fragile: `memberCount` deve combaciare esattamente
**Stato:** LETTURA (da provare su server reale in crescita). **Gravità:** media-alta per server attivi. **Dove:** `booster-sync.js` 15-19, `level-sync.js` 63, `index.js` 3434 (`refreshRoster`). Se arriva un join durante la scansione, la scansione fallisce; il bot ripete ogni 10-15 minuti e in PostgreSQL `,rank`/`,lb` dicono "roster is being verified" finché non riesce.
~~~
[Incolla PROMPT BASE]
Passi:
1. Test con listPage simulata: 1000 membri, memberCount 1001 dopo la scansione (un join) → oggi errore.
2. Introduci in booster-sync.js la funzione rosterMatches(found, guild, tolerance): accetta |found.size - memberCount| <= max(2, 0.2%) SOLO se
   tutti gli id trovati sono unici e crescenti (già verificato) e il numero di pagine è coerente; in caso di differenza ritenta fino a 2 volte
   con attesa 2 s prima di fallire.
3. IMPORTANTE: le operazioni distruttive (kick sweep, purge XP, marcatura leftAt) devono continuare a richiedere corrispondenza
   esatta oppure ricontrollare il singolo membro con freshBoostMember prima di agire. Le operazioni non distruttive (classifica) possono usare la tolleranza.
4. Mostra in `,levelling doctor` e `,booster doctor` data/esito dell'ultima scansione del roster.
~~~

### D3 — Sweep: scalabilità (2 richieste REST per candidato) e finestra di 180 s
**Stato:** LETTURA/DA PROVARE. **Dove:** `booster.js` 21 (timeout 180 s), 100-160 (`inspect` fa 2 fetch), 161-172 (`ids` include ogni membro del perks server che non è booster verificato). In un server perks da migliaia di membri la pianificazione può scadere sempre.
~~~
[Incolla PROMPT BASE]
Passi:
1. Misura: nel test guarded-sweep simula 5000 candidati con inspect da 40 ms e verifica il tempo totale.
2. Pre-filtra ids usando dati già in memoria (roles dal listing REST, premium_since) per escludere chi è chiaramente non candidato.
3. Esegui inspect con concorrenza limitata (4) rispettando i rate limit di discord.js; mantieni l'ordine deterministico dei risultati.
4. Rendi il timeout proporzionale: 180 s + 30 ms per candidato (max 15 min).
5. Se il timeout scade, il risultato deve dire quanti candidati sono stati esaminati (non "scan expired" generico).
~~~

### D4 — `booster sweep` in anteprima mostra "kicked 0" quando i kick non sono disponibili; `kickBlocked` è codice morto; usage incompleto
**Stato:** LETTURA. **Dove:** `booster.js` 73, 83, 93 (ritorni senza `candidates`), 941-963 (cade nel ramo "kicked ..."), 590-592 (`res.kickBlocked` mai impostato), 608-609 (`U` omette doctor/limits/grace/protect). Nella status card (969-1010) mancano grazia, limiti, protezioni.
~~~
[Incolla PROMPT BASE]
Passi:
1. In reconcileBoosters() restituisci sempre `candidates: []` nei ritorni anticipati e un campo `reason`; in sweep preview mostra
   "Sweep unavailable: <motivo>" invece di "kicked 0".
2. Implementa kickBlocked contando i candidati con dest.kickable === false (oggi `inspect` li scarta in silenzio alla riga 152) oppure rimuovi il ramo morto.
3. Aggiorna U e PAGES[1] (index.js riga 182) con tutti i sotto-comandi.
4. Aggiungi alla status card: grace, limiti kick, utenti/ruoli protetti (conteggio), ultimo sweep.
~~~

### D5 — `,booster`/`,antiminor`/`,study` sono "admin only" nella guida ma funzionano solo per l'owner del bot
**Stato:** LETTURA. **Gravità:** media (documentazione/permessi incoerenti). **Dove:** `index.js` 267 (`HIDDEN_CMDS`), 3574-3578, 3724; help riga 182 "(admin only)"; README: "The caller ... must administer both servers, or be the configured bot owner".
~~~
[Incolla PROMPT BASE]
Decisione richiesta a me PRIMA di scrivere codice: i comandi nascosti devono essere solo per l'owner del bot o per gli Administrator?
Chiedimelo. Poi:
- Se solo owner: correggi help (rimuovi "admin only"), README e il controllo `administersPerks` (ora ha senso solo per l'owner).
- Se Administrator: togli booster/antiminor dal set HIDDEN_CMDS ma lascia `study` e `db` solo owner; aggiorna pagine di help e test safety-help.
~~~

---

## E. XP, livelli e ruoli

### E1 — Ruolo premio cancellato: retry infiniti e `levelling sync` bloccato
**Stato:** LETTURA. **Gravità:** media. **Dove:** `index.js` 1080-1098 (`applyRewards` prova `roles.add` su un id inesistente → `failed`), 3513 (`roleDelete` richiama solo la riconciliazione), `level-sync.js` 15-17 (errore bloccante). Ogni membro che sale di livello finisce con `rewardRetry`.
~~~
[Incolla PROMPT BASE]
Passi:
1. Su evento roleDelete, se l'id è in g.levelRewards: NON rimuovere il mapping automaticamente, ma salva g.invalidRewards[level]=roleId, scrivi un avviso nel modlog (una volta) e
   escludi quel livello da applyRewards e dalla riconciliazione.
2. `,levelreward list` e `,levelling doctor` mostrano i livelli con ruolo mancante (oggi doctor li aggrega con "unmanageable").
3. `,levelreward remove <livello>` e `map` ripuliscono invalidRewards.
4. Test: ruolo cancellato → nessun rewardRetry creato; mapping ripristinato con un nuovo ruolo → riconciliazione normale.
~~~

### E2 — Import/sync: README dice "non modifica i ruoli", ma la riconciliazione li assegna dopo ≤ 5 minuti
**Stato:** LETTURA. **Gravità:** media (sorpresa operativa). **Dove:** README (`lbread` / `levelling sync`), `index.js` 3480 (`applyRewards(..., remove=true, above=syncedRewardLevel||0)`), 3511-3528. Un membro importato a livello 50 senza `syncedRewardLevel` riceve ruoli ≤ 50 e perde quelli > 50.
~~~
[Incolla PROMPT BASE]
Passi:
1. Test: import lbread apply per un membro a livello 50 con reward mappati 10/20/30/40/50, mode stack: documenta cosa succede ai ruoli entro 5 minuti.
2. Decidi con me: (a) correggere il README, oppure (b) scrivere syncedRewardLevel = livello importato negli import in modo che l'import sia davvero "senza modifiche ai ruoli".
3. Se (b): aggiorna commitXp source "import" per impostare syncedRewardLevel e aggiungi un flag `,lbread apply roles` per chiedere esplicitamente l'assegnazione.
4. Aggiungi nel riepilogo dell'import: "i ruoli verranno/ non verranno assegnati".
~~~

### E3 — `levelreward add` scorre tutti i membri con REST sequenziali
**Stato:** LETTURA. **Dove:** `index.js` 2235-2239. Su server grandi blocca il comando per minuti, senza feedback né rate-limit.
~~~
[Incolla PROMPT BASE]
Passi:
1. Dopo aver scritto g.levelRewards[lvl], NON ciclare nel comando: segna rewardRetry="reconcile" per i membri con livello >= lvl
   (in withXpGuild, un solo save) e chiama reconcileRewards(m.guild).
2. Rispondi subito: "N membri verranno aggiornati entro pochi minuti".
3. `,levelling doctor` mostra quanti membri sono in coda.
4. Test: 1000 membri finti → il comando risponde in < 100 ms (REST mock mai chiamato nel comando).
~~~

### E4 — Riconciliazione ruoli: O(N) ogni 5 minuti con fetch REST per i membri non in cache
**Stato:** LETTURA/DA PROVARE. **Gravità:** media (scalabilità). **Dove:** `index.js` 3459-3511 (riga 3477 `freshBoostMember`), 3528.
~~~
[Incolla PROMPT BASE]
Passi:
1. Misura: nel test simula 20.000 record XP con 50% non in cache e conta le chiamate REST per ciclo.
2. Rendi la riconciliazione event-driven: dirty set per membro (aggiunto da guildMemberUpdate quando cambiano i ruoli, da XP level-up, da roleUpdate, da import/sync).
   Il ciclo da 5 minuti processa solo il dirty set; una scansione completa una volta ogni 6 ore.
3. Non fare fetch per membri assenti dalla cache se `xp.leftAt` è impostato.
4. Conserva il comportamento di backoff esistente (`nextRetry`) e i test reward.
~~~

### E5 — Limiti di livello incoerenti (1000 vs 10000)
**Stato:** LETTURA. **Dove:** `levelling.js` 170 (maxlevel fino a 10000), `level-import-file.js` 41 (livello fino a 10000), ma `level-sync.js` 15 e `level-history.js` 59 (1000), `leaderboard-import.js` 114 (1000), `index.js` 2218 e 2476 (reward e setlevel max 1000), 2280.
~~~
[Incolla PROMPT BASE]
Passi:
1. Crea constants.js con MAX_LEVEL_REWARD=1000, MAX_LEVEL_IMPORT=10000 (decidi con me i valori: chiedi).
2. Sostituisci i numeri sparsi, mantenendo la validazione identica quando i valori coincidono.
3. Se maxlevel > MAX_LEVEL_REWARD, `levelling config maxlevel` avvisa che i reward oltre il tetto non sono possibili.
4. Test per ciascun punto di ingresso.
~~~

### E6 — `levelling config` senza argomenti stampa JSON grezzo (può superare 2000 caratteri e fallire in silenzio)
**Stato:** LETTURA. **Dove:** `index.js` 2084 (`say(m, JSON.stringify(...))`); `say` ignora gli errori (`.catch(()=>{})`, riga 854).
~~~
[Incolla PROMPT BASE]
Passi:
1. Sostituisci con un riepilogo leggibile (curva, cooldown, range, modalità, booster, esclusioni con conteggi, bonus attivi con scadenza).
2. Se il testo supera 1900 caratteri allega `levelling-config.json` invece di troncare.
3. In `say()` logga l'errore invece di inghiottirlo.
4. Test: configurazione con 100 bonus non produce errore silenzioso.
~~~

### E7 — Messaggio di level-up: username non neutralizzato
**Stato:** LETTURA. **Gravità:** bassa. **Dove:** `index.js` 1117-1128 (`{user.name}` inserisce lo username grezzo; mention già limitate da `allowedMentions`).
~~~
[Incolla PROMPT BASE]
Escapa markdown e link negli username inseriti in levelAnnouncement (\\ * _ ~ ` | > [ ] ( ) e @everyone/@here con zero-width). Test con username "[x](http://evil)" e "@everyone".
~~~

### E8 — `addxp`/`setlevel` accettano bot
**Stato:** LETTURA. **Dove:** `index.js` 2453, 2473. I bot entrano nella classifica in modalità file.
~~~
[Incolla PROMPT BASE]
Rifiuta target con user.bot in addxp, setlevel, resetxp (messaggio chiaro). Escludi sempre i bot da rankingOf() e dalle query PostgreSQL di classifica se ci sono record legacy. Test.
~~~

---

## F. Persistenza e deploy

### F1 — Ogni salvataggio PostgreSQL serializza TUTTI i record XP
**Stato:** LETTURA. **Gravità:** media-alta con molti membri. **Dove:** `postgres-store.js` 10-58 (`split` fa `JSON.stringify` per ogni riga XP di ogni guild a ogni `write`), 292-300; `index.js` 63 (modalità file: `JSON.stringify(db, null, 2)` sincrono e con indentazione); `index.js` 135-144 (`G()` crea `DEFAULTS()` ad ogni chiamata, anche per ogni messaggio).
~~~
[Incolla PROMPT BASE]
Passi:
1. Benchmark in test (non nel CI): 100.000 record XP, un solo record modificato → misura il tempo di write() e di flushFile().
2. Introduci tracciamento "dirty" per XP: save() resta com'è, ma aggiungi markXp(guildId,userId) usato da chat-xp.js, commitXp e i comandi XP;
   write() ricostruisce e confronta solo i record marcati (full scan ogni 10 minuti come rete di sicurezza).
3. In G(): costruisci DEFAULTS una volta (frozen) e usa structuredClone solo per chiavi mancanti.
4. Modalità file: togli l'indentazione (opzione `CONFIG_PRETTY=1` per mantenerla) e valuta writeFile asincrono con coda.
5. Non cambiare lo schema delle tabelle. Tutti i test esistenti devono passare.
~~~

### F2 — Spegnimento senza timeout di sicurezza
**Stato:** LETTURA. **Dove:** `index.js` 3985-3997: se un job in volo si blocca, il flush finale non avviene mai e Railway uccide il processo.
~~~
[Incolla PROMPT BASE]
In start(): avvia un timer di 8 s (unref NO) al primo SIGTERM; allo scadere esegui comunque un flush finale con timeout e poi process.exit(1) loggando quali job erano ancora attivi.
Test: job finto che non termina mai → il processo termina entro 9 s con il flush tentato.
~~~

### F3 — Health check sempre "ok"
**Stato:** LETTURA. **Dove:** `index.js` 3998.
~~~
[Incolla PROMPT BASE]
Rispondi 200 solo se client.isReady() e (postgres assente oppure ultimo write riuscito < 60 s); altrimenti 503 con JSON {ready, db, uptime}. Non esporre dettagli sensibili. Test con server http in-process.
~~~

### F4 — Hydration di PostgreSQL può andare in crash con righe orfane
**Stato:** LETTURA. **Dove:** `postgres-store.js` 270-285 (`row.data.guilds[r.guild_id]` non è protetto con `??=` come a 259, a differenza di `member_xp`).
~~~
[Incolla PROMPT BASE]
Usa (row.data.guilds[r.guild_id] ??= {}) in tutte e tre le hydration (booster_state, booster_member, booster_kick_audit) e logga una volta le righe orfane. Test: righe booster per guild assente nel JSON base → avvio senza eccezioni.
~~~

### F5 — Requisiti PostgreSQL e timeout migrazione non documentati
**Stato:** LETTURA/DA PROVARE. **Dove:** `sql/ledger.sql` 22 e 26 (`CREATE OR REPLACE TRIGGER`: richiede PostgreSQL ≥ 14), `postgres-store.js` 81 (`statement_timeout: 30000` anche per la prima migrazione/seed), `sql/rollback.sql` 11 (`DROP TABLE` senza `IF EXISTS`).
~~~
[Incolla PROMPT BASE]
Passi:
1. Alla connessione leggi `SHOW server_version_num` e rifiuta < 140000 con messaggio chiaro; documenta nel README.
2. Per la transazione di migrazione imposta `SET LOCAL statement_timeout = 0` (solo lì).
3. rollback.sql: usa `DROP TABLE IF EXISTS` per ogni tabella e verifica con un test su DB temporaneo che sia idempotente.
4. Test su PostgreSQL 14 e 17 nel workflow (matrice).
~~~

### F6 — Font duplicati e mai caricati da file
**Stato:** VERIFICATO (cartella cercata: `./fonts`, i TTF sono nella radice). **Dove:** `index.js` 149-156 e 10-12 (630 KB base64), radice del repo (3 TTF inutilizzati).
~~~
[Incolla PROMPT BASE]
Passi:
1. Decidi con me: tenere i TTF nel repo e caricarli dalla radice, oppure rimuovere i file dalla radice e tenere il base64.
2. Se carichi dai file: FONT_DIR = __dirname, rimuovi le tre righe base64 da index.js (righe 8-13) e verifica che renderHelp/renderRank funzionino.
3. Test banner-card esistente deve passare. Controlla `[font] Poppins caricato: true` in avvio.
~~~
