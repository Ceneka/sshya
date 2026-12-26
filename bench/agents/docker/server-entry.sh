#!/bin/sh
# ROLE, LOGIN, PORT, KEY come from lab.ts. DOWN=1 keeps the host up with no sshd.
set -e
usermod -p '*' $LOGIN  # sshd refuses locked accounts
install -m 600 /lab/keys/host_$ROLE /etc/ssh/bench_host_key
install -d -m 700 -o $LOGIN -g $LOGIN /home/$LOGIN/.ssh
install -m 600 -o $LOGIN -g $LOGIN /lab/keys/$KEY.pub /home/$LOGIN/.ssh/authorized_keys
cat > /etc/ssh/bench_config <<C
Port $PORT
HostKey /etc/ssh/bench_host_key
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
UsePAM no
MaxStartups 100
Subsystem sftp /usr/lib/openssh/sftp-server
C
/lab/server-reset.sh
[ -n "$DOWN" ] && exec sleep infinity
exec /usr/sbin/sshd -D -e -f /etc/ssh/bench_config
