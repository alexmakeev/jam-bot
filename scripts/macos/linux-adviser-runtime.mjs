const homes = {codex: ['codex','/home/jam/.codex'], antigravity:['argon','/home/jam']};

export function linuxAdviserRuntime(profile) {
  if (profile.linuxService !== true) return;
  const [name,target] = homes[profile.provider] ?? [];
  if (!name || process.platform !== 'linux' || process.getuid() === 0 ||
      profile.volume !== 'jam-mw16-'+name+'-home' || !profile.model)
    throw Error('Invalid Linux service adviser profile');
  return {
    user: process.getuid()+':'+process.getgid(),
    mount: 'type=bind,src=/var/lib/jam-bot-production/.jam-bot/advisers/'+name+',dst='+target,
    lock: target+'/.profile.lock',
  };
}
