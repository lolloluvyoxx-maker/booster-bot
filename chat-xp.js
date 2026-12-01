const {progression}=require("./level-progression");
module.exports =
  ({
    withXpGuild,
    withRewardMember,
    xpWait,
    xpTotal,
    assess,
    assessActivity,
    policy,
    getPostgres,
    queueDb,
    xpCooldown,
    save,
    getDb,
    fileEntry,
    flushFile,
    applyRewards,
    levelAnnouncement,
    deliverLevelAnnouncements,
  }) =>
  async (m, g, source = "chat") => {
    const wait = (row, now, settings) => source === "chat" ? xpWait(g, row, now)
      : Math.max(0,(row?.activityLast?.[source] ?? 0) + settings[source].seconds*1000 - now);
    // A committed award still in cooldown can skip the queue. Recheck under the
    // guild lock because two fresh messages can arrive before either is stored.
    if (wait(g.xp[m.author.id], Date.now(), source === "chat" ? null : policy(g))) return;
    const earned = await withXpGuild(m.guild.id, async () => {
      const existing = g.xp[m.author.id],
        u = existing || { total: 0, last: 0 };
      const now = Date.now();
      const settings = policy(g);
      if (wait(u, now, settings) || g.leveling === false) return;
      const seconds = source === "chat" ? xpCooldown(g) : settings[source].seconds;
      const previous = xpTotal(u.total);
      if (previous === null) return; // preserve unreadable stored progress for manual recovery
      const {levelOf, cumulative} = progression(g);
      const eligible = source === "chat" ? assess(m, settings, now) : assessActivity(m, settings, source, now);
      if (!eligible) return;
      // Adopt only a verified, mapped role for a member without an XP record.
      let adopted = 0;
      if (!existing && settings.adoptRoles && m.member?.id === m.author.id) {
        for (const [key,id] of Object.entries(g.levelRewards || {})) {
          const level=Number(key);
          if (Number.isInteger(level) && level>adopted && level<=1000 &&
              id !== m.guild.id && m.member.roles?.cache?.has(id) && m.guild.roles?.cache?.has(id)) adopted=level;
        }
      }
      const base = Math.max(previous,cumulative(adopted));
      const before = levelOf(base).level;
      const cap = settings.maxLevel ? cumulative(settings.maxLevel) : Number.MAX_SAFE_INTEGER;
      // Bound the number of individual announcements an extreme custom
      // per-word award and low-cost curve can generate from a single event.
      const eventCap = cumulative(before + 100);
      const gained = Math.max(0,Math.min(Math.max(1,Math.round(eligible.amount*(m.xpFactor ?? 1))), cap - base, eventCap - base));
      const amount = base - previous + gained;
      if (amount <= 0) return;
      const destination = g.levelAnnouncements === false ? null : g.levelChannel;
      const makeAnnouncements = total => Array.from(
        { length: levelOf(total).level - before },
        (_, index) => ({
          id: require("node:crypto").randomBytes(12).toString("hex"),
          channelId: destination,
          userId: m.author.id,
          content: levelAnnouncement(g,m,before + index + 1,total,before).slice(0,2000),
        }),
      );
      const postgres = getPostgres();
      if (postgres) {
        const accepted = await queueDb(async () => {
          const row = await postgres.award(
            m.guild.id,
            m.author.id,
            amount,
            seconds * 1000,
            destination ? makeAnnouncements(Math.min(Number.MAX_SAFE_INTEGER, previous + amount)) : [],
            previous,
            source,
            adopted,
          );
          if (row) {
            Object.assign(u, { total: row.total, last: row.last, ...(row.activityLast ? {activityLast:row.activityLast} : {}) });
            if (adopted) u.syncedRewardLevel=adopted;
            g.xp[m.author.id] = u;
          }
          return !!row;
        });
        if (!accepted) return;
      } else {
        const {last, activityLast} = u;
        if (adopted) u.syncedRewardLevel=adopted;
        g.xp[m.author.id] = u;
        if (source === "chat") u.last = now;
        else u.activityLast = {...activityLast,[source]:now};
        u.total = Math.min(Number.MAX_SAFE_INTEGER, previous + amount);
        save();
        const ledger = (getDb().xpLedger ??= []);
        ledger.push(
          fileEntry(m.guild.id, m.author.id, u.total - previous, u.total, {
            source,
            actor: m.author.id,
            ...(adopted ? {reason:"existing reward role and eligible "+source} : {}),
          }),
        );
        const pending = destination ? (g.pendingLevelAnnouncements ??= []) : null;
        const size = pending?.length;
        if (pending) pending.push(...makeAnnouncements(u.total));
        if (!flushFile()) {
          if (pending) pending.length = size;
          if (!existing) delete g.xp[m.author.id];
          ledger.pop();
          u.total = previous;
          u.last = last;
          if (activityLast) u.activityLast = activityLast;
          else delete u.activityLast;
          throw new Error("Could not save XP");
        }
      }
      eligible.accepted();
      const total = u.total;
      const after = levelOf(total).level;
      return { u, before, after, total, destination };
    });
    if (!earned) return;
    const {u,before,after,total,destination} = earned;
    const {levelOf} = progression(g);
    const leveledUp = after > before;
    if (!leveledUp && !u.rewardRetry) return;
    const delivery = destination && leveledUp ? deliverLevelAnnouncements(m.guild) : null;
    const reward = withRewardMember(m.guild.id, m.author.id, async () => {
      const active = g.xp[m.author.id];
      if (!active || xpTotal(active.total) === null || levelOf(xpTotal(active.total)).level < after) return;
      if (leveledUp || active.rewardRetry) {
        const rewardTotal = xpTotal(active.total);
        const rewardLevel = levelOf(rewardTotal).level;
        const alreadyEarned = active === u ? Math.min(active.syncedRewardLevel ?? 0, before) : active.syncedRewardLevel ?? 0;
        const reconcile = active.rewardRetry === "reconcile";
        const { added, failed } = await applyRewards(
          m.member,
          g,
          rewardLevel,
          reconcile,
          reconcile ? 0 : alreadyEarned,
        );
        await withXpGuild(m.guild.id, async () => {
          const current = g.xp[m.author.id];
          if (!current) return;
          if (failed) current.rewardRetry = current === active && !reconcile ? true : "reconcile";
          else if (current === active && current.total === rewardTotal) delete current.rewardRetry;
          else return;
          save();
        });
        // Configured channels use the persisted queue, independently of role requests.
        if (destination || g.levelAnnouncements === false || (!leveledUp && !added.length) || !m.channel.send) return;
        const bonus = added.length ? ` you earned ${added.map(id=>`<@&${id}>`).join(", ")}.` : "";
        const first = leveledUp ? before+1 : after;
        for (let level=first;level<=after;level++) {
          const text = leveledUp ? levelAnnouncement(g,m,level,total,before) : `<@${m.author.id}>`;
          try {
            await m.channel.send({content:(text+(level===after?bonus:"")).slice(0,2000),allowedMentions:{parse:[]}});
          } catch (e) { console.error("[level announcement]",e.code||e.name); }
        }
      }
    });
    await Promise.all([reward,delivery]);
  };
