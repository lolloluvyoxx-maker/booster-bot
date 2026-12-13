<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:99dd9483974225564861e15089f14410ea116a55ad8765cd5e37c62b4fd4231d -->

# XX Bot

## ✦ Repository guide

| Path | What lives here |
| --- | --- |
| [`index.js`](index.js) | Stable entry point for `npm start` and Railway |
| [`src/bot.js`](src/bot.js) | Bot startup, event handlers, and command registration |
| [`src/features/`](src/features/) | Booster perks, leveling, moderation, and music |
| [`src/discord/`](src/discord/) | Owner access and command registration helpers |
| [`src/storage/`](src/storage/) and [`sql/`](sql/) | PostgreSQL store, schema, and rollback scripts |
| [`src/shared/`](src/shared/) | Parsers shared by multiple features |
| [`assets/fonts/`](assets/fonts/) | Bundled Poppins fonts and their license |
| [`test/unit/`](test/unit/) and [`test/integration/`](test/integration/) | Module checks, bot scenarios, and PostgreSQL tests |

The default local data file is still `config.json` at the repository root. `CONFIG_PATH` and `DATABASE_URL` still work as before. Optional custom font files can still go in a root `fonts/` directory.

<!-- /coderabbit-ai-generated:v1 -->

## Music

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:4d13867a0d0e65058c125df3c4ff221315c1897b8b993447e1636902f4cdd2b7 -->

Use `,help Music` to open the three Music pages. Join a regular Discord voice channel, then use `,play` with an audio attachment on the same message. You can also paste a direct HTTPS link to an approved audio file. Music commands use the comma prefix.

<!-- /coderabbit-ai-generated:v1 -->

Queue: `play`, `queue`, `remove`, `move`, `shuffle`, `clearqueue`. Playback: `nowplaying`, `pause`, `resume`, `skip`, `stop`, `loop`, `volume`. Connection: `join`, `leave`.

The queue holds up to 50 upcoming tracks. Each track plays for up to 30 minutes. The bot leaves after two minutes without a track or without anyone listening. The voice controls require you to be in the bot's channel. `,queue` and `,nowplaying` can be read from any text channel where the bot can reply.

### Hosting

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:70959a78d54268028cbd5fdc4b349df4e472797fc03c0549f84d7709b74621a9 -->

Use Node.js 22.12 or newer and install FFmpeg so `ffmpeg` is on the process's PATH. Install dependencies with `npm ci`, set `TOKEN`, then run `npm start`. For Music, grant the bot **Connect** and **Speak** in the voice channel and **Attach Files** where it replies. The bot must be able to reach Discord's voice servers over UDP.

### PostgreSQL and private backups

On Railway, add a PostgreSQL service and set `DATABASE_URL` on the **bot service** to the PostgreSQL service variable (for a service named Postgres: `${{Postgres.DATABASE_URL}}`). Keep one bot replica. PostgreSQL is checked before the bot logs into Discord. On first boot it copies the bot's existing `config.json` (or `CONFIG_PATH`) if available. Once PostgreSQL has bot state, it takes precedence. Keep a copy of any old file and make it available on the first boot if it contains progress you need. Existing unrelated PostgreSQL tables are never imported or modified.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:f451ed2eb97fdd798eb44240e653fe6925feeda901e6137815adf4b150989afd -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:715175f63a52bb42f4407a918783a013258e2b744bbd518dfb648a7abea439da -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:f72addc3faf05496dee5814ecc534ec111e4419076996256b3321f20256151b8 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:d5071e77e27c614ee5c8d6c857dea4211b45f04d2ff454256e9bc11483198002 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:4c9f5a7115105fb4e36b2a696c5536b11fe1aa1c9f9825f94ca8a080f2fd3c38 -->

Owner commands use the Discord application owner or team owner. Set `BOT_OWNER_ID` to explicitly override that with one Discord user ID or a comma-separated list. There is no built-in fallback account. On Railway, set this variable on the bot service and redeploy. Use `,help owner` in a server or DM to verify access. Database commands remain unlisted in public help. `,db export` sends bot data across all guilds, including AFK entries and extra persisted fields; PostgreSQL exports include a snapshot of the bot-managed tables. To replace the bot database, send `,db read` in a DM with a complete backup attached. The bot first sends a backup of the current state; if delivery fails, it does not restore. Restoring replaces the bot's existing data, including XP history and pending announcements. Tables unrelated to the bot are not included; if the target database contains other tables, the bot stops without restoring. A complete PostgreSQL backup is required for those tables. Older backups can restore only the fields they contain. `,db inspect` produces a private summary, XP spreadsheet and JSON copy without changing data. For multipart bot exports, reply to a consecutive part in DM with `,db read` or `,db inspect`; up to 49 parts and 128 MiB decompressed are supported. Import spreadsheet ID columns as text to avoid rounding Discord IDs.

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

Discord audio attachments work by default. To allow direct audio from a server you trust, set `MUSIC_AUDIO_HOSTS` to its exact hostname, or use a comma separated list. For example, `MUSIC_AUDIO_HOSTS=audio.example.com,media.example.org`. The hosts must serve the audio over HTTPS without redirects. Links to pages such as YouTube or Spotify and external playlists are unsupported.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:5bb44ca39eff4318f2c2e6207fa0386f473b0ee91b14686b7c2bc8c0de9934f7 -->

Run `npm test` to verify command dispatch, moderation imports and its OCR, XP imports, welcome delivery and the audio decoding path locally. The tests need FFmpeg and use simulated Discord data; no Discord bot token is needed.

## Moderation and level imports

- Reply to another bot's moderation leaderboard or attach its screenshot with `,modread` (also `,modstats read` or `,mod read`). A message link works if you can view the source channel and read its history. An example text row is `<@USER_ID> — 42 actions | ban 10 | warn 9`. Reimporting a moderator replaces their imported total. Local case records and live audit events are counted separately; import a baseline that does not overlap the actions you already count locally. Use `,modread set <@user> <count>` for a manual correction. Imports require both **Moderate Members** and **Manage Server**. Live audit updates require **View Audit Log** for the bot.
- Reply to a leaderboard message with `,lbread` to preview an XP import. Paste one row per member, for example `<@USER_ID> | total XP 450` or `<@USER_ID> | level 2 | progress 30`. A Discord message link, embed fields and an attached UTF-8 `.txt` file with those rows are supported. Use `,lbread apply` with that source to write the recognized values. For a screenshot in the bot's leaderboard layout, preview with `,lbread`, check the generated text file, then attach it to `,lbread apply`. Raw screenshots never write XP.
- `,lbread roles` previews members who have a configured level reward role but no saved XP. `,lbread roles apply` seeds the minimum XP for their highest configured role. Existing XP stays intact in this mode. `,lbread export` downloads a CSV of all non-bot members, including tracked XP and the highest configured level role they actually hold. An empty XP field means the bot has no tracked total for that member. Import and export require **Manage Server**; imports write XP without editing Discord roles.
- To set up `,pingonjoin`, add the target with `,pingonjoin channel #welcome`, then enable it with `,pingonjoin on`. Run `,pingonjoin test` to see which channels delivered a welcome, which used text because the card was unavailable, and whether ghost ping cleanup failed. The bot needs the privileged **Server Members Intent** to receive join events and permission to send messages in the welcome channel. It needs **Attach Files** there to include a card.


<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:00d0c2a427224e055f205e8537ddc34c20766754fe60f2fcc2631cddd37502a8 -->

<!-- /coderabbit-ai-generated:v1 -->

### Recover existing levels from Discord roles

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:ee7a02979c9efecdd16a25592bc2a625cdefe287b5fb9edd8bf622f2cd9c771e -->

1. Map each existing level role with `,levelreward map <level> <@role>` if it isn't already configured. This registers the mapping without giving the role to anyone. Use a different role for each level.

<!-- /coderabbit-ai-generated:v1 -->
2. Run `,levelling sync preview` to see how many members match and how many XP totals would increase.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:c41bb46e3a761ef0fe7f0b30e6fe70b13d1c088ac0e105f22bb34f2292251d10 -->

3. Run `,levelling sync` to apply the sync. It requires **Manage Server**, and the bot needs the **Server Members Intent** enabled. Both `,levelling` and `,leveling` use the comma prefix.

<!-- /coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:a64da6dd348040a0c3c1216be8e66205b0a21d36fc60d252c2d6b6eed024c37b -->

If a member has several configured roles, sync uses the highest one. It only increases XP up to the minimum for that level, preserves any higher XP or progress already tracked, and leaves the member's roles unchanged. XP within a level can't be recovered from a role alone. The bot records the recovered reward level so ordinary XP gains continue with later rewards. If the member scan fails or the role configuration changes during the scan, the sync doesn't apply any updates. Leveling must be enabled for members to earn XP from new messages.

### Recover levels from DJK’s announcement channel

1. Copy the user ID of the original DJK bot that posted the announcements. Run `,levelling sync #levels <DJK_ID> preview`.
2. Check the recognized announcements, current member count, and any linked examples the parser could not verify. Then run `,levelling sync #levels <DJK_ID>` to apply.

The bot reads the channel all the way to the oldest available message. It accepts announcements such as `<@USER_ID> has reached lvl **19**` from the specified bot. It matches real Discord mentions by ID and takes the highest observed level for each current member. Reward mentions at the end of an announcement are ignored. Configured roles still provide a fallback for missing history or a higher confirmed level. Role mappings are optional in channel mode.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:d6cb30202dd228898d2ba044b508e0e909397669159ea3a6cf8c63ccd2ef32a4 -->

Re-running the sync never reduces XP. Deleted announcements, levels that were never posted, and progress within a level cannot be recovered from the channel. An incomplete scan, unreadable source, or ambiguous announcement blocks saves. The bot and command user need **View Channel** and **Read Message History** in the source channel; enable both **Message Content Intent** and **Server Members Intent** for the bot. For a long scan, `,levelling sync cancel` stops it before saving. The scan starts at the newest page available when it begins; re-run if new announcements arrived during the scan.

## Booster perks and ongoing XP

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:690c995b11beabf57b4c6310891bf203a06d1590aea58a542ec7482fd3d6b8a4 -->

To use a second server for perks, invite the bot there, then run `,booster perks <server ID>` and `,booster access <role ID>` from the main server. Use a role dedicated to this Booster setup. The bot needs **Manage Roles** and a higher role than each role it manages, in both servers. Enable **Server Members Intent**. Boosters must join the perks server before the bot can grant its role.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:25083afdbccbcb8b0c02c06691211dfe7b654ea260d1ab21e5779924aebfcac2 -->

When a member starts boosting, the bot sends the configured `,booster boostmsg` privately by default. Set the unboost message with `,booster unboostmsg <text>` and run `,booster dm on` to enable unboost DMs as well. Booster must be enabled with `,booster enable`. `{guild}` and `{server}` insert the main server name; `{user}` inserts the member mention. Run `,booster dm test` for a boost preview or `,unboost dm test` (also `,booster unboost dm test`) for an unboost preview. Each test sends the configured message only to the caller, even if live notifications are disabled; it does not change settings or record a boost event. Discord may reject DMs when a recipient has them closed. The staff channel receives the result card. Use `,booster dm off` to opt out of DMs. A current booster joining the perks server gets the approved role after the bot verifies their boost in the main server. Use `,booster doctor` to check the binding and `,booster sync` to repair access for current members.

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:484bba6669c87b4a7523e985a9dee0a35dba9ec8ff7072fd0633fc95f23fc147 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:6a422fd4d5af9d333ef4856744b34bfd632c3b324352ebd8f395d0832b3fdc5c -->

Manual `,booster sync` grants missing roles. **`,booster sweep` only previews** candidate IDs and the reason. Use `,booster sweep confirm` to run the check and start or continue the grace period. Real runs require a dedicated, editable access role, Kick Members in the perks guild and a writable Booster or moderation log in the source guild. The caller setting up the link must administer both servers, or be the configured bot owner. **After upgrading, run `,booster access <role ID>` again** to authorize the existing binding. Same-guild, shared, managed and privileged access roles are rejected.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:f2827664e2382d0e57a2f079f853c00a5f612d223706e01991e20fc764ae9905 -->

The first confirmed observation of ineligibility starts a **24-hour** grace. `,booster grace <1–720>` changes it in hours. Boosting again cancels pending removal. A complete scan checks both guilds before kicking; each candidate is checked again just before the request. Bots, owners, administrators and exempt members are protected. Use `,booster exempt add @role` in the main guild or `,booster protect add user|role <ID>` for additional exemptions (role IDs refer to the perks guild). The default breaker stops a run with more than **5 candidates or 10% of the perks guild**, even during grace. Change limits with `,booster limits <count 1–20> <percent 1–25>`. Check `,booster doctor` for requested intents, permissions, missing roles and last runs. A Discord kick cannot be rolled back; an API disconnect can leave its recorded outcome unconfirmed. Enable `,booster dm on` to notify newly pending members in runs below the breaker thresholds. A closed DM does not change eligibility.

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

Existing installations continue periodic role reconciliation until explicitly opting in to kicks with `,booster autosweep on`. Once enabled, automatic kicks run at startup and every 15 minutes while Booster is enabled. Use `,booster autosweep off` to stop the periodic job.

<!-- /coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:4f0bb3383c8bf7a50bf0f13611d842e8dd93beabe3048935f53a9b8aca23261f -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:408ec14acffec1370bde47c1d02d5687b677e6bc708ab478a655a4973c4511d6 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:46d59b088b2ffb509b10e5e96ba3ae630d2d65cc681fbcbc5e6dd4890ebc4caf -->

### Moderation safeguards

- `,lockdown` previews the scope. Run `,lockdown confirm` from the same account within 60 seconds to lock text, forum, announcement and voice channels. `,lockdown off` restores the saved permissions and reports manual changes it kept or restores that need retrying. `,unlock` and `,unhide` only restore snapshots saved by this version; check Discord's channel settings for older locks.
- Commands that change moderation or XP accept a mention, ID, or exact unambiguous member name. Ordinary members can view their own warnings with `,warnings`; staff can view other warnings. Moderation notifications are attempted only after the action succeeds; delivery may fail after a member leaves the server.
- `,setbotpfp` and `,setbotbanner` accept a Discord attachment or a direct HTTPS link on an approved Discord CDN host (up to 8 MiB).

### XP, rewards and rankings

`,resetxp all` previews the reset. Use the one-time confirmation code within 60 seconds. The bot must send an XP CSV backup by DM before clearing XP. Reward cleanup is saved alongside the reset and retried for uncached members by the reward reconciliation job.

<!-- /coderabbit-ai-generated:v1 -->

**Leveling starts off on new servers.** For Arcane-style settings, run `,levelling config arcane` before `,levelling on`. The preset is optional: `,levelling on` alone enables XP with the existing settings. Run `,levelling doctor` on Discord to check storage, XP status and reward permissions.

<!-- /coderabbit-ai-generated:v1 -->

- `,levelling on|off`, `,levelling status [@member]`, `,levelling doctor`: enable chat XP, inspect cooldown and diagnose delivery. Enable **Message Content** and **Server Members** intents in the Developer Portal. The bot requests both at startup. In both guilds grant **Manage Roles** and place the bot above its managed roles; allow **View Channel / Send Messages / Attach Files** where appropriate.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:60bc79e8381d95d6608a3461865ca68bbeedffd1b1ab0c03f1adc85a1a4f3df0 -->

- Level L costs **5L² + 50L + 100 XP** to reach L+1. Defaults: 15–25 XP per ordinary message, once every 60 seconds; consecutive copies of the last awarded text within 120 seconds do not earn XP. Bot, webhook, system and recognized command messages are excluded. The duplicate digest is held in a bounded memory cache; the PostgreSQL cooldown survives restarts.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:c50724b079ebccb5541ba616c211569c380230463483d7c6d3692da699a5a0f6 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:c3ad13a58b21c640e0b3191ab58956bbbc264015571d08513458fabede02a916 -->

- Set a dedicated announcement channel with `,levelchannel #levels`. Every level crossed by a chat XP award gets its own message. When a channel is configured, pending messages are saved with XP and retried there instead of being posted in chat. If the channel is deleted or the bot loses permission, fix the permissions or set a new channel to resume delivery. The default chat destination (or `,levelchannel here`) still sends to the originating channel without a persistent retry queue. Sync and imports do not generate chat level-up announcements. Mapped reward roles appear as unlocks in the queued announcement; Discord role assignment is handled and retried separately.

<!-- /coderabbit-ai-generated:v1 -->
- A rejected payload (invalid content or Discord AutoMod) remains in the queue and is retried after five minutes. Other announcements can be sent meanwhile. Channel-wide errors, including lost permissions, pause the delivery loop and are retried separately. The logs distinguish `[level announcement deferred]` (individual payload) from `[level announcement pending]` (delivery interrupted).

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->
- `,levelling cooldown <5–300>`; `,levelling config range <min> <max>` (1–1000); `config length <1–1000>`; `config duplicate <0–3600>` seconds; `config exclude channel|role <ID> on|off`; `config multiplier channel|role <ID> <0.1–10>` or `config multiplier boost <0.1–10>`. Use the full `,levelling config` prefix for each. Highest matching role multiplier × channel multiplier × booster multiplier; round once, minimum 1 XP.
- `,levelreward mode stack|replace`: stack is the default. Replace keeps the highest eligible mapped role. Only configured reward IDs are managed. A confirmed sync preserves previous progress; routine awards do not backfill below the recovered floor. Rejoining restores the configured rewards. Reconciliation runs every five minutes, in batches, and after relevant Discord role events. Failed periodic attempts back off up to six hours.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:b5e109979019fbb545c97ee73dd6e462bf8f932857f35b42d592aa691a0bb4f1 -->

- `,rank [@member]` and `,xp [@member]` show a member’s level and XP; `,lb` and `,leaderboard` show the active guild leaderboard. Ties use ascending user ID. PostgreSQL ranking waits for roster verification. Pages are cached for three seconds. Former members are retained by default; `,levelling purge <days>` allows removal of XP after a verified absence (0 disables, PostgreSQL roster job). History is retained.

<!-- /coderabbit-ai-generated:v1 -->
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:e42824fe7e4fe484c35b2f40fad32f197cd9bef15b25a20cb1352328c20caabb -->

- Commands always use the comma prefix. On startup the bot removes its old slash command registrations, including guild registrations. Configuration, history and undo require **Manage Server** or the configured bot owner. Use `,levelling history @member` for the latest ten XP changes and `,levelling undo @member` to reverse the most recent outstanding manual delta while preserving intervening organic XP.

<!-- /coderabbit-ai-generated:v1 -->
- `,lbread apply` and `,levelling sync` never reduce existing XP. `,lbread export` sends the roster CSV by DM; open DMs before running it.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:18f98076061f4b8a964c2f72ad9c5d2cabe6e4f36a253d8561b68686b47a5d6a -->

### Arcane-style leveling options

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:0adcc829ad5078006082bfa84e4f72934cb2472730bc25eb43b0f19dfbf62172 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:f8af5e04d541b9f57375ee93b6fccdb9d282b13488c4abf39acd1b480554496c -->

Use `,levelling config arcane` to use linear progression on a server that has no XP and no selected curve. The preset also defaults duplicate filtering to off and chooses the highest XP booster; it preserves explicitly configured settings. A server with existing XP keeps its current curve, total XP and levels. Its members retain their rewards. All options work with the existing comma commands. Use `,levelling config curve flat [multiplier]` as an alias for `constant` (1,000 XP per level at multiplier 1). The same curve-change restrictions apply. In `highest` mode the largest bonus is multiplied by the strongest configured penalty, if any. Regular gains in `stack` and `legacy` use their existing rules.

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

| Command | Behavior |
| --- | --- |
| `,levelling config curve linear\|exponential\|constant [multiplier]` | Select a documented Arcane curve before XP exists. The multiplier is 0.01–10. Fractional costs are rounded per level. The legacy curve is available as `legacy` at multiplier 1. |
| `,levelling config mode random\|perword` | Random XP between the configured limits, or the configured maximum per qualifying word. A word needs at least three alphanumeric characters; non-alphanumeric characters cannot make up half or more of the message. |
| `,levelling config maxlevel <0–10000>` | Cap organic awards at that level; 0 disables the level cap. No existing XP is lowered. A single organic award crosses at most 100 levels for delivery safety. |
| `,levelling config messages\|threads\|forums\|voicetext on\|off` | Enable or disable message XP for these surfaces. |
| `,levelling config allow <channel> on\|off` | Limit XP to the listed channels (and their threads). An empty list allows all; exclusions take precedence. |
| `,levelling config boosters highest\|stack\|legacy` | Use the highest multiplier, add percentage bonuses, or keep the original multiplicative behavior. |
| `,levelling config reaction off\|add\|receive\|both` | Opt into reaction XP. Adding and receiving reactions share the same cooldown for each member. |
| `,levelling config voice on\|off` | Opt into voice XP. Only unmuted, undeafened members count toward the quorum. Use `config voice members <1–99>` and `config voice antiafk on\|off`. The local anti-AFK rule reduces awards after three hours of continuous eligibility. |
| `,levelling config voice\|reaction <min> <max> <seconds>` | Set a source's award range and cooldown separately from chat. Defaults: 3 minutes for voice, 5 minutes for reactions. |
| `,levelchannel #levels\|here\|off` | Choose where announcements go or pause them. Already pending announcements are retained when paused. |
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:ba0aafc8c3ae4620c7b2982763c336c4a2c029d315cd5c7955d34f01d0231ba9 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:8bcda3baf227004d5777f6b8cd1d6bc8fd74401314716060afb0b11672ac5941 -->

Use `,level` as an alias for `,rank`.

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

The announcement template accepts the existing tags and Arcane-style user tags: `{user.mention}`, `{user.name}`, `{user.username}`, `{user.id}`, `{user.level}`, `{user.previous_level}`, `{user.next_level}`, `{user.xp}` (progress within the announced level) and `{user.required_xp}` (cost to advance from that level). One announcement is queued for each level crossed when a dedicated channel is configured.

Reference: [Arcane leveling settings](https://docs.arcane.bot/plugins/leveling/setup/xp-options). The bot's management interface is Discord commands. Arcane's dashboard, vote bonuses, hosted leaderboards, and premium template directives are not included.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:555fe7457eb72381d143a5d6af60b357a96c7a5a5823941f959f71a68fb99e9c -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:9cfeba7e7b358986bacdc5f43e4e0bba092381f43c685299b77679d2ac527a66 -->

### Importing progress

Start the bot with `npm start`. Chat, reactions and voice all write through the same XP and announcement code.

<!-- /coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:fa709d8cd045392542ff1a712c303dd58907cb59f394e6e3acd9b656dad52e00 -->

- Attach a CSV or JSON export and use `,lbread preview`, then `,lbread apply` to save. Include `user_id` and either `xp` or `level` (or both); JSON IDs must be strings. JSON arrays, `players` / `users` arrays, and maps keyed by Discord ID are supported. Imports are limited to current human members. The stored result is the highest of the existing XP, imported XP and the threshold for the exported level under this server's curve. In a roster CSV, `role_level` can supply an estimated minimum for a member without an existing XP record when both XP and level are blank. An XP or level record takes priority over a role estimate.

<!-- /coderabbit-ai-generated:v1 -->
- Enable `,levelling config adoptroles on` to pick up the highest mapped reward role on the first eligible activity of a member without an XP record. It does not send historical level-up notices. It is off by default; use `,levelling sync` to review or recover existing records in bulk.
- Use `,levelling config bonus global 1.5 60` for a one-hour server bonus, or `,levelling config bonus user @member 2 30` for a member. Role and channel targets work the same way. Omit minutes for a permanent bonus; replace the multiplier with `off` to delete it. Existing stacking modes still apply. Rules for a category also cover its channels and their threads.
- Existing level-up templates also accept `{level.previous}` and `{server.name}`. Use the existing level channel and template commands to configure notifications.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:9b4677713dafd58246c1a82cffe2f636eae1eb8b86110b531cc2ca9e85a4877a -->

Imported progress uses the server's existing XP curve, while organic XP keeps its PostgreSQL cooldowns and durable announcements.

<!-- /coderabbit-ai-generated:v1 -->

### Upgrade and rollback on Railway

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

1. Run `,db export` and retain the private backup. **Stop all old bot replicas before the first migration**: previous versions do not take the advisory lock. Set `DATABASE_URL` on the bot service; use one replica with a direct/session PostgreSQL connection. Transaction-pooling proxies cannot hold a session lease. Use `CONFIG_PATH` if seeding an empty database from a file.
2. Start the updated bot. In one transaction it snapshots the old JSON in `xx_pre_rows_backup` and imports XP and Booster state. Subsequent starts hydrate from normalized rows; they do not reseed or reimport the snapshot. Invalid XP aborts migration. Keep the database user able to create tables, functions, triggers and indexes in its dedicated schema. A second bot cannot start while the lease is held.
3. Use `,levelling doctor`, `,booster doctor` and a dry sweep before enabling scheduled kicks. `member_xp` stores committed awards, with SQL cooldown and an append-only XP ledger. Separate Booster tables store configuration, per-member status and kick audits. A file-only installation is intended for one process; use PostgreSQL on Railway.
4. **Rollback to the pre-migration point:** export the current data first, then stop every replica. From this repository run `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/rollback.sql` against the same database/schema, then deploy the old commit. This explicitly discards post-migration progress in that database. If that progress must be retained, restore into a separate database and reconcile the new export before switching. External Discord role changes and kicks are outside this rollback.

### CI and licensing

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:5fc940cac960c736ceb698faeed41f87988866b16b2625854ab04dde5e20a2ba -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:1e13f3a858de825059226abc7a75f6162e02131ce0ab63348ece90b700c22c3a -->

Before deploying, run `npm ci && npm test` with `TEST_DATABASE_URL` set to a disposable PostgreSQL database whose test user can create schemas. The same suite runs in GitHub Actions with PostgreSQL and FFmpeg. On GitHub, select **Node and PostgreSQL tests** as a required status check for the protected branch. In the target Discord server, run `,levelling doctor` after deployment and before enabling XP on a new server. Fonts: [Poppins OFL](assets/fonts/Poppins-OFL.txt); application code: [LICENSE](LICENSE).

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->


<!-- /coderabbit-ai-generated:v1 -->


<!-- /coderabbit-ai-generated:v1 -->
