FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20

ARG REVISION
ARG APPLICATION_SHA256
ARG LOCK_SHA256
LABEL org.opencontainers.image.source="https://github.com/surikaterna/redemeine" \
      org.opencontainers.image.revision="${REVISION}" \
      io.redemeine.application.sha256="${APPLICATION_SHA256}" \
      io.redemeine.lock.sha256="${LOCK_SHA256}"

WORKDIR /app
COPY --chown=0:0 app/ /app/
COPY --chown=0:0 provenance.json LICENSE /usr/share/doc/redemeine/
RUN chmod -R a-w,a+rX /app /usr/share/doc/redemeine \
    && install -d -o 10001 -g 10001 -m 0700 /var/lib/redemeine-projection \
    && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

USER 10001:10001
RUN ["/usr/local/bin/node", "--input-type=module", "-e", "await import('@redemeine/projection-transport/runner')"]
ENV REDEMEINE_OWNER_DIRECTORY=/var/lib/redemeine-projection
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s CMD ["/usr/local/bin/node", "/app/.redemeine-probe.mjs"]
ENTRYPOINT ["/usr/local/bin/node"]
CMD ["/app/.redemeine-start.mjs"]
