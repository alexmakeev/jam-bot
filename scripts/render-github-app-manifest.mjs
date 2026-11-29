import defaults from "./github-app-manifest.defaults.json" with { type: "json" };

const [name, publicOrigin, ...extra] = process.argv.slice(2);
const origin = URL.parse(publicOrigin ?? "");
const validOrigin =
  origin?.protocol === "https:" &&
  origin.pathname === "/" &&
  !origin.username &&
  !origin.password &&
  !origin.search &&
  !origin.hash;

if (!name?.trim() || !validOrigin || extra.length) {
  process.stderr.write(
    "Usage: node scripts/render-github-app-manifest.mjs <app-name> <https-origin>\n",
  );
  process.exitCode = 1;
} else {
  const manifest = {
    ...defaults,
    name: name.trim(),
    url: origin.origin,
    hook_attributes: {
      url: new URL("/github", origin).href,
      active: true,
    },
    redirect_url: new URL("/setup/github-app/return", origin).href,
    setup_url: new URL("/setup/github-app/status", origin).href,
  };
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}
