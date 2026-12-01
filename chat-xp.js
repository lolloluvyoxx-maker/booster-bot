module.exports =
  ({
    withXpGuild,
    withRewardMember,
    xpWait,
    xpTotal,
    levelOf,
    assess,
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
  async (m, g) => {
    // A committed award still in cooldown can skip the queue. Recheck under the
    // guild lock because two fresh messages can arrive before either is stored.
    if (xpWait(g, g.xp[m.author.id], Date.now())) return;
    const earned = await withXpGuild(m.guild.id, async () => {
      const existing = g.xp[m.author.id],
        u = existing || { total: 0, last: 0 };
      const now = Date.now();
      if (xpWait(g, u, now)) return;
      const previous = xpTotal(u.total);
      if (previous === null) return; // preserve unreadable stored progress for manual recovery
      const before = levelOf(previous).level;
      const eligible = assess(m, policy(g), now);
      if (!eligible) return;
      const { amount } = eligible;
      const destination = g.levelChannel;
      const makeAnnouncements = total => Array.from(
        { length: levelOf(total).level - before },
        (_, index) => ({
          id: require("node:crypto").randomBytes(12).toString("hex"),
          channelId: destination,
          userId: m.author.id,
          content: levelAnnouncement(g,m,before + index + 1,total).slice(0,2000),
        }),
      );
      const postgres = getPostgres();
      if (postgres) {
        const accepted = await queueDb(async () => {
          const row = await postgres.award(
            m.guild.id,
            m.author.id,
            amount,
            xpCooldown(g) * 1000,
            destination ? makeAnnouncements(Math.min(Number.MAX_SAFE_INTEGER, previous + amount)) : [],
            previous,
          );
          if (row) {
            Object.assign(u, { total: row.total, last: row.last });
            g.xp[m.author.id] = u;
          }
          return !!row;
        });
        if (!accepted) return;
      } else {
        const last = u.last;
        g.xp[m.author.id] = u;
        u.last = now;
        u.total = Math.min(Number.MAX_SAFE_INTEGER, previous + amount);
        save();
        const ledger = (getDb().xpLedger ??= []);
        ledger.push(
          fileEntry(m.guild.id, m.author.id, u.total - previous, u.total, {
            source: "chat",
            actor: m.author.id,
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
        if (destination || (!leveledUp && !added.length)) return;
        const bonus = added.length ? ` you earned ${added.map(id=>`<@&${id}>`).join(", ")}.` : "";
        const first = leveledUp ? before+1 : after;
        for (let level=first;level<=after;level++) {
          const text = leveledUp ? levelAnnouncement(g,m,level,total) : `<@${m.author.id}>`;
          try {
            await m.channel.send({content:(text+(level===after?bonus:"")).slice(0,2000),allowedMentions:{parse:[]}});
          } catch (e) { console.error("[level announcement]",e.code||e.name); }
        }
      }
    });
    await Promise.all([reward,delivery]);
  };
