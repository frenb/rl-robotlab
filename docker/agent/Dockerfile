# SMART-E chat bridge (agent/) and the console tool server it starts (mcp/console).
# The code and this entrypoint come from the repo bind-mounted at /lab, so a
# restart picks up edits; the image holds only Linux
# tools and node_modules, which Node finds at /node_modules from /lab/... because
# compose hides the host's (Windows) node_modules folders. See docs/lab-runner-plan.md.
FROM docker:29-cli AS docker-cli

FROM node:22-bookworm-slim

# The Windows git on the host rewrites the index with stat data Linux sees differently;
# checkStat minimal (size and mtime only) stops every git status here rehashing the checkout.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git gh ffmpeg ripgrep procps \
 && rm -rf /var/lib/apt/lists/* \
 && git config --system --add safe.directory '*' \
 && git config --system core.autocrlf input \
 && git config --system core.filemode false \
 && git config --system core.checkStat minimal \
 && git config --system core.trustctime false

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
RUN docker --version && docker compose version

WORKDIR /
COPY mcp/console/package.json mcp/console/package-lock.json /
RUN npm ci --omit=dev
# Also the Linux builds of the dashboard app's native packages (rolldown, lightningcss,
# tailwind oxide, typescript): build_dashboard runs on the host's node_modules, which hold only the
# Windows ones, and each package finds its platform build here by walking up from /lab.
# One install, since a second --no-save install prunes the first one's packages.
COPY agent/package-lock.json /tmp/agent-lock.json
COPY dashboard/app/package-lock.json /tmp/app-lock.json
RUN extras=$(node -e " \
      const agent = require('/tmp/agent-lock.json').packages; \
      const app = require('/tmp/app-lock.json').packages; \
      const out = ['@cursor/sdk', 'mongodb'].map((p) => p + '@' + agent['node_modules/' + p].version); \
      for (const [k, v] of Object.entries(app)) { \
        const m = /^node_modules\/((?:@[^/]+\/)?[^/]+-linux-x64(?:-gnu)?)$/.exec(k); \
        if (m) out.push(m[1] + '@' + v.version); \
      } \
      console.log(out.join(' '))") \
 && echo "installing $extras" \
 && npm install --no-save --omit=dev $extras \
 && node -e "Promise.all([import('@cursor/sdk'), import('mongodb')]).then(() => console.log('cursor sdk and mongodb ok'))"

ENV AGENT_HOST=0.0.0.0 \
    ROBORACER_DASHBOARD_URL=http://dashboard
WORKDIR /lab
EXPOSE 8790
ENTRYPOINT ["sh", "/lab/docker/agent/entrypoint.sh"]
