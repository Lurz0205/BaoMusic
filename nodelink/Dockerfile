# syntax=docker/dockerfile:1

# Official PerformanC/NodeLink image (Lavalink v4-compatible Node.js audio server)
# Hosted on GHCR to avoid Docker Hub anonymous pull rate limits on Render
FROM ghcr.io/performanc/nodelink:latest

# Tuned for Render Free tier (512 MB RAM, shared CPU):
# - Disable multi-worker cluster mode to prevent OOM crashes
# - Bind 0.0.0.0 on the same port Render checks via TCP probe
ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=384" \
    NODELINK_SERVER_HOST="0.0.0.0" \
    NODELINK_SERVER_PORT="2333" \
    NODELINK_CLUSTER_ENABLED="false" \
    NODELINK_SOURCES_YOUTUBE_ENABLED="true" \
    NODELINK_SOURCES_SOUNDCLOUD_ENABLED="true" \
    NODELINK_DEFAULTSEARCHSOURCE='["youtube","soundcloud"]' \
    NODELINK_UNIFIEDSEARCHSOURCES='["youtube","soundcloud"]' \
    PORT="2333"

EXPOSE 2333

# Authenticated Docker health check (Render itself uses TCP probe when healthCheckPath is omitted)
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.NODELINK_SERVER_PORT||process.env.PORT||'2333')+'/version',{headers:{authorization:process.env.NODELINK_SERVER_PASSWORD||''}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
