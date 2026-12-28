FROM node:22-bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends openssh-client iproute2 rsync jq python3-minimal procps ripgrep curl >/dev/null && rm -rf /var/lib/apt/lists/* && useradd -m -s /bin/bash dev
COPY sshya.tgz /tmp/sshya.tgz
COPY home /lab/home
COPY keys /lab/keys
COPY client-entry.sh /lab/
RUN chmod +x /lab/client-entry.sh && mkdir /opt/sshya && npm i --silent --prefix /opt/sshya /tmp/sshya.tgz
ENTRYPOINT ["/lab/client-entry.sh"]
