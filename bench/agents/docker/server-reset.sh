#!/bin/sh
# Back to the seeded state: no leftover user processes, files as shipped.
pkill -9 -u $LOGIN 2>/dev/null
rm -rf /srv/* /srv/.[!.]* /tmp/* 2>/dev/null
[ -d /lab/seed/$ROLE ] && cp -a /lab/seed/$ROLE/. /srv/
chown -R $LOGIN:$LOGIN /srv
[ -f /srv/app/nginx/site.conf ] && chmod 640 /srv/app/nginx/site.conf
[ -f /srv/api/.env ] && chmod 600 /srv/api/.env
find /home/$LOGIN -mindepth 1 -maxdepth 1 ! -name .ssh -exec rm -rf {} +
exit 0
