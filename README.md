<!-- coderabbit-ai-generated:v1 -->

# XX Bot

## Music

Use `,help Music` to open the three Music pages. Join a regular Discord voice channel, then use `,play` with an audio attachment on the same message. You can also paste a direct HTTPS link to an approved audio file. The Music commands follow the server's configured prefix.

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

Set `BOT_OWNER_ID` to your Discord user ID if you want to override the Discord application owner (or team owner). The commands are unlisted and work in DM with the comma prefix. `,db export` sends all bot data across all guilds, including AFK entries and extra persisted fields. It compresses large exports and sends numbered parts if needed. `,db read` sends a private summary, an XP spreadsheet with member IDs, totals and calculated levels, and a JSON copy of all fields. It reads the live database or a backup attached in DM without changing any data; the calculated levels use this bot's XP formula. Import the ID columns as text to prevent spreadsheet applications from rounding Discord IDs. It accepts JSON, gzip and up to 10 numbered parts attached together (128 MiB after decompression). Keep any larger backup parts together and reassemble them in numeric order for offline inspection.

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
3. Run `,levelling sync` to apply the sync. It requires **Manage Server**, and the bot needs the **Server Members Intent** enabled. Both `levelling` and `leveling` follow the server's configured prefix.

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

To use a second server for perks, invite the bot there, then run `,booster perks <server ID>` and `,booster access <role ID>` from the main server. Use a role dedicated to this Booster setup. The bot needs **Manage Roles** and a higher role than each role it manages, in both servers. Enable **Server Members Intent**. Boosters must join the perks server before the bot can grant its role.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:484bba6669c87b4a7523e985a9dee0a35dba9ec8ff7072fd0633fc95f23fc147 -->

Manual `,booster sync` grants missing roles. With a separate perks server and a manageable access role configured, `,booster sweep` restores missing access for active boosters and kicks ineligible members from the perks server, even if they never held the access role. Bots, the bot owner, the perks server owner, perks server administrators, and members with a configured exempt role in the main server are protected. The bot needs **Kick Members** in the perks server and a role above the members it can kick. The sweep does not kick if a member scan fails, and it checks each candidate again before kicking. A perks server shared by multiple Booster configurations is not eligible for kicks.

Existing installations continue periodic role reconciliation until explicitly opting in to kicks with `,booster autosweep on`. Once enabled, automatic kicks run at startup and every 15 minutes while Booster is enabled. Use `,booster autosweep off` to stop the periodic job.

<!-- /coderabbit-ai-generated:v1 -->

Run `,levelling status [@member]` to see whether chat XP is enabled, the current XP, and how long remains before the next eligible message. Run `,levelling on` to enable XP after an import if it is off. Ordinary messages grant 15–25 XP once per member per cooldown: 60 seconds by default, adjustable with `,levelling cooldown <5–300>`. Enable **Message Content Intent** for message processing. The bot needs **Manage Roles** and a higher role than the reward to give a level reward.

<!-- /coderabbit-ai-generated:v1 -->


<!-- /coderabbit-ai-generated:v1 -->


<!-- /coderabbit-ai-generated:v1 -->
