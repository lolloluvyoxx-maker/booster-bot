const {
  PermissionFlagsBits: P,
  GatewayIntentBits,
  AttachmentBuilder,
} = require("discord.js");
const {
  listBoostMembers,
  freshBoostMember,
  guardedSweep,
} = require("./booster-sync");
module.exports = function registerBooster({
  G,
  client,
  getDb,
  isDraining,
  isBotOwner,
  DEFAULTS,
  save,
  durable,
  boostLogImage,
  def,
  typing,
  ok,
  say,
  err,
  usage,
  info,
  getRole,
  idOf,
  getChannel,
  checkChannel,
  sendCard,
  stateOf,
  roleLabel,
  chLabel,
}) {
  // ---- booster
  const isExempt = (member, cfg) =>
    cfg.exemptRoles.some((r) => member.roles.cache.has(r));
  const tpl = (template, member) =>
    String(template).replace(/\{(user|server|guild)\}/gi, (_, key) =>
      key.toLowerCase() === "user" ? `<@${member.id}>` : member.guild.name);
  const perksGuildOf = (c, cfg) =>
    cfg.perksGuildId
      ? (c?.guilds ?? client.guilds).cache.get(cfg.perksGuildId)
      : null;
  const roleUsedElsewhere = (sourceId, targetId, role) =>
    Object.entries(getDb().guilds).some(
      ([id, state]) =>
        id !== sourceId &&
        ((id === targetId && state.booster?.roleId === role) ||
          (state.booster?.perksGuildId === targetId &&
            state.booster?.perksRoleId === role)),
    );

  const sharedPerks = (source, target) =>
    Object.entries(getDb().guilds).some(
      ([id, g]) => id !== source && g.booster?.perksGuildId === target,
    );
  async function administersPerks(m, pg) {
    if (isBotOwner(m.author.id) || pg.ownerId === m.author.id) return true;
    try {
      return !!(await freshBoostMember(pg, m.author.id))?.permissions?.has(
        P.Administrator,
      );
    } catch {
      return false;
    }
  }
  function usableAccess(source, pg, id) {
    const role = pg?.roles?.cache.get(id);
    if (
      !role ||
      !role.permissions?.has ||
      !role.editable ||
      role.managed ||
      id === pg.id ||
      pg.id === source ||
      sharedPerks(source, pg.id)
    )
      return false;
    const target = getDb().guilds[pg.id];
    return (
      ![
        P.Administrator,
        P.ManageRoles,
        P.ManageGuild,
        P.BanMembers,
        P.KickMembers,
        P.ManageWebhooks,
        P.ManageChannels,
        P.ModerateMembers,
      ].some((p) => role.permissions?.has(p)) &&
      !Object.values(target?.levelRewards || {}).includes(id) &&
      !target?.immuneRoles?.includes(id) &&
      target?.booster?.roleId !== id
    );
  }
  const approvedAccess = (source, pg, cfg) =>
    cfg.accessBinding === pg?.id + ":" + cfg.perksRoleId &&
    usableAccess(source, pg, cfg.perksRoleId);
  const isDmTest = (value) => /^test!?$/i.test(value || "");
  const sendBoostDm = (member, cfg, boosting) => member.send({
    content: tpl(boosting ? cfg.boostMsg : cfg.unboostMsg, member),
    allowedMentions: { parse: [] },
  });
  async function testBoostDm(m, cfg, boosting, p) {
    try {
      await sendBoostDm(m.member, cfg, boosting);
    } catch (e) {
      console.error("[boost DM test]", e.code || e.name);
      return say(m, "Couldn't deliver the test DM. Check that your DMs are open and retry.");
    }
    const notes = [];
    if (!cfg.enabled) notes.push(`enable Booster with ${p}booster enable for live events`);
    if (boosting ? cfg.boostThanks === false : !cfg.dm)
      notes.push(`enable DMs with ${p}booster dm on for live events`);
    return say(m, `${boosting ? "Boost" : "Unboost"} test DM sent to you${notes.length ? " • " + notes.join(" • ") : ""}`);
  }
  async function notifyBoost(member, cfg, boosting, left) {
    const runtime = (G(member.guild.id).boosterState ??= {});
    const events = (runtime.notifications ??= {});
    const transition = boosting
      ? String(
          member.premiumSinceTimestamp ||
            Number(member.premiumSince) ||
            "active",
        )
      : "stopped";
    if (events[member.id] === transition) return;
    events[member.id] = transition;
    save();
    await durable(); // at-most-once notification across reconnects

    const dm = !left && (boosting ? cfg.boostThanks !== false : cfg.dm);
    if (!dm) return {};
    try {
      await sendBoostDm(member, cfg, boosting);
      return {};
    } catch(e) {
      console.error("[boost DM]", e.code || e.name);
      return { dmFailed: true };
    }
  }
  async function applyBoost(
    member,
    boosting,
    { notify = true, left = false } = {},
  ) {
    const cfg = G(member.guild.id).booster;
    if (!cfg.enabled) return;
    const sent = notify ? notifyBoost(member, cfg, boosting, left).catch((e) => {
      console.error("[boost notification]", e.code || e.name);
    }) : null;
    const st = G(member.guild.id).boosterState;
    if (boosting && st?.pending?.[member.id] != null) {
      delete st.pending[member.id];
      save();
    }
    const exempt =
      isExempt(member, cfg) || cfg.exemptUsers?.includes(member.id);
    const changeRole = async (target, role, guildId) => {
      try {
        if (boosting && !target.roles.cache.has(role))
          await target.roles.add(role);
        else if (
          !boosting &&
          !exempt &&
          !cfg.perksExemptRoles?.some((id) => target.roles.cache.has(id)) &&
          target.roles.cache.has(role)
        ) {
          if (roleUsedElsewhere(member.guild.id, guildId, role)) return false;
          await target.roles.remove(role);
        }
        return true;
      } catch (e) {
        console.error("[boost role]", e.code || e.name);
        return false;
      }
    };
    const localOk =
      !cfg.roleId ||
      left ||
      (await changeRole(member, cfg.roleId, member.guild.id));
    const pg = perksGuildOf(member.client, cfg);
    let detail = boosting ? "boosting" : "stopped boosting";
    const perksRole = cfg.perksRoleId,
      perksId = cfg.perksGuildId;
    if (perksRole) {
      if (!boosting && exempt) detail += ", perks access kept (exempt)";
      else if (!approvedAccess(member.guild.id, pg, cfg))
        detail += ", perks configuration needs authorization (booster access)";
      else {
        try {
          const pm = await freshBoostMember(pg, member.id);
          if (
            cfg !== G(member.guild.id).booster ||
            !cfg.enabled ||
            cfg.perksGuildId !== perksId ||
            cfg.perksRoleId !== perksRole ||
            !approvedAccess(member.guild.id, pg, cfg)
          )
            return;
          detail += !pm
            ? ", not in the perks server"
            : !boosting && cfg.perksExemptRoles?.some(id => pm.roles.cache.has(id))
              ? ", perks access kept (exempt)"
              : (await changeRole(pm, perksRole, perksId))
              ? boosting
                ? ", perks access granted"
                : ", perks access removed"
              : ", couldn't update perks access";
        } catch (e) {
          if (e.code === 10007) detail += ", not in the perks server";
          else {
            detail += ", couldn't check perks membership";
            console.error("[boost perks]", e.code || e.name);
          }
        }
      }
    }
    if (!localOk) detail += " · couldn't update booster role";
    if (!notify) return;
    const notification = await sent;
    if (!notification) return;
    const { dmFailed } = notification;
    if (dmFailed) detail += " · couldn't deliver DM";
    const log = cfg.logChannel && member.guild.channels.cache.get(cfg.logChannel);
    if (log) {
      try {
        const png = await boostLogImage(member, boosting, detail, pg?.name);
        await log.send({
          files: [
            new AttachmentBuilder(png, {
              name: "booster.png",
              description: detail,
            }),
          ],
          allowedMentions: { parse: [] },
        });
      } catch {
        await log
          .send({
            content: `<@${member.id}> — ${detail}`.slice(0, 2000),
            allowedMentions: { parse: [] },
          })
          .catch((e) => console.error("[boost log]", e.code || e.name));
      }
    }

  }

  const boostUpdates = new Map(),
    boostRevision = new Map();
  async function withBoostMember(guildId, memberId, action) {
    const key = `${guildId}:${memberId}`;
    const current = (
      boostUpdates.get(key)?.catch(() => {}) || Promise.resolve()
    ).then(action);
    boostUpdates.set(key, current);
    try {
      await current;
    } finally {
      if (boostUpdates.get(key) === current) boostUpdates.delete(key);
    }
  }
  const queueBoost = (member, boosting, options) => {
    if (options?.notify !== false)
      boostRevision.set(
        member.guild.id,
        (boostRevision.get(member.guild.id) || 0) + 1,
      );
    return withBoostMember(member.guild.id, member.id, () =>
      applyBoost(member, boosting, options),
    ).catch((e) => console.error("[boost]", e.code || e.name));
  };

  const boosterJobs = new Set();
  const BOOSTER_INTERVAL_MS = 15 * 60_000;
  async function reconcileBoosters(guild, cfg, mode) {
    if (boosterJobs.has(guild.id))
      return {
        busy: true,
        role: 0,
        perks: 0,
        removed: 0,
        kicked: 0,
        failures: 0,
      };
    boosterJobs.add(guild.id);
    const r = { role: 0, perks: 0, removed: 0, kicked: 0, failures: 0 };
    const snapshot = JSON.stringify(cfg);
    const unchanged = () =>
      G(guild.id).booster === cfg && JSON.stringify(cfg) === snapshot;
    try {
      if (guild.available === false) return null;
      const revision = boostRevision.get(guild.id);
      const signal = AbortSignal.timeout(180_000);
      const main = await listBoostMembers(guild, signal);
      const pg = perksGuildOf(guild.client, cfg);
      const sources = [];
      if (cfg.roleId)
        sources.push({
          target: guild,
          role: cfg.roleId,
          members: main,
          count: "role",
        });
      if (
        cfg.perksRoleId &&
        (pg?.id !== guild.id || cfg.perksRoleId !== cfg.roleId)
      ) {
        if (!pg || pg.available === false)
          r.perksUnavailable = "perks server is unavailable; check that the bot is in the configured server";
        else if (!approvedAccess(guild.id, pg, cfg))
          r.perksUnavailable = "perks access role is not authorized or usable; run booster doctor and check the role";
        else {
          try {
            sources.push({
              target: pg,
              role: cfg.perksRoleId,
              members:
                pg.id === guild.id ? main : await listBoostMembers(pg, signal),
              count: "perks",
            });
          } catch (e) {
            const code = Number(e.code);
            const reason = [50001, 50013].includes(code)
              ? `Discord error ${code}: check access and permissions`
              : signal.aborted || ["AbortError", "TimeoutError"].includes(e.name)
                ? "the scan timed out"
                : e.message === "incomplete member roster"
                  ? "the member roster was incomplete"
                  : e.message === "invalid member page" || e.message === "invalid or repeated member"
                    ? "Discord returned invalid member data"
                    : "Discord member scan failed";
            r.perksUnavailable = `perks member scan failed: ${reason}`;
            console.error("[booster perks scan]", reason);
          }
        }
      }
      const wantsKicks =
        ["preview", "sweep"].includes(mode) ||
        (mode === "auto" && cfg.autoKick);
      if (wantsKicks) {
        const members = sources.find((s) => s.count === "perks")?.members;
        const safe = () =>
          !signal.aborted &&
          !isDraining() &&
          boostRevision.get(guild.id) === revision &&
          unchanged() &&
          approvedAccess(guild.id, pg, cfg) &&
          pg.id !== guild.id &&
          pg.available !== false &&
          guild.available !== false &&
          cfg.perksRoleId !== pg.id &&
          pg.roles.cache.get(cfg.perksRoleId)?.editable &&
          pg.members.me?.permissions.has(P.KickMembers) &&
          !Object.entries(getDb().guilds).some(
            ([id, s]) => id !== guild.id && s.booster?.perksGuildId === pg.id,
          );
        if (!members) return { ...r, kicksUnavailable: !r.perksUnavailable };
        if (!safe()) return { ...r, kicksUnavailable: true };
        if (
          ![
            [cfg.graceHours ?? 24, 1, 720],
            [cfg.maxKicks ?? 5, 1, 20],
            [cfg.maxPercent ?? 10, 1, 25],
          ].every(
            ([n, min, max]) => Number.isInteger(n) && n >= min && n <= max,
          )
        )
          return { ...r, kicksUnavailable: true };
        const log = guild.channels.cache.get(
          cfg.logChannel || G(guild.id).modlog,
        );
        if (
          mode !== "preview" &&
          (!log ||
            !log.isSendable?.() ||
            !log.permissionsFor?.(guild.members.me)?.has(P.SendMessages))
        )
          return { ...r, noAudit: true };
        // Refresh role definitions before deriving Administrator from member role IDs.
        const [targetRoles, sourceRoles] = await Promise.all([
          pg.roles.fetch(),
          guild.roles.fetch(),
        ]);
        const state = G(guild.id).boosterState ?? {};
        const inspect = async (id) => {
          if (!safe() || signal.aborted)
            throw new Error("scan expired or configuration changed");
          const original = members.get(id);
          if (
            original.user.bot ||
            id === guild.ownerId ||
            id === pg.ownerId ||
            isBotOwner(id)
          )
            return null;
          const fresh = await freshBoostMember(guild, id);
          const dest = await freshBoostMember(pg, id);
          if (!dest) return null;
          if (Boolean(fresh) !== main.has(id))
            throw new Error("membership changed");
          if (
            dest.user?.id !== id ||
            (fresh && fresh.user?.id !== id) ||
            dest.partial ||
            !dest.permissions ||
            !pg.ownerId ||
            !guild.ownerId ||
            (fresh && (fresh.partial || !("premiumSince" in fresh))) ||
            original.roles.some((r) => !targetRoles.has(r)) ||
            dest._roles?.some((r) => !targetRoles.has(r))
          )
            throw new Error("uncertain member or role data");
          if (
            fresh &&
            (!fresh.permissions ||
              fresh._roles?.some((r) => !sourceRoles.has(r)))
          )
            throw new Error("uncertain source roles");
          if (fresh?.premiumSince)
            return !dest.roles.cache.has(cfg.perksRoleId)
              ? {
                  grant: async () => {
                    await dest.roles.add(cfg.perksRoleId);
                    r.perks++;
                  },
                }
              : null;
          if (
            fresh?.permissions.has(P.Administrator) ||
            dest.user.bot ||
            cfg.exemptUsers?.includes(id) ||
            cfg.perksExemptRoles?.some((r) => dest.roles.cache.has(r)) ||
            dest.permissions.has(P.Administrator) ||
            (fresh && isExempt(fresh, cfg))
          )
            return null;
          if (main.get(id)?.premium_since || !dest.kickable) return null;
          return {
            candidate: true,
            kick: () =>
              dest.kick(
                "Booster sweep: verified no active boost after grace period",
              ),
          };
        };
        const ids = [...members.keys()].filter((id) => {
          const row = members.get(id),
            primary = main.get(id);
          // Full pages already verified. Known bots, boosters with access and explicit exemptions cannot be candidates.
          return (
            !row.user.bot &&
            !(primary?.premium_since && row.roles.includes(cfg.perksRoleId)) &&
            !cfg.exemptUsers?.includes(id) &&
            !cfg.perksExemptRoles?.some((r) => row.roles.includes(r)) &&
            !primary?.roles.some((r) => cfg.exemptRoles.includes(r))
          );
        });
        const report = await guardedSweep({
          ids,
          inspect,
          valid: safe,
          state,
          persist: async () => {
            G(guild.id).boosterState = state;
            save();
            await durable();
          },
          alert: async (text) => {
            const ch = guild.channels.cache.get(
              cfg.logChannel || G(guild.id).modlog,
            );
            if (ch)
              await ch.send({ content: text, allowedMentions: { parse: [] } });
            else console.warn("[booster breaker]", guild.id, text);
          },
          onKick: async (id) => {
            try {
              await log.send({
                content: `<@${id}> was kicked from **${pg.name}** after the boost grace period expired.`,
                allowedMentions: { parse: [] },
              });
            } catch (e) {
              console.error("[booster kick log]", e.code || e.name);
            }
          },
          notify: cfg.dm
            ? async (id, until) => {
                try {
                  await client.users.send(id, {
                    content: `Your access to ${pg.name} is pending removal because no boost was confirmed in ${guild.name}. Boosting again before <t:${Math.ceil(until / 1000)}:f> cancels removal.`,
                    allowedMentions: { parse: [] },
                  });
                } catch (e) {
                  if (e.code !== 50007) throw e;
                }
              }
            : undefined,
          maxCount: cfg.maxKicks ?? 5,
          maxPercent: cfg.maxPercent ?? 10,
          dry: mode === "preview",
          graceMs: (cfg.graceHours ?? 24) * 3600000,
          population: members.size,
          source: guild.id,
          target: pg.id,
        });
        Object.assign(r, report);
        if (mode !== "preview") {
          state.lastSweep = Date.now();
          save();
        }
        if (mode !== "auto" || report.blocked) return r;
      }
      for (const { target, role, members, count } of sources) {
        if (!target.roles.cache.get(role)?.editable || target.id === role) {
          r.rolesUnavailable = true;
          continue;
        }
        if (wantsKicks && count === "perks") continue;
        for (const [id, row] of members) {
          if (!unchanged()) return { ...r, changed: true };
          if (row.user.bot) continue;
          const primary = main.get(id);
          const eligible = Boolean(primary?.premium_since);
          const exempt = primary?.roles.some((id) =>
            cfg.exemptRoles.includes(id),
          );
          const holds = row.roles.includes(role);
          const grant = eligible && !holds;
          const revoke =
            mode !== "sync" &&
            !eligible &&
            !exempt &&
            !cfg.exemptUsers?.includes(id) &&
            !cfg.perksExemptRoles?.some((r) => row.roles.includes(r)) &&
            holds;
          if (!grant && !revoke) continue;
          if (revoke && roleUsedElsewhere(guild.id, target.id, role)) {
            r.sharedRole = true;
            continue;
          }
          await withBoostMember(guild.id, id, async () => {
            try {
              const fresh = await freshBoostMember(guild, id);
              const dest =
                target.id === guild.id
                  ? fresh
                  : await freshBoostMember(target, id);
              if (!dest || !unchanged()) return;
              const boosting = Boolean(fresh?.premiumSince);
              if (grant && boosting && !dest.roles.cache.has(role)) {
                await dest.roles.add(role);
                r[count]++;
              }
              if (
                revoke &&
                !boosting &&
                !(fresh && isExempt(fresh, cfg)) &&
                dest.roles.cache.has(role) &&
                !roleUsedElsewhere(guild.id, target.id, role)
              ) {
                await dest.roles.remove(role);
                r.removed++;
              }
            } catch (e) {
              r.failures++;
              if (r.failures === 1)
                console.error("[booster reconciliation]", e.code || e.name);
            }
          });
        }
      }
      (G(guild.id).boosterState ??= {}).lastReconcile = Date.now();
      save();
      return unchanged() ? r : { ...r, changed: true };
    } catch (e) {
      console.error("[booster member scan]", e.code || e.message);
      return null;
    } finally {
      boosterJobs.delete(guild.id);
    }
  }

  const syncBoosters = (guild, cfg) => reconcileBoosters(guild, cfg, "sync");

  let autoBoostersRunning = false;
  async function runAutoBoosters() {
    if (isDraining() || autoBoostersRunning) return;
    autoBoostersRunning = true;
    try {
      for (const [gid, state] of Object.entries(getDb().guilds)) {
        if (isDraining()) break;
        const cfg = state.booster;
        if (
          !cfg?.enabled ||
          cfg.autoSweep === false ||
          !(cfg.roleId || cfg.perksRoleId)
        )
          continue;
        const guild = client.guilds.cache.get(gid);
        if (!guild || guild.available === false) continue;
        const r = await reconcileBoosters(guild, G(gid).booster, "auto");
        const issues = r && boosterIssues(r);
        if (issues) console.error("[booster autosweep]", gid, issues.trim());
      }
    } finally {
      autoBoostersRunning = false;
    }
  }
  const boosterIssues = (res) =>
    [
      res.noAudit
        ? "configure a writable booster log or admin log before confirming kicks"
        : "",
      res.busy ? "a Booster sync or sweep is already running" : "",
      res.changed
        ? "Booster settings changed during the scan; run it again"
        : "",
      res.rolesUnavailable
        ? "one or more configured roles are missing or above the bot"
        : "",
      res.sharedRole
        ? "a role is shared by multiple Booster setups; skipped removal"
        : "",
      res.kicksUnavailable
        ? "kicks require a separate, unshared perks server, an access role and Kick Members permission"
        : "",
      res.kickBlocked
        ? `${res.kickBlocked} members could not be kicked; check role hierarchy`
        : "",
      res.perksUnavailable || "",
      res.failures
        ? `${res.failures} member updates failed; check role order and permissions`
        : "",
    ]
      .filter(Boolean)
      .map((line) => `\n⚠ ${line}`)
      .join("");
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  def("booster", P.Administrator, async (m, a, p) => {
    const cfg = G(m.guild.id).booster;
    if ((a[0] || "").toLowerCase() === "status" && a[1]) a = a.slice(1);
    const sub0 = (a[0] || "status").toLowerCase();
    const sub = { on: "enable", off: "disable" }[sub0] || sub0;
    const U =
      "booster [status|enable|disable|role|dm|unboost|boostmsg|unboostmsg|perks|access|log|exempt|sync|sweep|autosweep]";
    const off = (x) =>
      ["off", "none", "remove", "reset"].includes((x || "").toLowerCase());

    if (sub === "enable") {
      cfg.enabled = true;
      save();
      typing(m);
      if (!cfg.roleId && !cfg.perksGuildId)
        return ok(
          m,
          `booster automation **enabled**. set a role (${p}booster role) and/or cross-server perks (${p}booster perks <id>), then ${p}booster sync / ${p}booster sweep.`,
        );
      const r = await syncBoosters(m.guild, cfg);
      if (!r)
        return ok(
          m,
          `booster automation **enabled**, but i couldn't load the member list — run ${p}booster sync again in a moment`,
        );
      return ok(
        m,
        `booster automation **enabled**${r.role ? ` • gave the role to **${plural(r.role, "booster")}**` : ""}${r.perks ? ` • perks for **${plural(r.perks, "member")}**` : ""}${boosterIssues(r)}`,
      );
    }
    if (sub === "doctor") {
      const pg = perksGuildOf(m.client, cfg),
        state = G(m.guild.id).boosterState || {};
      const perms = (g) => g?.members.me?.permissions;
      const date = (n) => (n ? new Date(n).toISOString() : "never");
      return say(
        m,
        [
          "Booster doctor",
          "Guild Members intent requested: " +
            client.options.intents.has(GatewayIntentBits.GuildMembers),
          "Main: " +
            m.guild.id +
            " · Manage Roles: " +
            !!perms(m.guild)?.has(P.ManageRoles) +
            " · booster role: " +
            (!cfg.roleId
              ? "unset"
              : m.guild.roles.cache.get(cfg.roleId)?.editable
                ? "editable"
                : "missing/unmanageable"),
          "Perks: " +
            (pg?.id || "unavailable") +
            " · Manage Roles: " +
            !!perms(pg)?.has(P.ManageRoles) +
            " · Kick Members: " +
            !!perms(pg)?.has(P.KickMembers),
          "Dedicated access role authorized: " +
            approvedAccess(m.guild.id, pg, cfg),
          ...(pg && cfg.perksRoleId && !approvedAccess(m.guild.id, pg, cfg)
            ? [`Review the role and run ${p}booster access ${cfg.perksRoleId} from the main server.`] : []),
          "Last reconciliation: " + date(state.lastReconcile),
          "Last sweep: " + date(state.lastSweep),
        ].join("\n"),
      );
    }
    if (sub === "limits") {
      const [n, x] = a.slice(1).map(Number);
      if (
        a.length !== 3 ||
        !Number.isInteger(n) ||
        n < 1 ||
        n > 20 ||
        !Number.isInteger(x) ||
        x < 1 ||
        x > 25
      )
        return usage(m, p, "booster limits <1–20 kicks> <1–25 percent>");
      cfg.maxKicks = n;
      cfg.maxPercent = x;
      save();
      return ok(m, "Sweep limits: " + n + " members or " + x + "%");
    }
    if (sub === "grace") {
      const hours = Number(a[1]);
      if (
        a.length !== 2 ||
        !Number.isInteger(hours) ||
        hours < 1 ||
        hours > 720
      )
        return usage(m, p, "booster grace <1–720 hours>");
      cfg.graceHours = hours;
      save();
      return ok(m, "Kick grace: " + hours + " hours");
    }
    if (sub === "protect") {
      const [, action, kind, input] = a,
        id = idOf(input);
      const target = perksGuildOf(m.client, cfg);
      if (
        !["add", "remove"].includes(action) ||
        !["user", "role"].includes(kind) ||
        !id ||
        (kind === "role" && !target?.roles.cache.has(id))
      )
        return usage(m, p, "booster protect <add|remove> <user|role> <ID>");
      const key = kind === "role" ? "perksExemptRoles" : "exemptUsers";
      cfg[key] =
        action === "add"
          ? [...new Set([...(cfg[key] || []), id])]
          : (cfg[key] || []).filter((v) => v !== id);
      save();
      return ok(m, "Updated perks exemptions");
    }
    if (sub === "autosweep") {
      const setting = (a[1] || "").toLowerCase();
      if (!setting)
        return say(
          m,
          cfg.autoKick && cfg.autoSweep
            ? "Automatic kicks are on. They run every 15 minutes while Booster is enabled."
            : "Automatic kicks are off. Use booster autosweep on to enable them.",
        );
      if (!["on", "off"].includes(setting))
        return usage(m, p, "booster autosweep <on|off>");
      if (setting === "on") {
        const perks = perksGuildOf(m.client, cfg);
        if (!approvedAccess(m.guild.id, perks, cfg))
          return err(
            m,
            "configure a separate perks server and an assignable access role first",
          );
        if (!perks.members.me?.permissions.has(P.KickMembers))
          return err(m, "give the bot Kick Members in the perks server first");
      }
      cfg.autoSweep = cfg.autoKick = setting === "on";
      save();
      return ok(
        m,
        cfg.autoKick
          ? "automatic perks kicks enabled (every 15 minutes while Booster is enabled)"
          : "automatic sweep disabled",
      );
    }
    if (sub === "disable") {
      cfg.enabled = false;
      save();
      return ok(m, "booster perks **disabled**");
    }
    if (sub === "role") {
      if (off(a[1])) {
        cfg.roleId = null;
        cfg.enabled = cfg.enabled && !!cfg.perksGuildId;
        save();
        return ok(
          m,
          cfg.enabled
            ? "booster role removed (cross-server perks still active)"
            : "booster role removed, automation **disabled**",
        );
      }
      const role = getRole(m, a.slice(1).join(" "));
      if (!role) return usage(m, p, "booster role <@role>");
      if (!role.editable || role.id === m.guild.id)
        return err(
          m,
          "i can't manage that role. Check the role order and Manage Roles permission.",
        );
      cfg.roleId = role.id;
      save();
      if (cfg.enabled) typing(m);
      const r = cfg.enabled ? await syncBoosters(m.guild, cfg) : {};
      if (!r)
        return ok(
          m,
          `booster role set to **${role.name}**; couldn't load members. Retry with ${p}booster sync.`,
        );
      return ok(
        m,
        `booster role set to **${role.name}**${r.role ? ` • gave it to **${plural(r.role, "booster")}**` : ""}${boosterIssues(r)}`,
      );
    }
    if (sub === "dm") {
      const v = (a[1] || "").toLowerCase();
      if (isDmTest(v)) {
        if (a.length !== 2) return usage(m, p, "booster dm test");
        return testBoostDm(m, cfg, true, p);
      }
      cfg.dm = v === "on" ? true : v === "off" ? false : cfg.boostThanks === false;
      cfg.boostThanks = cfg.dm;
      save();
      return ok(m, `boost DMs **${cfg.dm ? "on" : "off"}**`);
    }
    if (sub === "unboost") {
      if (a.length !== 3 || a[1].toLowerCase() !== "dm" || !isDmTest(a[2]))
        return usage(m, p, "booster unboost dm test");
      return testBoostDm(m, cfg, false, p);
    }
    if (sub === "boostmsg" || sub === "unboostmsg") {
      const key = sub === "boostmsg" ? "boostMsg" : "unboostMsg";
      if (!a[1])
        return info(m, `current: ${cfg[key]}\nvariables: {user} = member, {server} or {guild} = main server${key === "unboostMsg" && !cfg.dm ? `\nDMs are off. Enable them with ${p}booster dm on.` : ""}`);
      cfg[key] =
        off(a[1]) && a.length === 2
          ? DEFAULTS().booster[key]
          : a.slice(1).join(" ").slice(0, 500);
      save();
      return ok(
        m,
        `${sub === "boostmsg" ? "boost" : "unboost"} message set: ${cfg[key]}`,
      );
    }
    if (sub === "perks") {
      if (!a[1]) {
        const pg = perksGuildOf(m.client, cfg);
        return info(m, cfg.perksGuildId
          ? `perks server: ${pg?.name || "unavailable"} (${cfg.perksGuildId}) • access role: ${cfg.perksRoleId || "not set"}${approvedAccess(m.guild.id, pg, cfg) ? "" : ` • run ${p}booster doctor to check the binding`}`
          : `no perks server set. Use ${p}booster perks <server ID>.`);
      }
      if (off(a[1])) {
        cfg.perksGuildId = null;
        cfg.perksRoleId = null;
        cfg.autoKick = false;
        save();
        return ok(m, "perks server removed");
      }
      const pg = m.client.guilds.cache.get(idOf(a[1]));
      if (!pg)
        return err(
          m,
          "i'm not in that server — invite me there first, then use its id",
        );
      if (pg.id === m.guild.id) return err(m, "choose a separate perks server");
      if (sharedPerks(m.guild.id, pg.id) || !(await administersPerks(m, pg)))
        return err(m, "choose an unshared perks server you also administer");
      if (cfg.perksGuildId !== pg.id) {
        cfg.perksGuildId = pg.id;
        cfg.perksRoleId = null;
        cfg.autoKick = false;
        save();
      }
      return ok(
        m,
        `perks server set to **${pg.name}** — now pick the role with ${p}booster access <role>`,
      );
    }
    if (sub === "access") {
      const pg = perksGuildOf(m.client, cfg);
      if (!pg)
        return err(
          m,
          `set the perks server first: ${p}booster perks <server id>`,
        );
      if (off(a[1])) {
        cfg.perksRoleId = null;
        save();
        return ok(m, "perks access role removed");
      }
      const q = a.slice(1).join(" ").replace(/^@/, "").trim().toLowerCase();
      const role =
        pg.roles.cache.get(idOf(a[1])) ||
        pg.roles.cache.find((r) => r.name.toLowerCase() === q);
      if (!role)
        return err(
          m,
          `couldn't find that role in **${pg.name}** (use its id or exact name)`,
        );
      if (
        !(await administersPerks(m, pg)) ||
        !usableAccess(m.guild.id, pg, role.id)
      )
        return err(
          m,
          "choose a dedicated, editable access role without admin permissions in a server you administer",
        );
      cfg.accessBinding = pg.id + ":" + role.id;
      delete (G(m.guild.id).boosterState ??= {}).pending;
      cfg.perksRoleId = role.id;
      save();
      await durable();
      const result = cfg.enabled ? await syncBoosters(m.guild, cfg) : null;
      const status = !cfg.enabled
        ? ""
        : result
          ? ` · ${plural(result.perks, "access role")} granted${boosterIssues(result)}`
          : ` — member sync failed; retry with ${p}booster sync`;
      return ok(
        m,
        `perks access role set to **${role.name}** in **${pg.name}**${status}`,
      );
    }
    if (sub === "log") {
      if (off(a[1])) {
        cfg.logChannel = null;
        save();
        return ok(m, "booster log removed");
      }
      const ch = getChannel(m, a[1]);
      if (!ch) return usage(m, p, "booster log <#channel|off>");
      const bad = checkChannel(m, ch);
      if (bad) return err(m, bad);
      cfg.logChannel = ch.id;
      save();
      return ok(m, `boosts will be logged in ${ch}`);
    }
    if (sub === "exempt") {
      const action = (a[1] || "").toLowerCase();
      if (!action || action === "list") {
        const list = (ids) => ids?.map(id => `<@&${id}>`).join(", ") || "none";
        return info(m, `Exempt roles • main: ${list(cfg.exemptRoles)}\nperks: ${list(cfg.perksExemptRoles)}\n${p}booster exempt [add|remove] <role ID, mention or main role name>`);
      }
      const act = action === "remove" ? "remove" : "add";
      const input = a.slice(["add", "remove"].includes(action) ? 2 : 1).join(" ");
      if (!input) return usage(m, p, "booster exempt [add|remove] <role ID or mention>");
      const id = idOf(input), pg = perksGuildOf(m.client, cfg);
      let role = getRole(m, input);
      let key = "exemptRoles";
      if (!role && id) {
        role = pg?.roles.cache.get(id);
        if (role || cfg.perksExemptRoles?.includes(id)) key = "perksExemptRoles";
        if (!role && act === "add") {
          try {
            const fetchRole = (guild) => guild.roles.fetch?.(id, { force: true }).catch(e => {
              if (Number(e.code) === 10011) return null;
              throw e;
            });
            role = await fetchRole(m.guild);
            if (role) key = "exemptRoles";
            else if (pg) {
              role = await fetchRole(pg);
              if (role) key = "perksExemptRoles";
            }
          } catch {
            return err(m, "couldn't verify that role ID; retry");
          }
        }
      }
      if (!role && (act !== "remove" || !id || !cfg[key]?.includes(id)))
        return err(m, "role not found in the main or configured perks server; check the role ID");
      const roleId = role?.id ?? id;
      cfg[key] = act === "add" ? [...new Set([...(cfg[key] || []), roleId])] : (cfg[key] || []).filter(x => x !== roleId);
      save();
      return ok(m, `**${role?.name || roleId}** ${act === "add" ? "is now exempt from" : "is no longer exempt from"} perk removal (${key === "exemptRoles" ? "main" : "perks"} role)`);
    }
    if (sub === "sync") {
      if (!cfg.roleId && !cfg.perksRoleId)
        return err(
          m,
          `nothing to sync — set a role (${p}booster role) or perks (${p}booster perks <id>) first`,
        );
      typing(m);
      const r = await syncBoosters(m.guild, cfg);
      if (!r)
        return err(
          m,
          "couldn't load the member list (the server is big or discord is slow) — try again in a moment",
        );
      if (r.busy || r.perksUnavailable || r.rolesUnavailable || r.sharedRole || r.changed || r.failures)
        return err(m, `sync incomplete • main roles granted: ${r.role} • perks roles granted: ${r.perks}${boosterIssues(r)}`);
      return ok(
        m,
        `synced • role given to **${plural(r.role, "booster")}**${cfg.perksRoleId ? ` • perks given to **${plural(r.perks, "member")}**` : ""}${boosterIssues(r)}`,
      );
    }
    if (sub === "sweep") {
      typing(m);
      if (a.length > 2 || (a[1] && a[1] !== "confirm"))
        return usage(m, p, "booster sweep [confirm]");
      const r = await reconcileBoosters(
        m.guild,
        cfg,
        a[1] ? "sweep" : "preview",
      );
      if (!r)
        return err(
          m,
          "couldn't load the member list (the server is big or discord is slow) — try again in a moment",
        );
      if (r.candidates) {
        const summary = `${a[1] ? "Sweep" : "Dry run"}: ${r.candidates.length} confirmed non-boosters; ${r.pending} in grace; ${r.kicked} kicked.${r.blocked ? " Circuit breaker: no kicks." : ""}`;
        if (r.candidates.length)
          return m.reply({
            content: summary,
            files: [
              new AttachmentBuilder(
                Buffer.from(
                  r.candidates
                    .map((id) => id + " — no active source boost")
                    .join("\n"),
                ),
                { name: "sweep.txt" },
              ),
            ],
            allowedMentions: { parse: [] },
          });
        return say(m, summary);
      }
      return say(m,`sweep unavailable; no kicks were issued${boosterIssues(r)}`);
    }
    if (sub !== "status") return usage(m, p, U);

    const pg = perksGuildOf(m.client, cfg);
    const configured = !!(cfg.roleId || cfg.perksGuildId || cfg.logChannel);
    return sendCard(m, {
      eyebrow: "Booster settings",
      ...stateOf(cfg.enabled, configured),
      footL: p + "booster",
      footR: `${m.guild.premiumSubscriptionCount ?? 0} boosting`,
      fields: [
        [
          "Automatic sweep",
          cfg.autoSweep
            ? cfg.autoKick
              ? "kicks every 15 minutes"
              : "roles only · kicks off"
            : "off",
        ],
        [
          "Booster role (here)",
          cfg.roleId ? roleLabel(m, cfg.roleId) : "not set",
        ],
        ["Boost thank-you DM", cfg.boostThanks === false ? "off" : "on"],
        [
          "Perks server",
          cfg.perksGuildId ? (pg?.name ?? "unknown server") : "not set",
        ],
        [
          "Perks access role",
          cfg.perksRoleId
            ? "@" +
              (pg?.roles.cache.get(cfg.perksRoleId)?.name ?? "unknown role")
            : "not set",
        ],
        [
          "Booster log",
          cfg.logChannel ? chLabel(m, cfg.logChannel) : "not set",
        ],
        [
          "Exempt roles (main server)",
          cfg.exemptRoles.length
            ? cfg.exemptRoles.map((r) => roleLabel(m, r)).join(", ")
            : "none",
        ],
      ],
    });
  });

  def("unboost", P.Administrator, async (m, a, p) => {
    if (a.length !== 2 || a[0].toLowerCase() !== "dm" || !isDmTest(a[1]))
      return usage(m, p, "unboost dm test");
    return testBoostDm(m, G(m.guild.id).booster, false, p);
  });

  return {
    approvedAccess,
    isExempt,
    withBoostMember,
    queueBoost,
    boosterJobs,
    boostUpdates,
    BOOSTER_INTERVAL_MS,
    runAutoBoosters,
  };
};
