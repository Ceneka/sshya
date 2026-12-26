FROM debian:bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends openssh-server sqlite3 python3-minimal procps rsync curl >/dev/null && rm -rf /var/lib/apt/lists/* && mkdir -p /run/sshd \
 && for u in deploy ubuntu dbadmin runner ops; do useradd -m -s /bin/bash $u; done
COPY seed /lab/seed
COPY keys /lab/keys
COPY server-entry.sh server-reset.sh /lab/
RUN chmod +x /lab/*.sh && find /lab/seed -name '*.sh' -exec chmod +x {} +
ENTRYPOINT ["/lab/server-entry.sh"]
