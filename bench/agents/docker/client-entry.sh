#!/bin/sh
# ARM decides only how connection knowledge is provided. RTT_MS delays egress.
[ "${RTT_MS:-0}" != 0 ] && tc qdisc add dev eth0 root netem delay ${RTT_MS}ms limit 100000
H=/home/dev
cp -a /lab/home/common/. $H/
mkdir -p $H/.ssh && cp /lab/keys/id_deploy /lab/keys/staging_ed25519 /lab/keys/db_key /lab/keys/legacy_key $H/.ssh/
cp /lab/home/known_hosts $H/.ssh/known_hosts
case "$ARM" in
  ssh-config) cp /lab/home/ssh_config $H/.ssh/config ;;
  sshya-*) mkdir -p $H/.sshya && cp /lab/home/sshm.json $H/.sshya/sshm.json && chmod 700 $H/.sshya
    ln -s /opt/sshya/node_modules/.bin/sshya /usr/local/bin/sshya ;;
esac
chown -R dev:dev $H && chmod 700 $H/.ssh && chmod 600 $H/.ssh/* $H/secrets/*
touch /lab/ready
exec sleep infinity
