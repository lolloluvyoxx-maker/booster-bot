# Booster Bot — Parte 2: problemi medi/bassi, parti mancanti, test, audit

Usa sempre il **PROMPT BASE** della Parte 1 prima di ogni prompt. Stati: `VERIFICATO`, `LETTURA`, `DA PROVARE` come nella Parte 1.

---

## G. Comandi utente e abuso

### G1 — Nessun limite di frequenza sui comandi che renderizzano canvas
**Stato:** LETTURA. **Dove:** `index.js` 1293-1309 (`help`), 877-896 (`lbPayload`), 3836-3842 (pulsante 🔄), 3844-3852 (menu help); solo `rank` usa `renderLimited` (`rank-service.js`). Un utente può saturare la CPU.
~~~
[Incolla PROMPT BASE]
Passi:
1. Crea un limiter generico per utente+guild (token bucket: 5 comandi/10 s, 2 render/5 s) in rank-service.js riusando renderLimited.
2. Applicalo a help, lb (comando e pulsanti), modstats, case, warnings; i comandi staff hanno soglia doppia; l'owner del bot è esente.
3. Quando si supera il limite: reazione ⏳ o un unico messaggio effimero ogni 30 s, mai uno per tentativo.
4. Test: 20 chiamate rapide → massimo N render, nessuna eccezione.
~~~

### G2 — AFK: una risposta per ogni utente AFK menzionato, nessuna scadenza
**Stato:** LETTURA. **Dove:** `index.js` 3711-3715, 2749-2754 (`db.afk` cresce senza limite).
~~~
[Incolla PROMPT BASE]
Passi:
1. Aggrega le menzioni AFK di un messaggio in una sola risposta (max 5 nomi, "+N altri").
2. Cooldown 60 s per canale+utente AFK.
3. Scadenza automatica: rimuovi AFK più vecchi di 30 giorni al roster tick e quando l'utente lascia il server (guildMemberRemove).
4. Neutralizza markdown nel motivo (già senza mention).
~~~

### G3 — Pingonjoin durante un raid
**Stato:** LETTURA/DA PROVARE. **Dove:** `index.js` 3779-3788, 2821-2862 (una card canvas e N invii per join).
~~~
[Incolla PROMPT BASE]
Passi:
1. Coda per guild con concorrenza 1 e massimo 1 welcome ogni 3 s per canale.
2. Se in 60 s arrivano più di 15 join: disattiva la card, aggrega ("Benvenuti A, B, C e altri 40") e logga un avviso nel modlog.
3. Non bloccare mai `membership`/`reconcileRewardMember`/grantJoinedPerks per colpa della coda.
4. Test con 200 join simulati: tempo per il percorso critico < 50 ms e nessun rate-limit error.
~~~

### G4 — `slowmode`, `botclear`, `stickymessage`: dettagli
**Stato:** LETTURA. **Dove:** `index.js` 1935-1942 (solo canale corrente, errore generico su canali non testuali), 1943-1950 (`messages.fetch` senza catch, cancella messaggi di *tutti* i bot), 3398-3416.
~~~
[Incolla PROMPT BASE]
Passi:
1. slowmode: accetta `[#canale] <valore>`; messaggi distinti per canale non supportato / permessi mancanti.
2. botclear: avvolgi il fetch in try/catch; aggiungi opzione `botclear me` (solo messaggi di questo bot) e un tetto di 100 con conteggio dei messaggi > 14 giorni ignorati.
3. stickymessage: valida tipo canale prima di ch.send e limita il testo a 2000 caratteri con messaggio chiaro; test.
~~~

### G5 — Durate composte e parser di tempo
**Stato:** LETTURA. **Dove:** `index.js` 981-986 (`dur`: solo `10m`, non `1h30m`, né decimali).
~~~
[Incolla PROMPT BASE]
Estendi dur() per accettare "1h30m", "90m", "1d12h" (somma, massimo 28d per timeout), rifiutando input ambigui; mantieni il comportamento attuale per i formati vecchi. Aggiorna help dei comandi timeout/slowmode e test con 20 input.
~~~

### G6 — `warnings`/`cases`/`history` senza paginazione
**Stato:** LETTURA. **Dove:** `index.js` 1395-1411, 1446-1463 (si fermano a ~1900 caratteri con "… and N more").
~~~
[Incolla PROMPT BASE]
Aggiungi un secondo argomento pagina (`,cases @user 2`) e pulsanti ◀ ▶ (customId `cs:` con controllo autore, scadenza 5 minuti come gli altri menu). `warnings` per un utente normale resta limitato ai propri casi. Test sui permessi e sui limiti di pagina.
~~~

### G7 — Lookup lenient in comandi di sola lettura
**Stato:** LETTURA. **Dove:** `index.js` 1406 (`cases`), 1467 (`history`), 2252 (`rank`): `getUser/getMember` non-strict possono risolvere un solo risultato parziale al posto del membro cercato.
~~~
[Incolla PROMPT BASE]
Usa strict:true in cases e history; in rank mantieni il comportamento lenient ma mostra sempre il nome risolto ("Showing <name>") quando il match non è esatto. Test con due utenti "mario" e "mariolino".
~~~

---

## H. Musica

### H1 — Coda `loop queue` può superare il massimo; altre rifiniture
**Stato:** LETTURA. **Dove:** `music.js` 167-168 (`push(finished)` ignora `MAX_QUEUE`), 163 (`unshift` per `loop track` dopo fine traccia ok), 304-321 (ogni comando richiede stare nel canale vocale), 173 (`Disconnected` senza distinguere spostamento del bot).
~~~
[Incolla PROMPT BASE]
Passi:
1. Test music.test.js: con loop "queue" e coda piena, la traccia terminata non deve aumentare la lunghezza oltre MAX_QUEUE+1 in modo incontrollato (decidi: la traccia in loop non conta).
2. Gestisci lo spostamento del bot da parte di un moderatore (stato Disconnected → Signalling/Connecting): attendi fino a 5 s su entrambe le transizioni prima di close(); aggiungi test con voice simulato.
3. `clearqueue`/`stop`: conferma testuale quando la coda ha > 10 tracce e richiedente diverso dall'autore delle tracce (opzionale, chiedi a me).
4. Mai loggare l'URL completo delle tracce.
~~~

### H2 — Funzioni musicali mancanti
Non presenti: `previous`, `seek`, `playlist`, `search`, voto-skip, DJ role. Chiedimi quali servono; per ognuna scrivi prima il comportamento atteso e i test.

---

## I. UX, messaggi e help

### I1 — Help incompleto e sotto-comandi non documentati
**Stato:** LETTURA. **Dove:** `index.js` 191 (`leveling` elenca solo status/on/off/cooldown/sync, mancano `config`, `doctor`, `history`, `undo`, `purge`), 182 (booster), 2179 (usage `levelling <status|on|off|cooldown|sync>`), 2113 (`levelling config <setting> — see README`: non dice quale impostazione è sbagliata), 232-233.
~~~
[Incolla PROMPT BASE]
Passi:
1. Genera le righe help dai metadati: per ogni def() aggiungi un oggetto {usage, description, subcommands[]} e costruisci PAGES da lì, così help e codice non divergono.
2. Test (test/safety-help.test.js): ogni comando registrato (tranne db) compare in help una volta; ogni sotto-comando documentato è gestito dal comando.
3. configure() (levelling.js) deve restituire {error:"motivo"} invece di null; mostra il motivo all'utente.
4. Aggiungi `,help <comando>` con esempi concreti per i 10 comandi più complessi.
~~~

### I2 — Messaggi in inglese, nessuna localizzazione
**Stato:** LETTURA. Bot e README in inglese, utenti probabilmente italiani.
~~~
[Incolla PROMPT BASE]
Introduci t(key, params, locale) con it/en e `,modconfig language it|en` per guild. Migra solo i messaggi rivolti agli utenti dei comandi più usati (help, rank, lb, warn, ban, timeout, levelling status). Test che ogni chiave abbia entrambe le lingue. Nessuna modifica ai nomi dei comandi.
~~~

---

## J. Parti mancanti (funzioni attese in un bot di moderazione/livelli)

Per ognuna: prima chiedimi conferma che la voglio, poi usa il prompt.

### J1 — `purge`/`clear` messaggi, `softban`, `nick`, `userinfo`, `serverinfo`, `ping`/`uptime`, `roleinfo`
`MOD_KINDS` in `leaderboard-import.js` cita già softban, purge, note, jail, mute: il bot importa statistiche per azioni che non sa eseguire.
~~~
[Incolla PROMPT BASE]
Implementa, uno alla volta, ciascuno in un commit separato con test, riusando canAct(), record(), describeDiscordError() e le regole di permesso esistenti:
1. `,purge <n> [@user|bots|links]` (1-100, solo messaggi < 14 giorni, richiede ManageMessages, registra un caso "purge" con conteggio, non salvare i contenuti).
2. `,softban <utente> [motivo]` (ban con deleteMessageSeconds + unban immediato; caso "softban"; DM prima del ban solo se configurato).
3. `,note <utente> <testo>` (caso "note", non conta come warn).
4. `,userinfo [utente]` e `,serverinfo` (card o testo; nessun dato privato come email o IP).
5. `,ping` (latenza gateway, stato storage, uptime).
Aggiorna help, PLAIN/CAT_OF, README e test di help.
~~~

### J2 — Log degli eventi (messaggi modificati/cancellati, join/leave, cambi ruolo)
Il bot salva i messaggi solo in memoria per `snipe`; non esiste un log persistente per i moderatori.
~~~
[Incolla PROMPT BASE]
Progetta `,logs set <tipo> #canale|off` con tipi: join, leave, rolechange, messagedelete, messageedit, voice. Regole: niente contenuti dei messaggi nei log se il canale è watch/media di antiminor; i log dei messaggi cancellati dal bot (suppressedSnipes) NON vengono inviati. Rate-limit di 10 log/min per tipo con riepilogo. Test. Prima dammi un design di 15 righe e aspetta la mia conferma.
~~~

### J3 — Soglie di warning con azione automatica
~~~
[Incolla PROMPT BASE]
Aggiungi `,modconfig warnactions add <n> <timeout 1h|kick|ban>` (max 5 regole). Dopo `warn`, se il conteggio warn attivi raggiunge n, esegui l'azione registrando un caso con motivo "auto: N warnings" e la notifica al moderatore. Scadenza opzionale dei warn (`,modconfig warnexpire <giorni>`). Test: conteggio, scadenza, azioni fallite (gerarchia) senza loop.
~~~

### J4 — Automod base (spam, inviti, mention massive)
~~~
[Incolla PROMPT BASE]
Design prima del codice (aspetta conferma): regole per guild, esenzioni per ruolo/canale, azioni (delete, warn, timeout), soglie, modalità "solo log". Usa i contatori in memoria con finestre scorrevoli e pulizia periodica. Non salvare il contenuto dei messaggi. Test con 1.000 messaggi simulati e misura CPU.
~~~

### J5 — Anti-minor: modalità "solo log" e esenzioni
**Stato:** VERIFICATO in parte (`minorCheck("18-")` → età 17; per input comuni testati non ho trovato falsi positivi, e nessun input patologico ha rallentato il rilevatore: ≤10 ms). Non ci sono esenzioni per staff né modalità di prova.
~~~
[Incolla PROMPT BASE]
Passi:
1. `,antiminor mode delete|log` (default delete). In "log" invia solo l'alert senza cancellare.
2. `,antiminor exempt add|remove <@ruolo>`; i membri con ManageMessages restano esenti nei canali media come oggi.
3. Registra statistiche anonime (conteggio per tipo `kind`) per tarare le regole, senza testo.
4. Test: aggiungi 40 frasi (positive/negative) a test/safety-help.test.js per bloccare i comportamenti attuali prima di modificare qualsiasi regex.
~~~

---

## K. Test, CI e qualità

### K1 — Suite non eseguibile senza dipendenze; mancano test per i bug trovati
**Stato:** VERIFICATO (8/18 file passano senza `node_modules`; gli altri richiedono `discord.js`, `pg`, `@discordjs/voice`).
~~~
[Incolla PROMPT BASE]
Passi:
1. Esegui `npm ci && npm test` con TEST_DATABASE_URL su un PostgreSQL temporaneo e salva l'output completo. Elenca i test che falliscono PRIMA di toccare il codice.
2. Aggiungi test per: A1, A2, A3, A4, B1, C1, D1, D2, E1, E3, F4 (uno per voce, nome del file indicato nelle singole voci).
3. Aggiungi nel workflow: `npm audit --omit=dev`, un job lint (ESLint con regola no-unused-vars e no-floating-promises dove possibile) e una matrice PostgreSQL 14/17.
4. Aggiungi `engines` coerente con CI (22.12) e `.nvmrc`.
~~~

### K2 — Dipendenze pinned non verificate
**Stato:** DA PROVARE (senza rete non ho potuto verificare che `pg@8.23.1` e `@discordjs/voice@0.19.2` esistano).
~~~
[Incolla PROMPT BASE]
Esegui `npm view pg versions --json` e `npm view @discordjs/voice versions --json`, verifica che le versioni in package.json esistano e non abbiano avvisi (`npm audit`). Se una versione non esiste, correggila e rigenera package-lock.json. Non aggiornare altro.
~~~

### K3 — Monolite `index.js`
**Stato:** LETTURA. 4.004 righe, 640 KB (la maggior parte font).
~~~
[Incolla PROMPT BASE]
Refactor a basso rischio, un modulo per volta, ogni passo con test verdi: (1) cards.js (render), (2) moderation.js (ban/kick/timeout/warn/cases), (3) leveling-commands.js, (4) events.js. Regola: nessuna modifica di comportamento; ogni commit sposta codice senza cambiarlo (verifica con diff). Esporta le stesse funzioni da index.js per non rompere i test esistenti.
~~~

---

## L. Prompt di AUDIT per le parti che NON ho letto a fondo
Usali prima di dichiarare il bot "perfetto": sono le zone dove possono nascondersi altri bug.

### L1 — Rendering canvas (`index.js` 433-817)
~~~
[Incolla PROMPT BASE]
Audit senza modifiche: leggi renderCard, renderCase, renderRank. Verifica: (a) testo lunghissimo, emoji, RTL, caratteri combinati non causano loop in fit(); (b) canvas con altezza dinamica ha un massimo (rifiuta > 8000 px); (c) tutte le immagini esterne passano da getImage con timeout e dimensione massima; (d) nessun valore utente va in ctx.font; (e) memoria: nessun canvas conservato dopo toBuffer. Produci una tabella problema/riga/gravità/fix proposto, poi implementa solo i problemi alti con test.
~~~

### L2 — Import statistiche moderazione e OCR (`index.js` 1474-1860)
~~~
[Incolla PROMPT BASE]
Audit: costanti di layout (MS_ROW0=414, MS_STEP=132, MS_BASE_W=1920) legate alla grafica di un altro bot; verifica cosa succede se cambia (risultati silenziosamente errati?). Controlla: limite di dimensione/pixel delle immagini, tempo massimo OCR per comando, terminazione del worker in ogni percorso (anche eccezioni), `leaderboardSource` con `recent:true` (rischio di leggere il messaggio sbagliato di un altro bot), permessi del comando (`modread` richiede ModerateMembers ma il codice interno richiede ManageGuild: allinea e documenta). Proponi un tetto di richieste concorrenti OCR (1 per guild, 2 globali).
~~~

### L3 — `study` e `pingonjoin` sotto-comandi (`index.js` 2868-3320)
~~~
[Incolla PROMPT BASE]
Audit: `study` legge log passati di altri bot con OCR e produce CSV (csvCell alla riga 2947): verifica neutralizzazione formule, limiti di tempo e dimensione, dati personali nei CSV, permessi (owner-only), e cosa resta in memoria dopo l'esecuzione. `pingonjoin`: validazione di canali/messaggio, lunghezza template, test `pingonjoin test`. Elenca problemi con riga e fix.
~~~

### L4 — Test esistenti
~~~
[Incolla PROMPT BASE]
Leggi test/*.test.js: segnala test che passano per i motivi sbagliati (mock che restituiscono sempre successo, asserzioni mancanti, timer reali), test lenti (> 2 s) e coperture mancanti per ciascun comando in index.js. Produci una matrice comando → test esistente / mancante e scrivi i test mancanti per moderazione (ban, kick, timeout, warn, unban) e per rank/lb.
~~~

---

## M. Cose verificate che FUNZIONANO (non toccarle)
- `level-progression.js`: per `linear`, `exponential` (×1.5) e `constant` (×0.37) ho controllato 3.000 livelli: `levelOf(cumulative(l)) = l` e `levelOf(cumulative(l)-1) = l-1` senza incoerenze. La curva legacy è coerente nei livelli 1-100.
- `leaderboard-import.js`: nessun rallentamento su input patologici (4.000 righe in ~36 ms, righe con migliaia di cifre in ~1 ms).
- `minorCheck`: input lunghi e ripetitivi gestiti in ≤ 10 ms.
- `ledger.sql` + advisory lock + coda `queueDb`: logica coerente con la documentazione (non provata su PostgreSQL reale).
