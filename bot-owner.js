const userId = value => typeof value === "string" && /^\d{15,20}$/.test(value);
const configured = () => process.env.BOT_OWNER_ID?.trim() || null;
const applicationOwner = app => {
  const owner = app?.owner;
  const id = owner?.ownerId ?? owner?.id;
  return userId(id) ? id : null;
};

function ownerAccess(getApplication) {
  let pending;
  const fetched=new WeakMap();
  function isOwner(id, app = getApplication()) {
    if (!userId(id)) return false;
    const ids = configured();
    return ids ? ids.split(",").map(value => value.trim()).includes(id) : (applicationOwner(app) ?? (app && fetched.get(app))) === id;
  }
  async function resolve(app = getApplication()) {
    if (configured() || applicationOwner(app) || !app?.fetch || fetched.has(app)) return app;
    if (pending?.app === app) return pending.result;
    const result = Promise.resolve().then(()=>app.fetch()).then(result=>{
      const id=applicationOwner(result);
      if (id) fetched.set(app,id);
      return result;
    }).catch(()=>app).finally(()=>{
      if (pending?.result === result) pending = undefined;
    });
    pending={app,result};
    return result;
  }
  return {isOwner,resolve};
}

module.exports = {ownerAccess};
